/**
 * Minimal zero-dependency DOM host for running real React 19 `createRoot`, `StrictMode`,
 * `act`, `useEffect`, `useSyncExternalStore`, and controlled `<input>`/`<textarea>`/`<button>`
 * event tests directly inside Vitest without adding external DOM packages.
 */

export class TestEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  target: TestNode | null = null;
  currentTarget: TestNode | null = null;
  defaultPrevented = false;
  #propagationStopped = false;

  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean } = {}) {
    this.type = type;
    this.bubbles = init.bubbles ?? true;
    this.cancelable = init.cancelable ?? true;
  }

  preventDefault(): void {
    if (this.cancelable) {
      this.defaultPrevented = true;
    }
  }

  stopPropagation(): void {
    this.#propagationStopped = true;
  }

  get propagationStopped(): boolean {
    return this.#propagationStopped;
  }
}

export class TestNode {
  readonly nodeType: number;
  readonly nodeName: string;
  childNodes: TestNode[] = [];
  parentNode: TestNode | null = null;
  ownerDocument: TestDocument | null = null;
  nodeValue: string | null = null;
  readonly #captureListeners = new Map<string, Set<(event: TestEvent) => void>>();
  readonly #bubbleListeners = new Map<string, Set<(event: TestEvent) => void>>();

  constructor(nodeType: number, nodeName: string) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
  }

  get firstChild(): TestNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): TestNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): TestNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  appendChild(child: TestNode): TestNode {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument ?? (this instanceof TestDocument ? this : null);
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: TestNode, ref: TestNode | null): TestNode {
    if (!ref) {
      return this.appendChild(child);
    }
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument ?? (this instanceof TestDocument ? this : null);
    const idx = this.childNodes.indexOf(ref);
    if (idx === -1) {
      this.childNodes.push(child);
    } else {
      this.childNodes.splice(idx, 0, child);
    }
    return child;
  }

  removeChild(child: TestNode): TestNode {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
    }
    child.parentNode = null;
    return child;
  }

  addEventListener(
    type: string,
    listener: (event: TestEvent) => void,
    options?: boolean | { capture?: boolean },
  ): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const map = capture ? this.#captureListeners : this.#bubbleListeners;
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(
    type: string,
    listener: (event: TestEvent) => void,
    options?: boolean | { capture?: boolean },
  ): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const map = capture ? this.#captureListeners : this.#bubbleListeners;
    map.get(type)?.delete(listener);
  }

  dispatchEvent(event: TestEvent): boolean {
    if (!event.target) {
      event.target = this;
    }
    const path: TestNode[] = [];
    let cursor: TestNode | null = this;
    while (cursor) {
      path.push(cursor);
      cursor = cursor.parentNode;
    }
    // Capture phase (root -> target)
    for (let i = path.length - 1; i >= 0; i -= 1) {
      if (event.propagationStopped) break;
      const node = path[i]!;
      event.currentTarget = node;
      const listeners = node.#captureListeners.get(event.type);
      if (listeners) {
        for (const fn of [...listeners]) {
          fn(event);
        }
      }
    }
    // Bubble phase (target -> root)
    for (const node of path) {
      if (event.propagationStopped) break;
      event.currentTarget = node;
      const listeners = node.#bubbleListeners.get(event.type);
      if (listeners) {
        for (const fn of [...listeners]) {
          fn(event);
        }
      }
      if (!event.bubbles) break;
    }
    return !event.defaultPrevented;
  }

  get textContent(): string {
    if (this.nodeType === 3) {
      return this.nodeValue ?? "";
    }
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    for (const child of this.childNodes) {
      child.parentNode = null;
    }
    this.childNodes = [];
    if (value && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(String(value)));
    }
  }
}

