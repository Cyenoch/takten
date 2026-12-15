import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { act, createElement } from "react";

import { editorStyles } from "../styles";
import { cssRulesForClasses, installTestDom } from "../ui/testDomHarness";
import type { color as colorType } from "../ui/tokens.stylex";
import type { TooltipProvider as TooltipProviderType } from "../ui/tooltip";
import { t } from "./messages";
import type { ServicesDrawer as ServicesDrawerType } from "./ServicesDrawer";
import {
  ServicesController,
  type ServiceJsonResponse,
  type ServiceStatusItem,
  type ServicesTransport,
  type ServicesWebSocketHandlers,
} from "./servicesState";

interface CompiledMods {
  readonly ServicesDrawer: typeof ServicesDrawerType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly color: typeof colorType;
  readonly css: string;
}

class FakeWebSocket {
  closed = false;
  constructor(
    readonly url: string,
    readonly protocols: readonly string[],
    readonly handlers: ServicesWebSocketHandlers,
  ) {}

  emitLine(line: string): void {
    this.handlers.onMessage(JSON.stringify({ type: "line", line }));
  }

  close(): void {
    this.closed = true;
  }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

const REDIS_RUNNING: ServiceStatusItem = {
  name: "redis",
  kind: "redis",
  status: "running",
  image: "redis:7.4-alpine",
  containerName: "takten-test-redis",
  volumePresent: true,
  ports: { redis: 26379 },
  envKeys: ["REDIS_URL"],
};

const POSTGRES_STOPPED: ServiceStatusItem = {
  name: "postgres",
  kind: "postgres",
  status: "stopped",
  image: "postgres:17-alpine",
  containerName: "takten-test-postgres",
  volumePresent: true,
  ports: {},
  envKeys: ["DATABASE_URL"],
};

const RUSTFS_DRIFTED: ServiceStatusItem = {
  name: "rustfs",
  kind: "rustfs",
  status: "config_drifted",
  image: "rustfs/rustfs:latest",
  containerName: "takten-test-rustfs",
  volumePresent: true,
  ports: {},
  envKeys: ["S3_ENDPOINT"],
  reason: "service configuration or image tag changed in takten.json",
};

let tempDir = "";
let mods: CompiledMods;
let createRootFn: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  const domBoot = installTestDom();
  try {
    ({ createRoot: createRootFn } = await import("react-dom/client"));
    tempDir = await mkdtemp(join(tmpdir(), "takten-services-drawer-ui-"));
    const clientDir = import.meta.dir;
    const uiDir = join(dirname(clientDir), "ui");
    const entry = join(tempDir, "entry.ts");
    await Bun.write(
      entry,
      `
export { ServicesDrawer } from ${JSON.stringify(join(clientDir, "ServicesDrawer.tsx"))};
export { TooltipProvider } from ${JSON.stringify(join(uiDir, "tooltip.tsx"))};
export { color } from ${JSON.stringify(join(uiDir, "tokens.stylex.ts"))};
`,
    );
    const styles = editorStyles();
    const resolveExternal: import("bun").BunPlugin = {
      name: "resolve-services-drawer-externals",
      setup(build) {
        build.onResolve(
          {
            filter:
              /^(?:effect(?:\/.*)?|@takten\/.*|react(?:-dom)?(?:\/.*)?|@base-ui\/react(?:\/.*)?|@tanstack\/.*|\.\/servicesState)$/,
          },
          (args) => ({
            path: Bun.resolveSync(args.path, clientDir),
            external: true,
          }),
        );
      },
    };
    const built = await Bun.build({
      entrypoints: [entry],
      outdir: tempDir,
      naming: "bundle.mjs",
      target: "bun",
      plugins: [resolveExternal, styles.plugin],
    });
    if (!built.success) {
      throw new Error(built.logs.map((l) => l.message).join("\n"));
    }
    const outFile = built.outputs.find((o) => o.kind === "entry-point")?.path;
    if (!outFile) throw new Error("missing compiled ServicesDrawer entry");
    const imported = (await import(outFile)) as Omit<CompiledMods, "css">;
    mods = { ...imported, css: await styles.css() };
  } finally {
    domBoot.cleanup();
  }
});

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

