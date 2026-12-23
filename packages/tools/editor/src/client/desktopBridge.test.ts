import { describe, expect, test } from "bun:test";
import type { PageAction } from "@takten/session/desktop-protocol";

import { withPatchedGlobals } from "../testing";
import {
  desktopChannel,
  followCode,
  isDesktopCodeChannel,
  subscribeDesktopMenu,
} from "./codeChannel";
import { createDesktopBridge, type DesktopMenuState } from "./desktopBridge";
import type { WindowControlAction } from "./windowChrome";

interface FakeSocket {
  onopen?: () => void;
  onmessage?: (ev: { readonly data: string }) => void;
  onclose?: () => void;
  close(): void;
}

interface FakeElementOptions {
  readonly tagName?: string;
  readonly type?: string;
  readonly attributes?: Readonly<Record<string, string>>;
  readonly isContentEditable?: boolean;
  readonly ownerDocument?: Document;
}

function fakeElement(
  selectors: readonly string[],
  options: FakeElementOptions | Document = {},
): Element {
  const opts: FakeElementOptions = "execCommand" in options ? { ownerDocument: options } : options;
  return {
    tagName: opts.tagName,
    type: opts.type,
    isContentEditable: opts.isContentEditable,
    ownerDocument: opts.ownerDocument,
    getAttribute(name: string) {
      return opts.attributes?.[name] ?? null;
    },
    closest(selector: string) {
      const parts = selector.split(/\s*,\s*/);
      return parts.some((part) => selectors.includes(part)) ? (this as unknown as Element) : null;
    },
  } as unknown as Element;
}

