/**
 * Targeted architecture boundary verification for AH-PR02 (F05 / F06).
 *
 * Coverage:
 * - Parses TypeScript AST (`import`, `export ... from`, and string-literal `import()`) across
 *   the shared navigation, ReturnTo, Context Handoff, and application routing modules and
 *   follows their local relative imports transitively.
 * - Verifies that shared route contract, pure internal location parsing, ReturnTo policy, and
 *   Context Handoff have zero direct or local-transitive dependencies on `src/app/`,
 *   `src/features/`, or `react`.
 * - Verifies zero circular dependencies among the scoped routing and navigation modules.
 *
 * Limitations:
 * - Does not evaluate computed non-literal dynamic `import(expr)` specifiers or third-party
 *   package internals.
 * - Intentionally scoped to the AH-PR02 routing/navigation modules; unrelated pre-existing
 *   `shared -> app` imports (such as `shared/ui/*` and `shared/prediction/predictionController.ts`)
 *   are tracked separately outside this work package.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(TESTS_DIR, "../src");

interface ModuleEdge {
  readonly specifier: string;
  readonly resolved: string | null;
}

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(`Unable to resolve local import '${specifier}' from '${fromFile}'`);
}

function extractModuleEdges(filePath: string): readonly ModuleEdge[] {
  const sourceText = fs.readFileSync(filePath, "utf8");
  const scriptKind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const edges: ModuleEdge[] = [];

  const recordSpecifier = (specifier: string) => {
    edges.push({ specifier, resolved: resolveLocalModule(filePath, specifier) });
  };

  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      recordSpecifier(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]!)
    ) {
      recordSpecifier(node.arguments[0]!.text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return edges;
}

function toSrcRelative(absPath: string): string {
  return path.relative(SRC_ROOT, absPath).split(path.sep).join("/");
}

function collectTransitiveEdges(entryRelPath: string): {
  readonly visitedLocal: readonly string[];
  readonly externalPackages: readonly string[];
} {
  const entryAbs = path.resolve(SRC_ROOT, entryRelPath);
  const visited = new Set<string>();
  const externals = new Set<string>();

  const walk = (absPath: string) => {
    const rel = toSrcRelative(absPath);
    if (visited.has(rel)) {
      return;
    }
    visited.add(rel);
    for (const edge of extractModuleEdges(absPath)) {
      if (edge.resolved === null) {
        externals.add(edge.specifier);
      } else {
        walk(edge.resolved);
      }
    }
  };

  walk(entryAbs);
  visited.delete(entryRelPath);
  return {
    visitedLocal: [...visited].sort(),
    externalPackages: [...externals].sort(),
  };
}

function findCycles(entryRelPaths: readonly string[]): readonly (readonly string[])[] {
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const dfs = (absPath: string) => {
    const rel = toSrcRelative(absPath);
    const current = state.get(rel);
    if (current === "done") {
      return;
    }
    if (current === "visiting") {
      const idx = stack.indexOf(rel);
      cycles.push([...stack.slice(idx), rel]);
      return;
    }
    state.set(rel, "visiting");
    stack.push(rel);
    for (const edge of extractModuleEdges(absPath)) {
      if (edge.resolved !== null) {
        dfs(edge.resolved);
      }
    }
    stack.pop();
    state.set(rel, "done");
  };

  for (const relPath of entryRelPaths) {
    dfs(path.resolve(SRC_ROOT, relPath));
  }
  return cycles;
}

describe("AH-PR02: Shared navigation & route boundary verification (F05 / F06)", () => {
  const SHARED_PURE_MODULES = [
    "shared/navigation/routeContract.ts",
    "shared/navigation/internalLocation.ts",
    "shared/auth/returnTo.ts",
    "shared/workflow/contextHandoff.ts",
  ] as const;

  it("keeps shared route contract, URL parsing, ReturnTo, and Context Handoff free of app/, features/, and react dependencies", () => {
    for (const relPath of SHARED_PURE_MODULES) {
      const { visitedLocal, externalPackages } = collectTransitiveEdges(relPath);
      expect(
        visitedLocal.filter((dep) => dep.startsWith("app/") || dep.startsWith("features/")),
        `${relPath} must not depend on app/ or features/`,
      ).toEqual([]);
      expect(
        externalPackages.filter((pkg) => pkg === "react" || pkg.startsWith("react/")),
        `${relPath} must not depend on React`,
      ).toEqual([]);
    }
  });

  it("derives ReturnTo eligibility from shared/navigation/routeContract without app/ imports or duplicate regex allowlists", () => {
    const returnToPath = path.resolve(SRC_ROOT, "shared/auth/returnTo.ts");
    const edges = extractModuleEdges(returnToPath);
    const localTargets = edges
      .filter((e) => e.resolved !== null)
      .map((e) => toSrcRelative(e.resolved!));

    expect(localTargets).toContain("shared/navigation/routeContract.ts");
    expect(localTargets.some((dep) => dep.startsWith("app/"))).toBe(false);

    const source = fs.readFileSync(returnToPath, "utf8");
    expect(source).not.toContain("ALLOWED_PARAM_UI_ROUTES");
  });

  it("ensures Context Handoff imports parseInternalLocation from shared/navigation/internalLocation instead of app/router", () => {
    const handoffPath = path.resolve(SRC_ROOT, "shared/workflow/contextHandoff.ts");
    const edges = extractModuleEdges(handoffPath);
    const localTargets = edges
      .filter((e) => e.resolved !== null)
      .map((e) => toSrcRelative(e.resolved!));

    expect(localTargets).toContain("shared/navigation/internalLocation.ts");
    expect(localTargets.some((dep) => dep.startsWith("app/"))).toBe(false);
  });

  it("introduces zero circular dependencies across the scoped routing and navigation modules", () => {
    const scopedEntries = [
      ...SHARED_PURE_MODULES,
      "app/routeRegistry.ts",
      "app/router.tsx",
      "app/routeGuard.ts",
    ];
    expect(findCycles(scopedEntries)).toEqual([]);
  });
});