function installInputElementDom(doc: {
  createElement: (tag: string) => unknown;
  defaultView: unknown;
}): () => void {
  const HtmlEl = globalThis.HTMLElement as { prototype: object };
  const prevValueDesc = Object.getOwnPropertyDescriptor(HtmlEl.prototype, "value");
  const prevInputCtor = Object.getOwnPropertyDescriptor(globalThis, "HTMLInputElement");
  const defaultView = (doc.defaultView ?? globalThis.window) as Record<string, unknown> | null;
  const prevGetSelection = defaultView
    ? Object.getOwnPropertyDescriptor(defaultView, "getSelection")
    : undefined;
  const origCreateElement = doc.createElement;
  const values = new WeakMap<object, string>();
  Object.defineProperty(HtmlEl.prototype, "value", {
    configurable: true,
    get() {
      return values.get(this) ?? "";
    },
    set(next: string) {
      values.set(this, String(next));
    },
  });
  Object.defineProperty(globalThis, "HTMLInputElement", {
    configurable: true,
    writable: true,
    value: HtmlEl,
  });
  if (defaultView) {
    Object.defineProperty(defaultView, "getSelection", {
      configurable: true,
      writable: true,
      value: () => ({ rangeCount: 0, removeAllRanges() {} }),
    });
  }
  doc.createElement = (tag: string) => {
    const el = origCreateElement(tag) as {
      type: string;
      selectionStart?: number;
      selectionEnd?: number;
    };
    if (tag.toLowerCase() === "input") {
      if (!el.type) el.type = "text";
      el.selectionStart ??= 0;
      el.selectionEnd ??= 0;
    }
    return el;
  };
  return () => {
    doc.createElement = origCreateElement;
    if (defaultView) {
      if (prevGetSelection) Object.defineProperty(defaultView, "getSelection", prevGetSelection);
      else Reflect.deleteProperty(defaultView, "getSelection");
    }
    if (prevValueDesc) Object.defineProperty(HtmlEl.prototype, "value", prevValueDesc);
    else Reflect.deleteProperty(HtmlEl.prototype, "value");
    if (prevInputCtor) Object.defineProperty(globalThis, "HTMLInputElement", prevInputCtor);
    else Reflect.deleteProperty(globalThis, "HTMLInputElement");
  };
}

function emitNativeInput(input: HTMLInputElement, nextValue: string): void {
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLElement.prototype, "value")?.set;
  if (!setter) throw new Error("expected HTMLInputElement value descriptor");
  setter.call(input, nextValue);
  input.dispatchEvent({
    type: "input",
    bubbles: true,
    cancelable: true,
    target: input,
    currentTarget: input,
  } as unknown as Event);
  input.dispatchEvent({
    type: "keyup",
    key: nextValue.at(-1) ?? "Backspace",
    bubbles: true,
    cancelable: true,
    target: input,
    currentTarget: input,
  } as unknown as Event);
}

function findButtonByText(root: Element, text: string): HTMLButtonElement | null {
  for (const el of root.querySelectorAll("button")) {
    if ((el.textContent ?? "").trim() === text) {
      return el as HTMLButtonElement;
    }
  }
  return null;
}

function findButtonByLabel(root: Element, label: string): HTMLButtonElement | null {
  for (const el of root.querySelectorAll("button")) {
    if (el.getAttribute("aria-label") === label) {
      return el as HTMLButtonElement;
    }
  }
  return null;
}

function findInputByLabel(root: Element, label: string): HTMLInputElement | null {
  for (const el of root.querySelectorAll("input")) {
    if (el.getAttribute("aria-label") === label) {
      return el as HTMLInputElement;
    }
  }
  return null;
}

function isButtonDisabled(btn: HTMLButtonElement): boolean {
  return (
    btn.disabled ||
    btn.hasAttribute("disabled") ||
    btn.getAttribute("aria-disabled") === "true" ||
    btn.hasAttribute("data-disabled")
  );
}

