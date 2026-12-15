/**
 * Shared minimal DOM + CSS test harness for mounted React UI component tests running under `bun test`.
 * Suites supply component-specific geometry, scroll dimensions, styles, and canvas 2D stubs via options.
 */

export interface DomBox {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface MiniDomStyle extends Record<string, string | ((...args: string[]) => unknown)> {
  setProperty(name: string, value: string): void;
  removeProperty(name: string): string;
  getPropertyValue(name: string): string;
  getPropertyPriority(): string;
}

export interface MiniDomNode {
  readonly nodeType: number;
  readonly tagName?: string;
  readonly nodeName: string;
  nodeValue: string;
  readonly ownerDocument: MiniDocument;
  parentNode: MiniDomNode | null;
  readonly parentElement: MiniDomNode | null;
  readonly childNodes: MiniDomNode[];
  readonly children: MiniDomNode[];
  readonly firstChild: MiniDomNode | null;
  readonly lastChild: MiniDomNode | null;
  readonly nextSibling: MiniDomNode | null;
  readonly previousSibling: MiniDomNode | null;
  readonly isConnected: boolean;
  readonly style: MiniDomStyle;
  readonly dataset: Record<string, string | undefined>;
  className: string;
  id: string;
  tabIndex: number;
  disabled: boolean;
  type: string;
  scrollLeft: number;
  scrollTop: number;
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly scrollWidth: number;
  readonly scrollHeight: number;
  readonly offsetHeight: number;
  textContent: string;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  removeAttribute(name: string): void;
  toggleAttribute(name: string, force?: boolean): boolean;
  appendChild<T extends MiniDomNode>(child: T): T;
  insertBefore<T extends MiniDomNode>(child: T, ref: MiniDomNode | null): T;
  removeChild<T extends MiniDomNode>(child: T): T;
  remove(): void;
  contains(other: MiniDomNode | null): boolean;
  focus(options?: { preventScroll?: boolean }): void;
  blur(): void;
  click(): void;
  scrollIntoView(): void;
  scrollTo(opts?: { top?: number; left?: number }): void;
  setPointerCapture(pointerId?: number): void;
  releasePointerCapture(pointerId?: number): void;
  getBoundingClientRect(): DomBox;
  addEventListener(type: string, fn: (ev: unknown) => void, opts?: unknown): void;
  removeEventListener(type: string, fn: (ev: unknown) => void, opts?: unknown): void;
  dispatchEvent(ev: Record<string, unknown>): boolean;
  querySelectorAll(selector: string): MiniDomNode[];
  querySelector(selector: string): MiniDomNode | null;
  closest(selector: string): MiniDomNode | null;
  getContext(kind: string): unknown;
}

export interface MiniDocument {
  readonly nodeType: number;
  documentElement: MiniDomNode;
  body: MiniDomNode;
  activeElement: MiniDomNode | null;
  defaultView: unknown;
  oninput: null;
  createElement(tagName: string): MiniDomNode;
  createElementNS(ns: string, tagName: string): MiniDomNode;
  createTextNode(text: string): MiniDomNode;
  createComment(text: string): MiniDomNode;
  createDocumentFragment(): MiniDomNode;
  addEventListener(type: string, fn: (ev: unknown) => void, opts?: unknown): void;
  removeEventListener(type: string, fn: (ev: unknown) => void, opts?: unknown): void;
  querySelector(selector: string): MiniDomNode | null;
  querySelectorAll(selector: string): MiniDomNode[];
}

export interface MiniDomOptions {
  readonly clientWidth?: (node: MiniDomNode) => number;
  readonly clientHeight?: (node: MiniDomNode) => number;
  readonly scrollWidth?: (node: MiniDomNode) => number;
  readonly scrollHeight?: (node: MiniDomNode) => number;
  readonly offsetHeight?: (node: MiniDomNode) => number;
  readonly getBoundingClientRect?: (node: MiniDomNode) => DomBox;
  readonly clampScrollTop?: boolean;
  readonly getComputedStyle?: (node: MiniDomNode) => Record<string, unknown>;
  readonly getContext?: (node: MiniDomNode, kind: string) => unknown;
  readonly onResizeObserve?: (target: MiniDomNode, cb: (entries: unknown[]) => void) => void;
}

export interface InstalledTestDom {
  readonly doc: MiniDocument;
  flushRaf(maxFrames?: number): Promise<void>;
  cleanup(): void;
}

interface ListenerEntry {
  readonly fn: (ev: unknown) => void;
  readonly capture: boolean;
}

export function cssRulesForClasses(css: string, classAttr: string): string {
  const classes = classAttr.split(/\s+/).filter(Boolean);
  const matched: string[] = [];
  for (const cls of classes) {
    const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\.${escaped}(?![\\w-])[^{]*\\{[^}]*\\}`, "g");
    const hits = css.match(re);
    if (hits) matched.push(...hits);
  }
  return matched.join("\n");
}

function matchesPart(node: MiniDomNode, part: string): boolean {
  let matchedAny = false;
  let rest = part.replace(/:not\(([^)]+)\)/g, (_m, inner: string) => {
    matchedAny = true;
    return matchesPart(node, inner) ? "\u0000" : "";
  });
  if (rest.includes("\u0000")) return false;
  if (rest.includes(":disabled")) {
    matchedAny = true;
    rest = rest.replaceAll(":disabled", "");
    if (!node.disabled && !node.hasAttribute("disabled")) return false;
  }
  rest = rest.replace(/#([a-zA-Z0-9_-]+)/g, (_m, id: string) => {
    matchedAny = true;
    if (node.id !== id && node.getAttribute("id") !== id) return "\u0000";
    return "";
  });
  if (rest.includes("\u0000")) return false;
  const tagMatch = /^([a-zA-Z0-9-]+)/.exec(rest);
  if (tagMatch && node.tagName?.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false;
  if (tagMatch) matchedAny = true;
  for (const m of rest.matchAll(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g)) {
    matchedAny = true;
    const expected = m[2] ?? m[3] ?? m[4];
    const actual = node.getAttribute(m[1]!);
    if (actual === null) return false;
    if (expected !== undefined && actual !== expected) return false;
  }
  return matchedAny;
}

function splitOutsideDelimiters(text: string, delimiter: "," | "space"): string[] {
  const parts: string[] = [];
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote: '"' | "'" | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === quote && text[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (bracketDepth === 0 && parenDepth === 0) {
      const isSep = delimiter === "," ? ch === "," : /\s/.test(ch);
      if (isSep) {
        const piece = text.slice(start, i).trim();
        if (piece.length > 0) parts.push(piece);
        start = i + 1;
      }
    }
  }
  const tail = text.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function matchesSelector(node: MiniDomNode, selector: string): boolean {
  if (node.nodeType !== 1) return false;
  return splitOutsideDelimiters(selector, ",").some((sel) => {
    const parts = splitOutsideDelimiters(sel, "space");
    if (parts.length === 0 || !matchesPart(node, parts.at(-1)!)) return false;
    let cur = node.parentNode;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (cur && !matchesPart(cur, parts[i]!)) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  });
}

function parseCapture(opts: unknown): boolean {
  return typeof opts === "boolean"
    ? opts
    : Boolean((opts as { capture?: boolean } | undefined)?.capture);
}

const GLOBAL_KEYS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "HTMLIFrameElement",
  "ResizeObserver",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

export function installTestDom(options: MiniDomOptions = {}): InstalledTestDom {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  };

  class MockNode {
    static readonly DOCUMENT_POSITION_DISCONNECTED = 1;
    static readonly DOCUMENT_POSITION_PRECEDING = 2;
    static readonly DOCUMENT_POSITION_FOLLOWING = 4;
    static readonly DOCUMENT_POSITION_CONTAINS = 8;
    static readonly DOCUMENT_POSITION_CONTAINED_BY = 16;
  }
  class MockElement extends MockNode {}
  class MockHTMLElement extends MockElement {}

  const listeners = new WeakMap<object, Map<string, ListenerEntry[]>>();

  const addListener = (target: object, type: string, fn: (ev: unknown) => void, opts: unknown) => {
    const capture = parseCapture(opts);
    let map = listeners.get(target);
    if (!map) {
      map = new Map();
      listeners.set(target, map);
    }
    let list = map.get(type);
    if (!list) {
      list = [];
      map.set(type, list);
    }
    if (!list.some((item) => item.fn === fn && item.capture === capture)) {
      list.push({ fn, capture });
    }
    if (typeof opts === "object" && opts && "signal" in opts && opts.signal) {
      const sig = opts.signal as AbortSignal;
      sig.addEventListener("abort", () => removeListener(target, type, fn, opts), { once: true });
    }
  };

  const removeListener = (
    target: object,
    type: string,
    fn: (ev: unknown) => void,
    opts: unknown,
  ) => {
    const capture = parseCapture(opts);
    const list = listeners.get(target)?.get(type);
    if (!list) return;
    const idx = list.findIndex((item) => item.fn === fn && item.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  };

  const defaultBox: DomBox = { left: 0, top: 0, right: 600, bottom: 240, width: 600, height: 240 };

  let doc!: MiniDocument;

  const makeNode = (nodeType: number, tag: string, initialText = ""): MiniDomNode => {
    const children: MiniDomNode[] = [];
    const attrs = new Map<string, string>();
    const styles = new Map<string, string>();
    const lowerTag = tag.toLowerCase();
    const defaultTabIndex =
      lowerTag === "input" ||
      lowerTag === "button" ||
      lowerTag === "select" ||
      lowerTag === "textarea"
        ? 0
        : -1;
    const upperTag = tag ? tag.toUpperCase() : undefined;
    let rawScrollTop = 0;

    const styleProxy = new Proxy(
      {
        setProperty(name: string, value: string) {
          styles.set(name, String(value));
        },
        removeProperty(name: string) {
          const prev = styles.get(name) ?? "";
          styles.delete(name);
          return prev;
        },
        getPropertyValue(name: string) {
          return styles.get(name) ?? "";
        },
        getPropertyPriority() {
          return "";
        },
      } as MiniDomStyle,
      {
        get(target, prop) {
          if (typeof prop === "string" && prop in target) return target[prop];
          return typeof prop === "string" ? (styles.get(prop) ?? "") : undefined;
        },
        set(_target, prop, value) {
          if (typeof prop === "string") styles.set(prop, String(value));
          return true;
        },
      },
    );

    const datasetProxy = new Proxy<Record<string, string | undefined>>(
      {},
      {
        get(_t, key) {
          const attr = `data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          return attrs.get(attr);
        },
        set(_t, key, value) {
          const attr = `data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          if (value === undefined) attrs.delete(attr);
          else attrs.set(attr, String(value));
          return true;
        },
      },
    );

    const clearFocusIfInside = (subtree: MiniDomNode) => {
      if (doc.activeElement && subtree.contains(doc.activeElement)) {
        doc.activeElement = doc.body;
      }
    };

    const base = nodeType === 1 ? new MockHTMLElement() : new MockNode();
    const node = Object.defineProperties(
      base,
      Object.getOwnPropertyDescriptors({
        nodeType,
        tagName: upperTag,
        nodeName: upperTag ?? (nodeType === 8 ? "#comment" : "#text"),
        nodeValue: initialText,
        get ownerDocument() {
          return doc;
        },
        parentNode: null as MiniDomNode | null,
        get parentElement() {
          return node.parentNode && node.parentNode.nodeType === 1 ? node.parentNode : null;
        },
        childNodes: children,
        get children() {
          return children.filter((c) => c.nodeType === 1);
        },
        get firstChild() {
          return children[0] ?? null;
        },
        get lastChild() {
          return children.at(-1) ?? null;
        },
        get nextSibling() {
          if (!node.parentNode) return null;
          const sibs = node.parentNode.childNodes;
          const idx = sibs.indexOf(node);
          return idx >= 0 ? (sibs[idx + 1] ?? null) : null;
        },
        get previousSibling() {
          if (!node.parentNode) return null;
          const sibs = node.parentNode.childNodes;
          const idx = sibs.indexOf(node);
          return idx > 0 ? (sibs[idx - 1] ?? null) : null;
        },
        get nextElementSibling() {
          if (!node.parentNode) return null;
          const sibs = node.parentNode.childNodes;
          for (let i = sibs.indexOf(node) + 1; i >= 1 && i < sibs.length; i += 1) {
            if (sibs[i]!.nodeType === 1) return sibs[i]!;
          }
          return null;
        },
        get previousElementSibling() {
          if (!node.parentNode) return null;
          const sibs = node.parentNode.childNodes;
          for (let i = sibs.indexOf(node) - 1; i >= 0; i -= 1) {
            if (sibs[i]!.nodeType === 1) return sibs[i]!;
          }
          return null;
        },
        get isConnected() {
          let cur: MiniDomNode | null = node;
          while (cur) {
            if (cur === doc.documentElement) return true;
            cur = cur.parentNode;
          }
          return false;
        },
        style: styleProxy,
        dataset: datasetProxy,
        className: "",
        id: "",
        tabIndex: defaultTabIndex,
        disabled: false,
        type: lowerTag === "button" ? "button" : "",
        oninput: null,
        scrollLeft: 0,
        get scrollTop() {
          return rawScrollTop;
        },
        set scrollTop(value: number) {
          if (!options.clampScrollTop) {
            rawScrollTop = value;
            return;
          }
          const max = Math.max(0, node.scrollHeight - node.clientHeight);
          const next = Math.max(0, Math.min(max, value));
          if (next === rawScrollTop) return;
          rawScrollTop = next;
          node.dispatchEvent({ type: "scroll", bubbles: false });
        },
        get clientWidth() {
          return options.clientWidth ? options.clientWidth(node) : 600;
        },
        get clientHeight() {
          return options.clientHeight ? options.clientHeight(node) : 240;
        },
        get scrollWidth() {
          return options.scrollWidth ? options.scrollWidth(node) : node.clientWidth;
        },
        get scrollHeight() {
          return options.scrollHeight ? options.scrollHeight(node) : node.clientHeight;
        },
        get offsetHeight() {
          return options.offsetHeight ? options.offsetHeight(node) : 26;
        },
        setAttribute(name: string, value: string) {
          attrs.set(name, String(value));
          if (name === "class") node.className = String(value);
          if (name === "id") node.id = String(value);
          if (name === "tabindex") {
            const parsed = Number(value);
            if (!Number.isNaN(parsed)) node.tabIndex = Math.trunc(parsed);
          }
        },
        getAttribute(name: string) {
          return attrs.get(name) ?? null;
        },
        hasAttribute(name: string) {
          return attrs.has(name);
        },
        removeAttribute(name: string) {
          attrs.delete(name);
          if (name === "class") node.className = "";
          if (name === "id") node.id = "";
          if (name === "tabindex") node.tabIndex = defaultTabIndex;
        },
        toggleAttribute(name: string, force?: boolean) {
          const next = force ?? !attrs.has(name);
          if (next) attrs.set(name, "");
          else attrs.delete(name);
          return next;
        },
        appendChild<T extends MiniDomNode>(child: T): T {
          if (child.parentNode) {
            clearFocusIfInside(child);
            child.parentNode.removeChild(child);
          }
          child.parentNode = node;
          children.push(child);
          return child;
        },
        insertBefore<T extends MiniDomNode>(child: T, ref: MiniDomNode | null): T {
          if (!ref) return node.appendChild(child);
          if (child.parentNode) {
            clearFocusIfInside(child);
            child.parentNode.removeChild(child);
          }
          const idx = children.indexOf(ref);
          child.parentNode = node;
          if (idx < 0) children.push(child);
          else children.splice(idx, 0, child);
          return child;
        },
        removeChild<T extends MiniDomNode>(child: T): T {
          clearFocusIfInside(child);
          const idx = children.indexOf(child);
          if (idx >= 0) {
            children.splice(idx, 1);
            child.parentNode = null;
          }
          return child;
        },
        remove() {
          node.parentNode?.removeChild(node);
        },
        contains(other: MiniDomNode | null) {
          let cur = other;
          while (cur) {
            if (cur === node) return true;
            cur = cur.parentNode;
          }
          return false;
        },
        compareDocumentPosition(other: MiniDomNode | null) {
          if (other === node) return 0;
          if (!other) return 1;
          if (node.contains(other)) return 20;
          if (other.contains(node)) return 10;
          let rootA: MiniDomNode = node;
          while (rootA.parentNode) rootA = rootA.parentNode;
          let rootB: MiniDomNode = other;
          while (rootB.parentNode) rootB = rootB.parentNode;
          if (rootA !== rootB) return 1;
          let result = 1;
          const walk = (cur: MiniDomNode): boolean => {
            if (cur === node) {
              result = 4;
              return true;
            }
            if (cur === other) {
              result = 2;
              return true;
            }
            for (const child of cur.childNodes) {
              if (walk(child)) return true;
            }
            return false;
          };
          walk(rootA);
          return result;
        },
        focus() {
          const prev = doc.activeElement;
          if (prev === node) return;
          doc.activeElement = node;
          if (prev && prev !== doc.body) {
            prev.dispatchEvent({ type: "focusout", bubbles: true, relatedTarget: node });
            prev.dispatchEvent({ type: "blur", bubbles: false, relatedTarget: node });
          }
          node.dispatchEvent({ type: "focusin", bubbles: true, relatedTarget: prev });
          node.dispatchEvent({ type: "focus", bubbles: false, relatedTarget: prev });
        },
        blur() {
          if (doc.activeElement !== node) return;
          doc.activeElement = doc.body;
          node.dispatchEvent({ type: "focusout", bubbles: true, relatedTarget: null });
          node.dispatchEvent({ type: "blur", bubbles: false, relatedTarget: null });
        },
        click() {
          node.dispatchEvent({
            type: "click",
            bubbles: true,
            cancelable: true,
            button: 0,
            defaultPrevented: false,
            preventDefault() {
              this.defaultPrevented = true;
            },
            stopPropagation() {},
          });
        },
        scrollIntoView() {},
        scrollTo(opts?: { top?: number; left?: number }) {
          if (opts && typeof opts.top === "number") node.scrollTop = opts.top;
          if (opts && typeof opts.left === "number") node.scrollLeft = opts.left;
        },
        setPointerCapture() {},
        releasePointerCapture() {},
        getBoundingClientRect() {
          return options.getBoundingClientRect ? options.getBoundingClientRect(node) : defaultBox;
        },
        addEventListener(type: string, fn: (ev: unknown) => void, opts?: unknown) {
          addListener(node, type, fn, opts);
        },
        removeEventListener(type: string, fn: (ev: unknown) => void, opts?: unknown) {
          removeListener(node, type, fn, opts);
        },
        attachEvent() {},
        detachEvent() {},
        dispatchEvent(ev: Record<string, unknown>) {
          ev.target ??= node;
          let stopped = false;
          const origStop = ev.stopPropagation as (() => void) | undefined;
          ev.stopPropagation = () => {
            stopped = true;
            origStop?.call(ev);
          };
          const path: object[] = [];
          let cur: MiniDomNode | null = node;
          while (cur) {
            path.push(cur);
            cur = cur.parentNode;
          }
          path.push(doc);

          for (let i = path.length - 1; i >= 1 && !stopped; i -= 1) {
            const target = path[i]!;
            ev.currentTarget = target;
            const entries = listeners.get(target)?.get(String(ev.type)) ?? [];
            for (const item of entries.slice()) {
              if (item.capture) item.fn(ev);
            }
          }
          if (!stopped) {
            ev.currentTarget = node;
            const entries = listeners.get(node)?.get(String(ev.type)) ?? [];
            for (const item of entries.slice()) item.fn(ev);
          }
          if (ev.bubbles && !stopped) {
            for (let i = 1; i < path.length && !stopped; i += 1) {
              const target = path[i]!;
              ev.currentTarget = target;
              const entries = listeners.get(target)?.get(String(ev.type)) ?? [];
              for (const item of entries.slice()) {
                if (!item.capture) item.fn(ev);
              }
            }
          }
          return !ev.defaultPrevented;
        },
        querySelectorAll(selector: string) {
          const out: MiniDomNode[] = [];
          const walk = (root: MiniDomNode) => {
            for (const child of root.children) {
              if (matchesSelector(child, selector)) out.push(child);
              walk(child);
            }
          };
          walk(node);
          return out;
        },
        querySelector(selector: string) {
          return node.querySelectorAll(selector)[0] ?? null;
        },
        matches(selector: string) {
          return matchesSelector(node, selector);
        },
        getRootNode() {
          return node.isConnected ? doc : node;
        },
        closest(selector: string) {
          let cur: MiniDomNode | null = node;
          while (cur && cur.nodeType === 1) {
            if (matchesSelector(cur, selector)) return cur;
            cur = cur.parentElement;
          }
          return null;
        },
        getContext(kind: string) {
          return options.getContext ? options.getContext(node, kind) : null;
        },
        get textContent() {
          return nodeType === 3 ? node.nodeValue : children.map((c) => c.textContent).join("");
        },
        set textContent(value: string) {
          if (nodeType === 3) {
            node.nodeValue = String(value);
          } else {
            children.length = 0;
            if (value) node.appendChild(doc.createTextNode(String(value)));
          }
        },
      }),
    ) as unknown as MiniDomNode;

    return node;
  };

  doc = {
    nodeType: 9,
    documentElement: null as unknown as MiniDomNode,
    body: null as unknown as MiniDomNode,
    activeElement: null,
    defaultView: null,
    oninput: null,
    createElement: (tag: string) => makeNode(1, tag),
    createElementNS: (_ns: string, tag: string) => makeNode(1, tag),
    createTextNode: (text: string) => makeNode(3, "", String(text)),
    createComment: (text: string) => makeNode(8, "", String(text)),
    createDocumentFragment: () => makeNode(11, ""),
    addEventListener: (type: string, fn: (ev: unknown) => void, opts?: unknown) => {
      addListener(doc, type, fn, opts);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void, opts?: unknown) => {
      removeListener(doc, type, fn, opts);
    },
    querySelector: (selector: string) => doc.documentElement.querySelector(selector),
    querySelectorAll: (selector: string) => doc.documentElement.querySelectorAll(selector),
  };

  doc.documentElement = makeNode(1, "html");
  doc.body = makeNode(1, "body");
  doc.documentElement.appendChild(doc.body);
  doc.activeElement = doc.body;

  class ResizeObserverStub {
    constructor(private readonly cb: (entries: unknown[]) => void) {}
    observe(target: MiniDomNode) {
      options.onResizeObserve?.(target, this.cb);
    }
    unobserve() {}
    disconnect() {}
  }

  class MutationObserverStub {
    observe() {}
    disconnect() {}
  }

  const getComputedStyleStub = (target: MiniDomNode) =>
    options.getComputedStyle
      ? options.getComputedStyle(target)
      : { overflowX: "hidden", overflowY: "auto" };

  const pendingRaf = new Map<ReturnType<typeof setTimeout>, (timestamp: number) => void>();
  const internalTimers = new Set<ReturnType<typeof setTimeout>>();
  const raf = (cb: (timestamp: number) => void) => {
    const id = globalThis.setTimeout(() => {
      pendingRaf.delete(id);
      cb(performance.now());
    }, 0);
    pendingRaf.set(id, cb);
    return id;
  };
  const caf = (id: ReturnType<typeof setTimeout>) => {
    pendingRaf.delete(id);
    globalThis.clearTimeout(id);
  };

  const win = {
    document: doc,
    devicePixelRatio: 1,
    HTMLIFrameElement: class {},
    HTMLElement: MockHTMLElement,
    Element: MockElement,
    Node: MockNode,
    ResizeObserver: ResizeObserverStub,
    MutationObserver: MutationObserverStub,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: getComputedStyleStub,
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  setGlobal("window", win);
  setGlobal("document", doc);
  setGlobal("navigator", { userAgent: "bun" });
  setGlobal("HTMLElement", MockHTMLElement);
  setGlobal("Element", MockElement);
  setGlobal("Node", MockNode);
  setGlobal("HTMLIFrameElement", win.HTMLIFrameElement);
  setGlobal("ResizeObserver", ResizeObserverStub);
  setGlobal("MutationObserver", MutationObserverStub);
  setGlobal("getComputedStyle", getComputedStyleStub);
  setGlobal("requestAnimationFrame", raf);
  setGlobal("cancelAnimationFrame", caf);
  setGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  return {
    doc,
    async flushRaf(maxFrames = 16) {
      for (let frame = 0; frame < maxFrames; frame += 1) {
        await Promise.resolve();
        if (pendingRaf.size === 0) {
          await new Promise<void>((resolve) => {
            const id = globalThis.setTimeout(() => {
              internalTimers.delete(id);
              resolve();
            }, 0);
            internalTimers.add(id);
          });
          if (pendingRaf.size === 0) break;
        }
        const ids = [...pendingRaf.keys()];
        for (const id of ids) {
          const cb = pendingRaf.get(id);
          if (!cb) continue;
          pendingRaf.delete(id);
          globalThis.clearTimeout(id);
          cb(performance.now());
        }
      }
    },
    cleanup() {
      for (const id of pendingRaf.keys()) globalThis.clearTimeout(id);
      pendingRaf.clear();
      for (const id of internalTimers) globalThis.clearTimeout(id);
      internalTimers.clear();
      for (const key of GLOBAL_KEYS) {
        const prev = saved.get(key);
        if (prev) Object.defineProperty(globalThis, key, prev);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

/**
 * Runs `run` with a temporary MiniDOM installed when `globalThis.document` is absent,
 * so module-level DOM capability checks (`react-dom/client`, `@base-ui/utils`) cache real DOM support.
 */
export async function withBootTestDom<T>(run: () => Promise<T>): Promise<T> {
  if (typeof globalThis.document !== "undefined") return run();
  const dom = installTestDom();
  try {
    return await run();
  } finally {
    dom.cleanup();
  }
}

/** Loads `react-dom/client`'s `createRoot` with a MiniDOM present on initial module evaluation. */
export function loadTestCreateRoot(): Promise<typeof import("react-dom/client").createRoot> {
  return withBootTestDom(() => import("react-dom/client").then((mod) => mod.createRoot));
}
