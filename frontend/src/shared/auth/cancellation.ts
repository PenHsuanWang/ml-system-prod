/** Reusable AbortSignal composition for pairing caller cancellation with session lifetime. */

export interface CombinedAbortSignal {
  readonly signal: AbortSignal;
  readonly dispose: () => void;
}

/**
 * Compose one or more required AbortSignals for streaming requests.
 * Uses native `AbortSignal.any` when available (Node 22+ and modern browsers),
 * where the runtime manages signal lifetime without manual cleanup.
 * Falls back to `combineAbortSignals` while preserving explicit `dispose()` ownership.
 */
export function composeStreamAbortSignal(
  primary: AbortSignal,
  secondary?: AbortSignal,
): CombinedAbortSignal {
  if (!secondary || secondary === primary) {
    return { signal: primary, dispose: () => undefined };
  }
  if (typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([primary, secondary]), dispose: () => undefined };
  }
  return combineAbortSignals([primary, secondary]);
}

/**
 * Combine multiple optional AbortSignals into a single child AbortSignal.
 * Always call `dispose()` in a `finally` block to detach listeners cleanly.
 */
export function combineAbortSignals(
  signals: readonly (AbortSignal | undefined)[],
): CombinedAbortSignal {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  const controller = new AbortController();

  for (const source of active) {
    if (source.aborted) {
      controller.abort(source.reason);
      return { signal: controller.signal, dispose: () => undefined };
    }
  }

  const handlers: Array<{ readonly source: AbortSignal; readonly onAbort: () => void }> = [];
  const dispose = (): void => {
    for (const { source, onAbort } of handlers) {
      source.removeEventListener("abort", onAbort);
    }
    handlers.length = 0;
  };
  for (const source of active) {
    const onAbort = (): void => {
      dispose();
      controller.abort(source.reason);
    };
    source.addEventListener("abort", onAbort, { once: true });
    handlers.push({ source, onAbort });
  }

  return {
    signal: controller.signal,
    dispose,
  };
}