describe("ServicesDrawer ergonomics", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
  });

  function mountDrawer(controller: ServicesController) {
    const dom = installTestDom({
      clientWidth: () => 440,
      clientHeight: () => 500,
      scrollWidth: () => 440,
      scrollHeight: () => 500,
    });
    cleanups.push(() => dom.cleanup());
    cleanups.push(installInputElementDom(dom.doc));

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRootFn(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    act(() => {
      root.render(
        createElement(
          mods.TooltipProvider,
          null,
          createElement(mods.ServicesDrawer, { controller }),
        ),
      );
    });
    return { host, dom, root };
  }

  test("running status dot resolves semantic color.success token and chrome preserves user-select rules", async () => {
    const transport: ServicesTransport = {
      requestJson: async () => ({
        ok: true,
        status: 200,
        data: { ok: true, services: [REDIS_RUNNING, POSTGRES_STOPPED, RUSTFS_DRIFTED] },
        text: "",
      }),
      wsProtocols: (p) => [p, "tok"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: (url, protocols, handlers) => new FakeWebSocket(url, protocols, handlers),
    };
    const controller = new ServicesController(transport);
    cleanups.push(() => controller.dispose());
    await controller.open();

    const { host } = mountDrawer(controller);

    const drawerEl = host.querySelector("[data-services-drawer]")!;
    const drawerCss = cssRulesForClasses(mods.css, drawerEl.getAttribute("class") ?? "");
    expect(drawerCss).toContain("user-select:none");

    const runningDot = host.querySelector('[data-service-status-dot="running"]')!;
    const runningCss = cssRulesForClasses(mods.css, runningDot.getAttribute("class") ?? "");
    expect(runningCss).toContain(`background-color:${mods.color.success}`);
    expect(runningCss).not.toContain(`background-color:${mods.color.accent}`);

    const driftedDot = host.querySelector('[data-service-status-dot="config_drifted"]')!;
    const driftedCss = cssRulesForClasses(mods.css, driftedDot.getAttribute("class") ?? "");
    expect(driftedCss).toContain(`background-color:${mods.color.warning}`);
  });

  test("Start All / Stop All cover drifted containers, disable controls while busy, reconcile partial failures, and surface closed-drawer approvals", async () => {
    const statuses = new Map<string, ServiceStatusItem>([
      ["redis", REDIS_RUNNING],
      ["postgres", POSTGRES_STOPPED],
    ]);
    const calls: Array<{ readonly path: string; readonly body: unknown }> = [];
    let nextStartResponse: (() => Promise<ServiceJsonResponse>) | null = null;
    let nextStopResponse: (() => Promise<ServiceJsonResponse>) | null = null;

    const transport: ServicesTransport = {
      requestJson: async (_method, path, body) => {
        if (path === "/api/services/status") {
          return {
            ok: true,
            status: 200,
            data: { ok: true, services: [...statuses.values()] },
            text: "",
          };
        }
        calls.push({ path, body });
        if (path === "/api/services/start") {
          if (nextStartResponse) {
            const fn = nextStartResponse;
            nextStartResponse = null;
            return fn();
          }
          for (const [name, item] of statuses) {
            statuses.set(name, { ...item, status: "running", ports: { port: 5432 } });
          }
          return { ok: true, status: 200, data: { ok: true, report: {} }, text: "" };
        }
        if (path === "/api/services/stop") {
          if (nextStopResponse) {
            const fn = nextStopResponse;
            nextStopResponse = null;
            return fn();
          }
          for (const [name, item] of statuses) {
            statuses.set(name, { ...item, status: "stopped", ports: {} });
          }
          return { ok: true, status: 200, data: { ok: true, report: {} }, text: "" };
        }
        return { ok: true, status: 200, data: { ok: true }, text: "" };
      },
      wsProtocols: (p) => [p, "tok"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: (url, protocols, handlers) => new FakeWebSocket(url, protocols, handlers),
    };

    const controller = new ServicesController(transport);
    cleanups.push(() => controller.dispose());
    await controller.open();

    const { host } = mountDrawer(controller);
    const startAllBtn = () => findButtonByText(host, "Start All")!;
    const stopAllBtn = () => findButtonByText(host, "Stop All")!;

    await act(async () => {
      startAllBtn().click();
      await flushMicrotasks();
    });
    expect(calls).toEqual([{ path: "/api/services/start", body: {} }]);
    expect(isButtonDisabled(startAllBtn())).toBe(true);
    expect(isButtonDisabled(stopAllBtn())).toBe(false);

    // Partial Stop All failure updates already-stopped rows and surfaces alert.
    statuses.set("rustfs", { ...RUSTFS_DRIFTED, status: "running", ports: { s3: 9000 } });
    await act(async () => {
      await controller.refresh();
    });
    nextStopResponse = async () => {
      statuses.set("redis", { ...REDIS_RUNNING, status: "stopped", ports: {} });
      return {
        ok: false,
        status: 500,
        data: { ok: false, errorTag: "StopFailed", message: "rustfs failed to stop" },
        text: "",
      };
    };
    await act(async () => {
      stopAllBtn().click();
      await flushMicrotasks();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("rustfs failed to stop");
    expect(findButtonByLabel(host, `${t.services.start} redis`)).not.toBeNull();
    act(() => {
      findButtonByText(host, t.services.close)!.click();
    });

    // Config-drifted container keeps Stop All enabled and disables controls while in flight across close/reopen.
    statuses.set("rustfs", RUSTFS_DRIFTED);
    await act(async () => {
      await controller.refresh();
    });
    expect(isButtonDisabled(stopAllBtn())).toBe(false);
    const deferredStop = createDeferred<ServiceJsonResponse>();
    nextStopResponse = () => deferredStop.promise;
    act(() => {
      stopAllBtn().click();
    });
    await act(async () => {
      controller.close();
      await controller.open();
    });
    expect(isButtonDisabled(startAllBtn())).toBe(true);
    expect(isButtonDisabled(stopAllBtn())).toBe(true);
    await act(async () => {
      deferredStop.resolve({ ok: true, status: 200, data: { ok: true, report: {} }, text: "" });
      await flushMicrotasks();
    });

    // Approval required while drawer is closed surfaces approval banner on reopen.
    const deferredStart = createDeferred<ServiceJsonResponse>();
    nextStartResponse = () => deferredStart.promise;
    let pendingStart: Promise<unknown> = Promise.resolve();
    act(() => {
      pendingStart = controller.startAll();
      controller.close();
    });
    await act(async () => {
      deferredStart.resolve({
        ok: false,
        status: 409,
        data: {
          errorTag: "ServicesApprovalRequiredError",
          approval: {
            pinnedImages: { redis: "redis:7.4" },
            volumes: ["takten-redis"],
            initSqlPaths: [],
            hasCustomServices: false,
          },
        },
        text: "",
      });
      await pendingStart;
      await controller.open();
    });
    const approveBtn = findButtonByText(host, t.services.approveAndStart);
    expect(approveBtn).not.toBeNull();
    await act(async () => {
      approveBtn!.click();
      await flushMicrotasks();
    });
    expect(calls.at(-1)).toEqual({ path: "/api/services/start", body: { approve: true } });
  });

  test("logs filter, clear, and clipboard copy (missing/rejected/unmount-safe)", async () => {
    let socket: FakeWebSocket | null = null;
    const transport: ServicesTransport = {
      requestJson: async () => ({
        ok: true,
        status: 200,
        data: { ok: true, services: [REDIS_RUNNING] },
        text: "",
      }),
      wsProtocols: (p) => [p, "tok"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: (url, protocols, handlers) => {
        socket = new FakeWebSocket(url, protocols, handlers);
        return socket;
      },
    };
    const controller = new ServicesController(transport);
    cleanups.push(() => controller.dispose());
    await controller.open();

    const { host, root } = mountDrawer(controller);
    act(() => {
      controller.openLogs("redis");
      socket!.emitLine("INFO Server started");
      socket!.emitLine("WARN Slow query detected");
      socket!.emitLine("ERROR Connection lost");
      socket!.emitLine("info Ready to accept");
    });

    const preLines = () => [...host.querySelectorAll("pre")].map((el) => el.textContent);
    expect(preLines()).toHaveLength(4);
    expect(
      cssRulesForClasses(mods.css, host.querySelector("pre")!.getAttribute("class") ?? ""),
    ).toContain("user-select:text");

    const searchInput = findInputByLabel(host, "Filter logs")!;
    act(() => {
      emitNativeInput(searchInput, "info");
    });
    expect(preLines()).toEqual(["INFO Server started", "info Ready to accept"]);
    expect(host.querySelector("[data-logs-match-count]")?.textContent).toBe("2 / 4");

    const copiedTexts: string[] = [];
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    cleanups.push(() => {
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copiedTexts.push(text);
          },
        },
      },
    });
    await act(async () => {
      findButtonByLabel(host, "Copy logs")!.click();
      await flushMicrotasks();
    });
    expect(copiedTexts).toEqual(["INFO Server started\ninfo Ready to accept"]);
    expect(host.querySelector('[data-logs-copy-status="copied"]')?.textContent).toContain("Copied");

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {},
    });
    act(() => {
      findButtonByLabel(host, "Copy logs")!.click();
    });
    expect(host.querySelector('[data-logs-copy-status="failed"]')?.textContent).toContain(
      "Clipboard unavailable",
    );
    expect(document.body.querySelectorAll("textarea")).toHaveLength(0);

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: { clipboard: { writeText: () => Promise.reject(new Error("Permission denied")) } },
    });
    await act(async () => {
      findButtonByLabel(host, "Copy logs")!.click();
      await flushMicrotasks();
    });
    expect(host.querySelector('[data-logs-copy-status="failed"]')?.textContent).toContain(
      "Permission denied",
    );

    act(() => {
      findButtonByLabel(host, "Clear log filter")!.click();
    });
    expect(preLines()).toHaveLength(4);
    act(() => {
      findButtonByLabel(host, "Clear logs")!.click();
    });
    expect(preLines()).toEqual([]);

    const delayedCopy = createDeferred<void>();
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: { clipboard: { writeText: () => delayedCopy.promise } },
    });
    const setTimeoutSpy = spyOn(globalThis, "setTimeout");
    cleanups.push(() => setTimeoutSpy.mockRestore());
    act(() => {
      socket!.emitLine("tail");
      findButtonByLabel(host, "Copy logs")!.click();
    });
    const callsBeforeUnmount = setTimeoutSpy.mock.calls.length;
    act(() => root.unmount());
    await act(async () => {
      delayedCopy.resolve();
      await flushMicrotasks();
    });
    expect(setTimeoutSpy.mock.calls.length).toBe(callsBeforeUnmount);
  });

  test("C-13: backdrop click and capture-phase Escape close the Services drawer", async () => {
    const controller1 = new ServicesController({
      requestJson: async () => ({
        ok: true,
        status: 200,
        data: { ok: true, services: [REDIS_RUNNING] },
        text: "",
      }),
      wsProtocols: (p) => [p, "tok"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: (url, protocols, handlers) => new FakeWebSocket(url, protocols, handlers),
    });
    const { host } = mountDrawer(controller1);
    await act(async () => {
      await controller1.open();
      await flushMicrotasks();
    });
    expect(host.querySelector("[data-services-drawer]")).not.toBeNull();
    const backdrop = host.querySelector("[data-services-backdrop]") as HTMLElement | null;
    expect(backdrop).not.toBeNull();

    // Clicking backdrop closes drawer cleanly.
    act(() => {
      backdrop!.click();
    });
    expect(host.querySelector("[data-services-drawer]")).toBeNull();

    // Capture-phase Escape closes even if another target stops bubbling propagation.
    const controller2 = new ServicesController({
      requestJson: async () => ({
        ok: true,
        status: 200,
        data: { ok: true, services: [REDIS_RUNNING] },
        text: "",
      }),
      wsProtocols: (p) => [p, "tok"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: (url, protocols, handlers) => new FakeWebSocket(url, protocols, handlers),
    });
    const second = mountDrawer(controller2);
    const capturedListeners = new Set<(ev: unknown) => void>();
    const origAdd = window.addEventListener;
    const origRemove = window.removeEventListener;
    window.addEventListener = ((
      type: string,
      fn: EventListenerOrEventListenerObject,
      opts?: boolean | AddEventListenerOptions,
    ) => {
      if (type === "keydown" && (opts === true || (typeof opts === "object" && opts?.capture))) {
        capturedListeners.add(fn as (ev: unknown) => void);
      }
      return origAdd?.call(window, type, fn, opts);
    }) as typeof window.addEventListener;
    window.removeEventListener = ((
      type: string,
      fn: EventListenerOrEventListenerObject,
      opts?: boolean | EventListenerOptions,
    ) => {
      if (type === "keydown") capturedListeners.delete(fn as (ev: unknown) => void);
      return origRemove?.call(window, type, fn, opts);
    }) as typeof window.removeEventListener;
    cleanups.push(() => {
      window.addEventListener = origAdd;
      window.removeEventListener = origRemove;
    });
    await act(async () => {
      await controller2.open();
      await flushMicrotasks();
    });
    expect(second.host.querySelector("[data-services-drawer]")).not.toBeNull();
    expect(capturedListeners.size).toBeGreaterThan(0);
    act(() => {
      const ev = {
        type: "keydown",
        key: "Escape",
        bubbles: true,
        cancelable: true,
        preventDefault() {},
        stopPropagation() {},
      };
      for (const listener of capturedListeners) listener(ev);
    });
    expect(second.host.querySelector("[data-services-drawer]")).toBeNull();
  });
});
