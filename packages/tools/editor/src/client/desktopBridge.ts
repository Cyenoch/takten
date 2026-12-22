import type { PageAction } from "@takten/session/desktop-protocol";

import { desktopChannel, subscribeDesktopMenu } from "./codeChannel";
import { readWindowChrome, triggerWindowControl, type WindowControlAction } from "./windowChrome";

const MENU_COMMANDS = [
  "save",
  "edit.undo",
  "edit.redo",
  "navigate.back",
  "navigate.forward",
  "play.pause",
  "play.step",
] as const;

export type DesktopMenuCommand = (typeof MENU_COMMANDS)[number];
export type DesktopMenuState = Readonly<Record<DesktopMenuCommand, boolean>>;

const PERFORM_COMMANDS: ReadonlySet<string> = new Set([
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
]);

const DEFAULT_DEBOUNCE_MS = 100;
const CLOSE_DEDUPE_MS = 80;
const MODAL_OVERLAY_SELECTOR = '[aria-modal="true"][data-open], [role="dialog"][aria-modal="true"]';
const MIN_BAR_HEIGHT = 24;
const MAX_BAR_HEIGHT = 80;
const TEXT_FIELD_SELECTOR = "input, textarea, [contenteditable]";
const INTERACTIVE_CODE_CONTROL_SELECTOR = "button, [role=button], [role=tab]";
const NON_TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function isEditableTextTarget(active: Element | null): boolean {
  const candidate = active?.closest(TEXT_FIELD_SELECTOR) ?? null;
  if (candidate === null) return false;
  const tag = candidate.tagName?.toUpperCase();
  if (tag === "INPUT" || (tag === undefined && "type" in candidate)) {
    const typed = candidate as Element & { readonly type?: unknown };
    const rawType =
      typeof typed.type === "string" ? typed.type : (candidate.getAttribute?.("type") ?? "text");
    const normalizedType = (rawType || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(normalizedType);
  }
  if (tag === "TEXTAREA") return true;
  const editableAttr = candidate.getAttribute?.("contenteditable");
  if (editableAttr?.toLowerCase() === "false") return false;
  if ((candidate as { isContentEditable?: unknown }).isContentEditable === false) return false;
  return true;
}

export interface DesktopBridgeDeps {
  readonly isDesktop?: boolean | (() => boolean);
  readonly sendAction?: (action: PageAction) => Promise<unknown> | void;
  readonly service?: { post(path: string, body: unknown): Promise<unknown> };
  readonly subscribeMenuCommand?: (listener: (command: string) => void) => () => void;
  readonly perform: (actionId: string) => void;
  readonly undoCode?: () => boolean | void;
  readonly redoCode?: () => boolean | void;
  readonly closeActiveTabOrDiff?: () => boolean;
  readonly hasOpenModal?: () => boolean;
  readonly windowControl?: (action: WindowControlAction) => void;
  readonly getActiveElement?: () => Element | null;
  readonly execCommand?: (command: "undo" | "redo") => boolean | void;
  readonly getMenuState?: () => DesktopMenuState;
  readonly debounceMs?: number;
  readonly now?: () => number;
}

export interface DesktopBridge {
  readonly isDesktop: boolean;
  start(): () => void;
  dispose(): void;
  handleMenuCommand(command: string): void;
  handleKeyboardCloseIntent(command: "window.closeTabOrWindow" | "window.closeWindow"): void;
  syncMenu(state?: DesktopMenuState): void;
  syncTitlebarMetrics(barHeight: number): void;
  reveal(path: string): Promise<void>;
  openLauncher(): Promise<void>;
  openProject(): Promise<void>;
}

function menuStatesEqual(a: DesktopMenuState, b: DesktopMenuState): boolean {
  return MENU_COMMANDS.every((cmd) => a[cmd] === b[cmd]);
}

function normalizeMenuState(state: DesktopMenuState): DesktopMenuState {
  return {
    save: Boolean(state.save),
    "edit.undo": Boolean(state["edit.undo"]),
    "edit.redo": Boolean(state["edit.redo"]),
    "navigate.back": Boolean(state["navigate.back"]),
    "navigate.forward": Boolean(state["navigate.forward"]),
    "play.pause": Boolean(state["play.pause"]),
    "play.step": Boolean(state["play.step"]),
  };
}

/** Coordinates bidirectional desktop shell menu routing, focus-aware undo/redo, tab/window close, and debounced state sync. */
export function createDesktopBridge(deps: DesktopBridgeDeps): DesktopBridge {
  const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const now = deps.now ?? (() => Date.now());
  const subscribeMenu = deps.subscribeMenuCommand ?? subscribeDesktopMenu;
  const windowControl = deps.windowControl ?? triggerWindowControl;
  const hasOpenModal =
    deps.hasOpenModal ??
    (() => Boolean(globalThis.document?.querySelector?.(MODAL_OVERLAY_SELECTOR)));
  const getActiveElement =
    deps.getActiveElement ?? (() => globalThis.document?.activeElement ?? null);

  let disposed = false;
  let unsubscribeMenu: (() => void) | null = null;
  let menuTimer: ReturnType<typeof setTimeout> | null = null;
  let metricsTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingMenu: DesktopMenuState | null = null;
  let lastSentMenu: DesktopMenuState | null = null;
  let pendingBarHeight: number | null = null;
  let lastSentBarHeight: number | null = null;
  let lastKeyboardCloseAt = Number.NEGATIVE_INFINITY;
  let lastMenuCloseAt = Number.NEGATIVE_INFINITY;

  const resolveIsDesktop = (): boolean => {
    if (typeof deps.isDesktop === "function") return Boolean(deps.isDesktop());
    if (typeof deps.isDesktop === "boolean") return deps.isDesktop;
    return desktopChannel.state.isDesktop || readWindowChrome().desktop;
  };

  const dispatchAction = async (action: PageAction): Promise<void> => {
    if (deps.sendAction) {
      await deps.sendAction(action);
      return;
    }
    if (deps.service) {
      await deps.service.post("/_editor/desktop/action", action);
    }
  };

  const runExecCommand = (command: "undo" | "redo", active: Element | null): void => {
    if (deps.execCommand) {
      deps.execCommand(command);
      return;
    }
    const doc = active?.ownerDocument ?? globalThis.document;
    doc?.execCommand?.(command);
  };

  const routeUndoRedo = (kind: "undo" | "redo"): void => {
    const active = getActiveElement();
    const editableText = isEditableTextTarget(active);
    const inFindWidget = editableText && active?.closest(".find-widget") != null;
    if (inFindWidget) {
      runExecCommand(kind, active);
      return;
    }
    const inCodeEditor =
      active?.closest("[data-code-editor]") != null &&
      active.closest(INTERACTIVE_CODE_CONTROL_SELECTOR) == null;
    if (inCodeEditor) {
      if (kind === "undo") deps.undoCode?.();
      else deps.redoCode?.();
      return;
    }
    if (editableText) {
      runExecCommand(kind, active);
      return;
    }
    deps.perform(kind);
  };

  const handleMenuCommand = (command: string): void => {
    if (disposed || !resolveIsDesktop()) return;
    if (command === "edit.undo") {
      routeUndoRedo("undo");
      return;
    }
    if (command === "edit.redo") {
      routeUndoRedo("redo");
      return;
    }
    if (command === "window.closeTabOrWindow") {
      if (hasOpenModal()) return;
      // Strict Game Engine Editor UX: Cmd/Ctrl+W is strictly inner-tab scoped and NEVER closes the Editor window.
      if (!deps.closeActiveTabOrDiff) return;
      try {
        deps.closeActiveTabOrDiff();
      } catch {
        return;
      }
      return;
    }
    if (command === "window.closeWindow") {
      windowControl("close");
      return;
    }
    if (command.startsWith("play.") && hasOpenModal()) return;
    if (PERFORM_COMMANDS.has(command)) {
      deps.perform(command);
    }
  };

  const flushMenu = (): void => {
    menuTimer = null;
    if (disposed || !resolveIsDesktop() || pendingMenu === null) return;
    const candidate = pendingMenu;
    pendingMenu = null;
    if (lastSentMenu !== null && menuStatesEqual(lastSentMenu, candidate)) return;
    lastSentMenu = candidate;
    const items = MENU_COMMANDS.map((command) => ({ command, enabled: candidate[command] }));
    void dispatchAction({ _tag: "SetMenu", items }).catch(() => {
      if (lastSentMenu === candidate) lastSentMenu = null;
    });
  };

  const flushMetrics = (): void => {
    metricsTimer = null;
    if (disposed || !resolveIsDesktop() || pendingBarHeight === null) return;
    const barHeight = pendingBarHeight;
    pendingBarHeight = null;
    if (lastSentBarHeight === barHeight) return;
    lastSentBarHeight = barHeight;
    void dispatchAction({ _tag: "SetTitlebarMetrics", barHeight }).catch(() => {
      if (lastSentBarHeight === barHeight) lastSentBarHeight = null;
    });
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unsubscribeMenu?.();
    unsubscribeMenu = null;
    if (menuTimer !== null) {
      clearTimeout(menuTimer);
      menuTimer = null;
    }
    if (metricsTimer !== null) {
      clearTimeout(metricsTimer);
      metricsTimer = null;
    }
    pendingMenu = null;
    pendingBarHeight = null;
  };

  const handleSubscribedMenuCommand = (command: string): void => {
    if (command === "window.closeTabOrWindow" || command === "window.closeWindow") {
      const ts = now();
      if (ts - lastKeyboardCloseAt < CLOSE_DEDUPE_MS) return;
      lastMenuCloseAt = ts;
    }
    handleMenuCommand(command);
  };

  const handleKeyboardCloseIntent = (
    command: "window.closeTabOrWindow" | "window.closeWindow",
  ): void => {
    if (disposed || !resolveIsDesktop()) return;
    const ts = now();
    if (ts - lastMenuCloseAt < CLOSE_DEDUPE_MS) return;
    lastKeyboardCloseAt = ts;
    handleMenuCommand(command);
  };

  return {
    get isDesktop(): boolean {
      return resolveIsDesktop();
    },
    start(): () => void {
      if (!disposed && unsubscribeMenu === null) {
        unsubscribeMenu = subscribeMenu(handleSubscribedMenuCommand);
      }
      return dispose;
    },
    dispose,
    handleMenuCommand,
    handleKeyboardCloseIntent,
    syncMenu(state?: DesktopMenuState): void {
      if (disposed || !resolveIsDesktop()) return;
      const next = state ?? deps.getMenuState?.();
      if (!next) return;
      if (pendingMenu && menuStatesEqual(pendingMenu, next)) return;
      pendingMenu = normalizeMenuState(next);
      if (menuTimer !== null) clearTimeout(menuTimer);
      menuTimer = setTimeout(flushMenu, debounceMs);
    },
    syncTitlebarMetrics(barHeight: number): void {
      if (disposed || !resolveIsDesktop()) return;
      if (!Number.isFinite(barHeight)) return;
      const normalized = Math.round(barHeight);
      if (normalized < MIN_BAR_HEIGHT || normalized > MAX_BAR_HEIGHT) return;
      pendingBarHeight = normalized;
      if (metricsTimer !== null) clearTimeout(metricsTimer);
      metricsTimer = setTimeout(flushMetrics, debounceMs);
    },
    async reveal(path: string): Promise<void> {
      if (disposed || !resolveIsDesktop() || path.length === 0) return;
      await dispatchAction({ _tag: "Reveal", path });
    },
    async openLauncher(): Promise<void> {
      if (disposed || !resolveIsDesktop()) return;
      await dispatchAction({ _tag: "OpenLauncher" });
    },
    async openProject(): Promise<void> {
      if (disposed || !resolveIsDesktop()) return;
      await dispatchAction({ _tag: "OpenProject" });
    },
  };
}