export class TestElement extends TestNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  #value = "";
  #checked = false;
  type = "";
  disabled = false;
  readOnly = false;
  defaultValue = "";
  defaultChecked = false;
  oninput: unknown = null;
  onchange: unknown = null;
  onclick: unknown = null;

  constructor(tag: string, doc: TestDocument) {
    super(1, tag.toUpperCase());
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
  }

  get value(): string {
    return this.#value;
  }

  set value(next: string) {
    this.#value = String(next ?? "");
  }

  get checked(): boolean {
    return this.#checked;
  }

  set checked(next: boolean) {
    this.#checked = Boolean(next);
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(next: string) {
    this.attributes.set("class", String(next ?? ""));
  }

  setAttribute(name: string, value: string): void {
    const strVal = String(value);
    this.attributes.set(name, strVal);
    if (name === "value") {
      this.#value = strVal;
    } else if (name === "type") {
      this.type = strVal;
    } else if (name === "disabled") {
      this.disabled = true;
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") {
      this.disabled = false;
    }
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  focus(): void {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
  }

  blur(): void {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  findByTestId(testId: string): TestElement | null {
    if (this.getAttribute("data-testid") === testId) {
      return this;
    }
    for (const child of this.childNodes) {
      if (child instanceof TestElement) {
        const found = child.findByTestId(testId);
        if (found) return found;
      }
    }
    return null;
  }
}

export class TestInputElement extends TestElement {
  override get value(): string {
    return super.value;
  }
  override set value(next: string) {
    super.value = next;
  }
}
export class TestTextAreaElement extends TestElement {
  override get value(): string {
    return super.value;
  }
  override set value(next: string) {
    super.value = next;
  }
}
export class TestSelectElement extends TestElement {
  get options(): TestElement[] {
    return this.childNodes.filter((node): node is TestElement =>
      node instanceof TestElement && node.tagName === "OPTION",
    );
  }
}
export class TestIFrameElement extends TestElement {}

export class TestDocument extends TestNode {
  readonly defaultView: typeof globalThis;
  readonly documentElement: TestElement;
  readonly head: TestElement;
  readonly body: TestElement;
  activeElement: TestElement | null = null;
  oninput: unknown = null;
  onchange: unknown = null;
  onclick: unknown = null;

  constructor(view: typeof globalThis) {
    super(9, "#document");
    this.ownerDocument = this;
    this.defaultView = view;
    this.documentElement = new TestElement("html", this);
    this.head = new TestElement("head", this);
    this.body = new TestElement("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  createElement(tag: string): TestElement {
    const lower = tag.toLowerCase();
    if (lower === "input") return new TestInputElement(lower, this);
    if (lower === "textarea") return new TestTextAreaElement(lower, this);
    if (lower === "select") return new TestSelectElement(lower, this);
    if (lower === "iframe") return new TestIFrameElement(lower, this);
    return new TestElement(lower, this);
  }

  createElementNS(_ns: string, tag: string): TestElement {
    return this.createElement(tag);
  }

  createTextNode(text: string): TestNode {
    const node = new TestNode(3, "#text");
    node.nodeValue = String(text);
    node.ownerDocument = this;
    return node;
  }

  createComment(text: string): TestNode {
    const node = new TestNode(8, "#comment");
    node.nodeValue = String(text);
    node.ownerDocument = this;
    return node;
  }
}

export interface InstalledTestDom {
  readonly document: TestDocument;
  readonly container: TestElement;
  readonly setInputValue: (element: TestElement, nextValue: string) => void;
  readonly clickElement: (element: TestElement) => void;
  readonly teardown: () => void;
}

/**
 * Install the minimal DOM globals required for React 19 `createRoot` + `StrictMode` + `act`.
 * Always call `teardown()` in `finally` / `afterEach`.
 */
export function installReactStrictModeDom(): InstalledTestDom {
  const g = globalThis as Record<string, unknown>;
  const savedKeys = [
    "IS_REACT_ACT_ENVIRONMENT",
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLSelectElement",
    "HTMLIFrameElement",
    "Event",
  ] as const;

  const previous = new Map<string, { existed: boolean; value: unknown }>();
  for (const key of savedKeys) {
    previous.set(key, { existed: key in g, value: g[key] });
  }

  const doc = new TestDocument(globalThis);
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  g["IS_REACT_ACT_ENVIRONMENT"] = true;
  g["window"] = globalThis;
  g["document"] = doc;
  g["Node"] = TestNode;
  g["Element"] = TestElement;
  g["HTMLElement"] = TestElement;
  g["HTMLInputElement"] = TestInputElement;
  g["HTMLTextAreaElement"] = TestTextAreaElement;
  g["HTMLSelectElement"] = TestSelectElement;
  g["HTMLIFrameElement"] = TestIFrameElement;
  g["Event"] = TestEvent;

  /**
   * Update a controlled `<input>` or `<textarea>` through the prototype setter and dispatch a
   * native bubbling `input` event so React 19's `_valueTracker` triggers `onChange` cleanly.
   */
  const setInputValue = (element: TestElement, nextValue: string): void => {
    const proto = Object.getPrototypeOf(element) as object;
    const protoSetter =
      Object.getOwnPropertyDescriptor(proto, "value")?.set ??
      Object.getOwnPropertyDescriptor(TestElement.prototype, "value")?.set;
    if (protoSetter) {
      protoSetter.call(element, nextValue);
    } else {
      element.value = nextValue;
    }
    element.dispatchEvent(new TestEvent("input", { bubbles: true }));
    element.dispatchEvent(new TestEvent("change", { bubbles: true }));
  };

  const clickElement = (element: TestElement): void => {
    element.dispatchEvent(new TestEvent("click", { bubbles: true }));
  };

  const teardown = (): void => {
    for (const key of savedKeys) {
      const entry = previous.get(key);
      if (!entry || !entry.existed) {
        delete g[key];
      } else {
        g[key] = entry.value;
      }
    }
  };

  return { document: doc, container, setInputValue, clickElement, teardown };
}