describe("createDesktopBridge", () => {
  test("routes edit.undo/edit.redo based on active focus (<input>, [data-code-editor], or visual)", () => {
    let active: Element | null = null;
    const execCalls: string[] = [];
    const codeCalls: string[] = [];
    const performed: string[] = [];

    const bridge = createDesktopBridge({
      isDesktop: true,
      getActiveElement: () => active,
      execCommand: (cmd) => {
        execCalls.push(cmd);
      },
      undoCode: () => {
        codeCalls.push("undo");
      },
      redoCode: () => {
        codeCalls.push("redo");
      },
      perform: (id) => {
        performed.push(id);
      },
    });

    // Plain text input/textarea/contenteditable="true" -> document.execCommand
    active = fakeElement(["input"], { tagName: "INPUT", type: "text" });
    bridge.handleMenuCommand("edit.undo");
    active = fakeElement(["textarea"], { tagName: "TEXTAREA", isContentEditable: false });
    bridge.handleMenuCommand("edit.redo");
    active = fakeElement(["[contenteditable]"], {
      tagName: "DIV",
      attributes: { contenteditable: "true" },
      isContentEditable: true,
    });
    bridge.handleMenuCommand("edit.undo");
    expect(execCalls).toEqual(["undo", "redo", "undo"]);
    expect(codeCalls).toEqual([]);
    expect(performed).toEqual([]);

    // Non-text inputs (range slider, checkbox, button) and contenteditable="false" fall through to visual perform()
    for (const nonTextTarget of [
      fakeElement(["input"], { tagName: "INPUT", type: "range" }),
      fakeElement(["input"], { tagName: "INPUT", type: "checkbox" }),
      fakeElement(["input"], { tagName: "INPUT", type: "button" }),
      fakeElement(["[contenteditable]"], {
        tagName: "DIV",
        attributes: { contenteditable: "false" },
        isContentEditable: false,
      }),
      fakeElement(["input", ".find-widget", "[data-code-editor]"], {
        tagName: "INPUT",
        type: "checkbox",
      }),
    ]) {
      active = nonTextTarget;
      bridge.handleMenuCommand("edit.undo");
      bridge.handleMenuCommand("edit.redo");
    }
    expect(execCalls).toEqual(["undo", "redo", "undo"]);

    // Note: the checkbox inside `.find-widget` + `[data-code-editor]` is not an editable text target,
    // so it passes through `.find-widget` to `[data-code-editor]` code callbacks while the 4 non-code targets hit perform().
    expect(codeCalls).toEqual(["undo", "redo"]);
    expect(performed).toEqual(["undo", "redo", "undo", "redo", "undo", "redo", "undo", "redo"]);

    // Monaco inside [data-code-editor] (even though its internal input is a <textarea>) -> code callbacks
    active = fakeElement(["textarea", "[data-code-editor]"], { tagName: "TEXTAREA" });
    bridge.handleMenuCommand("edit.undo");
    bridge.handleMenuCommand("edit.redo");
    expect(codeCalls).toEqual(["undo", "redo", "undo", "redo"]);
    expect(execCalls).toEqual(["undo", "redo", "undo"]);

    // Monaco find widget text input inside [data-code-editor] -> document.execCommand
    active = fakeElement(["textarea", ".find-widget", "[data-code-editor]"], {
      tagName: "TEXTAREA",
    });
    bridge.handleMenuCommand("edit.undo");
    expect(execCalls).toEqual(["undo", "redo", "undo", "undo"]);

    // Interactive button inside [data-code-editor] or visual canvas -> visual perform("undo"/"redo")
    active = fakeElement(["button", "[data-code-editor]"], { tagName: "BUTTON" });
    bridge.handleMenuCommand("edit.undo");
    active = null;
    bridge.handleMenuCommand("edit.redo");
    expect(performed).toEqual([
      "undo",
      "redo",
      "undo",
      "redo",
      "undo",
      "redo",
      "undo",
      "redo",
      "undo",
      "redo",
    ]);

    bridge.dispose();
  });

  test("keeps window.closeTabOrWindow strictly tab-scoped in Editor and closes window only on window.closeWindow", () => {
    const controls: WindowControlAction[] = [];
    let hasTabOrDiff = true;

    const bridge = createDesktopBridge({
      isDesktop: true,
      perform: () => {},
      closeActiveTabOrDiff: () => {
        if (!hasTabOrDiff) return false;
        hasTabOrDiff = false;
        return true;
      },
      windowControl: (action) => controls.push(action),
    });

    // First call closes active code tab/diff without closing the window.
    bridge.handleMenuCommand("window.closeTabOrWindow");
    expect(controls).toEqual([]);

    // Second call has 0 open tabs/diffs -> safe no-op, NEVER closes the Editor window.
    bridge.handleMenuCommand("window.closeTabOrWindow");
    expect(controls).toEqual([]);

    // window.closeWindow (Cmd/Ctrl+Shift+W) exclusively closes the Editor window even when a tab is open.
    hasTabOrDiff = true;
    bridge.handleMenuCommand("window.closeWindow");
    expect(controls).toEqual(["close"]);
    expect(hasTabOrDiff).toBe(true);

    bridge.dispose();

    // Fail-safe guards: missing closeActiveTabOrDiff, throwing handler, and open modal overlay NEVER close window.
    const safeControls: WindowControlAction[] = [];
    const noHandlerBridge = createDesktopBridge({
      isDesktop: true,
      perform: () => {},
      windowControl: (action) => safeControls.push(action),
    });
    noHandlerBridge.handleMenuCommand("window.closeTabOrWindow");
    expect(safeControls).toEqual([]);
    noHandlerBridge.dispose();

    let modalOpen = true;
    let clockMs = 1_000;
    let tabCloses = 0;
    const menuListeners = new Set<(cmd: string) => void>();
    const guardedBridge = createDesktopBridge({
      isDesktop: true,
      perform: () => {},
      hasOpenModal: () => modalOpen,
      now: () => clockMs,
      subscribeMenuCommand: (listener) => {
        menuListeners.add(listener);
        return () => menuListeners.delete(listener);
      },
      closeActiveTabOrDiff: () => {
        tabCloses += 1;
        if (tabCloses === 1) throw new Error("transient error");
        return true;
      },
      windowControl: (action) => safeControls.push(action),
    });
    const stopGuarded = guardedBridge.start();

    // Open modal blocks both tab close and window close.
    guardedBridge.handleMenuCommand("window.closeTabOrWindow");
    expect(tabCloses).toBe(0);
    expect(safeControls).toEqual([]);

    // Throwing handler fails safe without closing window.
    modalOpen = false;
    guardedBridge.handleMenuCommand("window.closeTabOrWindow");
    expect(tabCloses).toBe(1);
    expect(safeControls).toEqual([]);

    // Native menu + WebView keydown firing within 80ms coalesces to ONE close-intent dispatch.
    for (const listener of menuListeners) listener("window.closeTabOrWindow");
    clockMs += 20;
    guardedBridge.handleKeyboardCloseIntent("window.closeTabOrWindow");
    expect(tabCloses).toBe(2);
    expect(safeControls).toEqual([]);

    // After coalescing window (>80ms), next keydown works cleanly.
    clockMs += 100;
    guardedBridge.handleKeyboardCloseIntent("window.closeTabOrWindow");
    expect(tabCloses).toBe(3);
    expect(safeControls).toEqual([]);

    stopGuarded();
  });

  test("routes workspace menu commands and forwards reveal/openLauncher/openProject", async () => {
    const performed: string[] = [];
    const actions: PageAction[] = [];
    const listeners = new Set<(cmd: string) => void>();

    const bridge = createDesktopBridge({
      isDesktop: true,
      perform: (id) => performed.push(id),
      sendAction: (action) => {
        actions.push(action);
      },
      subscribeMenuCommand: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });

    const stop = bridge.start();
    const routed = [
      "save",
      "find",
      "code.search",
      "code.quickOpen",
      "palette",
      "view.toggleCode",
      "navigate.back",
      "navigate.forward",
      "play.toggle",
      "play.fromStart",
      "play.pause",
      "play.step",
      "help.shortcuts",
    ];
    for (const cmd of routed) {
      for (const listener of listeners) listener(cmd);
    }
    expect(performed).toEqual(routed);

    await bridge.reveal("src/main.ts");
    await bridge.openLauncher();
    await bridge.openProject();
    expect(actions).toEqual([
      { _tag: "Reveal", path: "src/main.ts" },
      { _tag: "OpenLauncher" },
      { _tag: "OpenProject" },
    ]);

    stop();
    expect(listeners.size).toBe(0);
  });

  test("debounces (100ms) and structurally deduplicates SetMenu and SetTitlebarMetrics", async () => {
    const actions: PageAction[] = [];
    const bridge = createDesktopBridge({
      isDesktop: true,
      perform: () => {},
      sendAction: (action) => {
        actions.push(action);
      },
    });

    const base: DesktopMenuState = {
      save: false,
      "edit.undo": false,
      "edit.redo": false,
      "navigate.back": false,
      "navigate.forward": false,
      "play.pause": false,
      "play.step": false,
    };

    // Rapid updates within 100ms coalesce to the last value.
    bridge.syncMenu({ ...base, save: true });
    bridge.syncMenu({ ...base, save: true, "edit.undo": true });
    bridge.syncTitlebarMetrics(36);
    bridge.syncTitlebarMetrics(40);
    expect(actions).toEqual([]);

    await Bun.sleep(130);
    expect(actions).toEqual([
      {
        _tag: "SetMenu",
        items: [
          { command: "save", enabled: true },
          { command: "edit.undo", enabled: true },
          { command: "edit.redo", enabled: false },
          { command: "navigate.back", enabled: false },
          { command: "navigate.forward", enabled: false },
          { command: "play.pause", enabled: false },
          { command: "play.step", enabled: false },
        ],
      },
      { _tag: "SetTitlebarMetrics", barHeight: 40 },
    ]);

    // Repeating identical values or flickering back before debounce fires emits nothing.
    bridge.syncMenu({ ...base, save: true, "edit.undo": true });
    bridge.syncMenu({ ...base, save: false });
    bridge.syncMenu({ ...base, save: true, "edit.undo": true });
    bridge.syncTitlebarMetrics(36);
    bridge.syncTitlebarMetrics(40);
    await Bun.sleep(130);
    expect(actions).toHaveLength(2);

    // Out-of-range barHeight is ignored safely.
    bridge.syncTitlebarMetrics(10);
    bridge.syncTitlebarMetrics(120);
    await Bun.sleep(130);
    expect(actions).toHaveLength(2);

    bridge.dispose();
  });

  test("is a complete no-op in Web mode and integrates with followCode desktop channel", async () => {
    const performed: string[] = [];
    const actions: PageAction[] = [];
    const controls: WindowControlAction[] = [];

    const webBridge = createDesktopBridge({
      isDesktop: false,
      perform: (id) => performed.push(id),
      sendAction: (action) => {
        actions.push(action);
      },
      windowControl: (action) => controls.push(action),
    });

    expect(webBridge.isDesktop).toBe(false);
    webBridge.handleMenuCommand("save");
    webBridge.handleMenuCommand("window.closeWindow");
    webBridge.syncMenu({
      save: true,
      "edit.undo": true,
      "edit.redo": true,
      "navigate.back": true,
      "navigate.forward": true,
      "play.pause": true,
      "play.step": true,
    });
    webBridge.syncTitlebarMetrics(36);
    await webBridge.reveal("src/main.ts");
    await webBridge.openLauncher();
    await webBridge.openProject();
    await Bun.sleep(130);

    expect(performed).toEqual([]);
    expect(actions).toEqual([]);
    expect(controls).toEqual([]);
    webBridge.dispose();

    // codeChannel integration: Web mode omits desktop, Desktop mode sets isDesktop and delivers commands
    const sockets: FakeSocket[] = [];
    const receivedMenu: string[] = [];
    const unsub = subscribeDesktopMenu((cmd) => receivedMenu.push(cmd));

    try {
      withPatchedGlobals({ location: { href: "http://127.0.0.1:4321/" } }, () => {
        const stopWeb = followCode(
          { set: () => {} },
          {
            buildId: "b1",
            onContentUpdated: () => {},
            onReload: () => {},
            createSocket: () => {
              const s: FakeSocket = { close: () => {} };
              sockets.push(s);
              return s as unknown as WebSocket;
            },
          },
        );
        sockets[0]!.onopen?.();
        sockets[0]!.onmessage?.({ data: JSON.stringify({ buildId: "b1", clearError: true }) });
        expect(isDesktopCodeChannel()).toBe(false);
        // Stray desktopMenu in Web mode is ignored.
        sockets[0]!.onmessage?.({
          data: JSON.stringify({ type: "desktopMenu", command: "save" }),
        });
        expect(receivedMenu).toEqual([]);
        stopWeb();

        const stopDesktop = followCode(
          { set: () => {} },
          {
            buildId: "b2",
            onContentUpdated: () => {},
            onReload: () => {},
            createSocket: () => {
              const s: FakeSocket = { close: () => {} };
              sockets.push(s);
              return s as unknown as WebSocket;
            },
          },
        );
        sockets[1]!.onopen?.();
        sockets[1]!.onmessage?.({
          data: JSON.stringify({ buildId: "b2", clearError: true, desktop: true }),
        });
        expect(desktopChannel.state.isDesktop).toBe(true);
        expect(isDesktopCodeChannel()).toBe(true);

        sockets[1]!.onmessage?.({
          data: JSON.stringify({ type: "desktopMenu", command: "code.quickOpen" }),
        });
        expect(receivedMenu).toEqual(["code.quickOpen"]);

        stopDesktop();
        expect(desktopChannel.state.isDesktop).toBe(false);
      });
    } finally {
      unsub();
    }
  });

  test("recovers dedupe cache after transient sendAction/service.post failure and cancels pending timers on dispose", async () => {
    let shouldFail = true;
    const sent: Array<{ readonly path: string; readonly body: unknown }> = [];

    const bridge = createDesktopBridge({
      isDesktop: true,
      debounceMs: 25,
      perform: () => {},
      service: {
        async post(path, body) {
          if (shouldFail) throw new Error("transient disconnect");
          sent.push({ path, body });
          return { ok: true };
        },
      },
    });

    const menuState: DesktopMenuState = {
      save: true,
      "edit.undo": false,
      "edit.redo": false,
      "navigate.back": false,
      "navigate.forward": false,
      "play.pause": false,
      "play.step": false,
    };

    // First attempt rejects inside flushMenu/flushMetrics; cache must reset so identical retry succeeds.
    bridge.syncMenu(menuState);
    bridge.syncTitlebarMetrics(36);
    await Bun.sleep(50);
    expect(sent).toEqual([]);

    shouldFail = false;
    bridge.syncMenu(menuState);
    bridge.syncTitlebarMetrics(36);
    await Bun.sleep(50);
    expect(sent).toEqual([
      {
        path: "/_editor/desktop/action",
        body: {
          _tag: "SetMenu",
          items: [
            { command: "save", enabled: true },
            { command: "edit.undo", enabled: false },
            { command: "edit.redo", enabled: false },
            { command: "navigate.back", enabled: false },
            { command: "navigate.forward", enabled: false },
            { command: "play.pause", enabled: false },
            { command: "play.step", enabled: false },
          ],
        },
      },
      {
        path: "/_editor/desktop/action",
        body: { _tag: "SetTitlebarMetrics", barHeight: 36 },
      },
    ]);

    // Direct service.post fallback works for reveal/openLauncher/openProject.
    await bridge.reveal("src/main.ts");
    await bridge.openLauncher();
    await bridge.openProject();
    expect(sent.slice(2)).toEqual([
      { path: "/_editor/desktop/action", body: { _tag: "Reveal", path: "src/main.ts" } },
      { path: "/_editor/desktop/action", body: { _tag: "OpenLauncher" } },
      { path: "/_editor/desktop/action", body: { _tag: "OpenProject" } },
    ]);

    // dispose() cancels pending debounced SetMenu and SetTitlebarMetrics timers.
    bridge.syncMenu({ ...menuState, save: false });
    bridge.syncTitlebarMetrics(40);
    bridge.dispose();
    await Bun.sleep(50);
    expect(sent).toHaveLength(5);
  });

  test("followCode WS disconnect/reconnect delivers desktopMenu once and avoids duplicate onDesktopChange(true)", async () => {
    const sockets: FakeSocket[] = [];
    const desktopChanges: boolean[] = [];
    const handlerMenus: string[] = [];
    const subscribedMenus: string[] = [];
    const unsub = subscribeDesktopMenu((cmd) => subscribedMenus.push(cmd));

    try {
      await withPatchedGlobals({ location: { href: "http://127.0.0.1:4321/" } }, async () => {
        const stop = followCode(
          { set: () => {} },
          {
            buildId: "b-reconnect",
            baseRetryMs: 15,
            maxRetryMs: 30,
            onContentUpdated: () => {},
            onReload: () => {},
            onDesktopChange: (next) => desktopChanges.push(next),
            onDesktopMenu: (cmd) => handlerMenus.push(cmd),
            createSocket: () => {
              const s: FakeSocket = { close: () => {} };
              sockets.push(s);
              return s as unknown as WebSocket;
            },
          },
        );

        expect(sockets).toHaveLength(1);
        sockets[0]!.onopen?.();
        sockets[0]!.onmessage?.({
          data: JSON.stringify({ buildId: "b-reconnect", clearError: true, desktop: true }),
        });
        expect(desktopChanges).toEqual([true]);

        // Simulate disconnect + reconnect
        sockets[0]!.onclose?.();
        await expect.poll(() => sockets, { interval: 5 }).toHaveLength(2);
        sockets[1]!.onopen?.();
        sockets[1]!.onmessage?.({
          data: JSON.stringify({ buildId: "b-reconnect", clearError: true, desktop: true }),
        });
        expect(desktopChanges).toEqual([true]);

        sockets[1]!.onmessage?.({
          data: JSON.stringify({ type: "desktopMenu", command: "navigate.forward" }),
        });
        expect(handlerMenus).toEqual(["navigate.forward"]);
        expect(subscribedMenus).toEqual(["navigate.forward"]);

        stop();
        expect(desktopChanges).toEqual([true, false]);
      });
    } finally {
      unsub();
    }
  });
});
