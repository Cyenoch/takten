import { isComposing } from "../ui/formValidation";
import type { WorkspaceViewMode } from "./code/store";
import type { Action, EditorService } from "./editor";

export const isMacPlatform = (): boolean =>
  /Mac|iP(?:hone|ad|od)/.test(globalThis.navigator?.platform ?? "");

/** Matches `Mod+W` / `Mod+Shift+W` outside IME composition for desktop close-tab/window interception. */
export function matchDesktopCloseShortcut(
  event: KeyboardEvent,
): "window.closeTabOrWindow" | "window.closeWindow" | null {
  if (isComposing(event)) return null;
  if (matches(event, "Mod+Shift+W")) return "window.closeWindow";
  if (matches(event, "Mod+W")) return "window.closeTabOrWindow";
  return null;
}

/** Whether the keys that are held are exactly those of `shortcut`, e.g. `Mod+Shift+Z` or `Ctrl+-`. */
export function matches(event: KeyboardEvent, shortcut: string): boolean {
  const parts = shortcut.split("+");
  const key = parts.pop() as string;
  const wantsMod = parts.includes("Mod");
  const wantsCtrl = parts.includes("Ctrl");
  const wantsShift = parts.includes("Shift");
  const wantsAlt = parts.includes("Alt");
  const isShiftedQuestion = key === "?" && !wantsMod && !wantsCtrl && !wantsAlt && !wantsShift;
  const mac = isMacPlatform();
  const wantsMeta = mac && wantsMod;
  const wantsCtrlKey = wantsCtrl || (!mac && wantsMod);
  const keyMatches =
    key === "Comma" || key === "Period"
      ? event.code === key
      : key === "-"
        ? event.key === "-" || event.code === "Minus"
        : key === "Space"
          ? event.key === " "
          : wantsAlt && /^[a-z]$/i.test(key)
            ? event.key.toLowerCase() === key.toLowerCase() ||
              event.code === `Key${key.toUpperCase()}`
            : event.key.toLowerCase() === key.toLowerCase();
  return (
    keyMatches &&
    event.metaKey === wantsMeta &&
    event.ctrlKey === wantsCtrlKey &&
    (event.shiftKey === wantsShift || isShiftedQuestion) &&
    event.altKey === wantsAlt
  );
}

const MAC_NAMES: Readonly<Record<string, string>> = {
  Mod: "⌘",
  Ctrl: "⌃",
  Shift: "⇧",
  Alt: "⌥",
  Delete: "⌦",
  Backspace: "⌫",
  Escape: "esc",
  Comma: ",",
  Period: ".",
  ArrowLeft: "←",
  ArrowRight: "→",
};

const NON_MAC_NAMES: Readonly<Record<string, string>> = {
  Mod: "Ctrl",
  Comma: ",",
  Period: ".",
  ArrowLeft: "←",
  ArrowRight: "→",
};

export function shortcutLabel(shortcut: string): string {
  const parts = shortcut.split("+");
  if (isMacPlatform()) return parts.map((part) => MAC_NAMES[part] ?? part).join("");
  return parts.map((part) => NON_MAC_NAMES[part] ?? part).join("+");
}

/** What a text field does with these is what the user means while it has the focus. */
const TEXT_KEYS = /^Mod\+[ACVX]$/;

/** What has the focus may need single keys for itself: text, the game, and lists that are searched by typing. */
const OWN_KEYS =
  "input, textarea, [contenteditable], [data-game], [role=menu], [role=listbox], [role=dialog]";

/** With one of these in focus, Enter and Space press it. */
const PRESSED = "button, a[href], [role=button], [role=combobox], [role=tab]";

/** Above everything else, also for windows of their own. Not while it fades out. */
const MODAL = "[aria-modal=true][data-open]";

/** The element, also of another window, whose classes are not those of this one. */
export const elementOf = (target: EventTarget | null): Element | null =>
  target !== null && "closest" in target ? (target as Element) : null;

/** Shortcuts handled by the workspace shell even when focus is inside `[data-code-editor]`. */
export const CODE_EDITOR_PASSTHROUGH_SHORTCUTS: ReadonlySet<string> = new Set([
  "Mod+S",
  "Mod+Alt+S",
  "Mod+P",
  "Mod+Shift+F",
  "Mod+Shift+E",
  "Mod+K",
  "Mod+B",
  "Mod+Shift+B",
  "Mod+J",
  "Mod+Enter",
  "Mod+Shift+Enter",
  "F9",
  "F10",
  "Shift+F10",
]);

/** Shell / code-routable actions allowed outside `[data-code-editor]` when `mode === "code"`. */
const CODE_MODE_ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
  "view.toggleCode",
  "save",
  "saveAll",
  "undo",
  "redo",
  "find",
  "palette",
  "help.shortcuts",
  "help.shortcuts.question",
  "code.quickOpen",
  "code.search",
  "play.toggle",
  "play.fromStart",
  "play.pause",
  "play.step",
  "play.stepBackward",
]);

const TEXT_FIELDS = "input, textarea, [contenteditable]";
const UNDO_REDO_KEYS = /^Mod\+(?:Shift\+)?Z$/i;
const PLAY_DEBUG_SHORTCUTS: ReadonlySet<string> = new Set(["F9", "F10", "Shift+F10"]);

function isRangeSliderTarget(target: Element | null): boolean {
  if (!target || !("tagName" in target)) return false;
  if (String((target as { tagName?: unknown }).tagName).toLowerCase() !== "input") return false;
  const type =
    (target as { type?: unknown }).type ??
    (typeof target.getAttribute === "function" ? target.getAttribute("type") : null);
  return type === "range";
}

function isAllowedInCodeMode(action: Action): boolean {
  if (action.tool !== undefined) return false;
  return (
    CODE_MODE_ALLOWED_ACTIONS.has(action.id) ||
    action.id.startsWith("layout.") ||
    action.id.startsWith("code.") ||
    action.id.startsWith("navigate.")
  );
}

/**
 * Shortcuts with a modifier work everywhere, single keys only outside of `OWN_KEYS`.
 * When focus is inside `[data-code-editor]`, only `CODE_EDITOR_PASSTHROUGH_SHORTCUTS` are intercepted
 * so Monaco natively handles undo/redo, find/replace, multi-cursor, rename, go-to-definition, etc.
 * When `mode === "code"`, visual/scene/canvas shortcuts are blocked even when focus is outside `[data-code-editor]`.
 * While a dialog has to be answered none does anything, not even what the browser does with it.
 */
export function runShortcut(
  event: KeyboardEvent,
  editor: EditorService,
  mode: WorkspaceViewMode = "visual",
): Action | null {
  const target = elementOf(event.target);
  // A disabled button that has the focus takes every key without using any.
  const isDisabled = target?.closest("[aria-disabled=true]") != null;
  if (isComposing(event) || (event.defaultPrevented && !isDisabled)) return null;
  const presses = event.key === "Enter" || event.key === " ";
  if (presses && !event.metaKey && !event.ctrlKey && target?.closest(PRESSED)) return null;
  const isAsked = (target?.ownerDocument ?? document).querySelector(MODAL) !== null;
  if (target?.closest("[data-game]") && !event.ctrlKey && !event.metaKey) return null;
  const inCodeEditor =
    !isAsked &&
    target?.closest("[data-code-editor]") != null &&
    target.closest("button, [role=button], [role=tab]") == null;
  const typing = isAsked || target?.closest(OWN_KEYS) != null;
  const typingInTextField =
    !isAsked &&
    !inCodeEditor &&
    target?.closest(TEXT_FIELDS) != null &&
    !isRangeSliderTarget(target);
  const inTextOrOverlay =
    isAsked ||
    (target?.closest(TEXT_FIELDS) != null && !isRangeSliderTarget(target)) ||
    target?.closest("[role=menu], [role=listbox], [role=dialog]") != null;
  const found = editor.extensions.state.actions.filter((candidate) => {
    const { shortcut } = candidate;
    if (shortcut === undefined || !matches(event, shortcut)) return false;
    const isNavigate = candidate.id.startsWith("navigate.");
    // A menu already owns the keys between opening and moving focus off its trigger.
    if (
      candidate.id.startsWith("play.") &&
      (target?.ownerDocument ?? document).querySelector(
        "[role=menu][data-open], [role=listbox][data-open]",
      )
    )
      return false;
    if (inCodeEditor) return isNavigate || CODE_EDITOR_PASSTHROUGH_SHORTCUTS.has(shortcut);
    if (
      candidate.id.startsWith("play.") &&
      (inTextOrOverlay ||
        target?.closest("select, [role=combobox], [aria-haspopup=menu][aria-expanded=true]"))
    )
      return false;
    if (candidate.id === "play.pause.space")
      return target?.closest("[data-play-scrubber]") != null && isRangeSliderTarget(target);
    if (typingInTextField && UNDO_REDO_KEYS.test(shortcut)) return false;
    if (mode === "code" && !isAllowedInCodeMode(candidate)) return false;
    if (isNavigate) return true;
    const allowKey =
      /^(?:Mod|F\d)/.test(shortcut) || (/^Shift\+F\d+$/.test(shortcut) && !inTextOrOverlay);
    return !(typing && (TEXT_KEYS.test(shortcut) || !allowKey));
  });
  const tool = editor.activeTool?.id;
  const action =
    found.find((a) => a.tool !== undefined && a.tool === tool) ??
    found.find((a) => a.tool === undefined);
  if (!action) return null;
  const isFree = editor.blocked(action) === null;
  const runnable = isFree || (action.follows === true && editor.connection.isWaiting);
  if (
    inCodeEditor &&
    !isAsked &&
    action.shortcut !== undefined &&
    PLAY_DEBUG_SHORTCUTS.has(action.shortcut) &&
    !runnable
  ) {
    return null;
  }
  event.preventDefault();
  if (isAsked || (event.repeat && (action.id === "play.pause" || action.id === "play.pause.space")))
    return null;
  return runnable ? action : null;
}

/**
 * Capture-phase helper for `[data-code-editor]` targets: intercepts `CODE_EDITOR_PASSTHROUGH_SHORTCUTS`
 * before Monaco's bubble-phase handlers (e.g. `Mod+Enter` / `Mod+Shift+Enter`) can consume them.
 */
export function runCodeEditorPassthroughShortcut(
  event: KeyboardEvent,
  editor: EditorService,
  mode: WorkspaceViewMode = "visual",
): Action | null {
  const target = elementOf(event.target);
  const inCodeEditor =
    target?.closest("[data-code-editor]") != null &&
    target.closest("button, [role=button], [role=tab]") == null;
  if (!inCodeEditor) return null;
  let isPassthrough = false;
  for (const sc of CODE_EDITOR_PASSTHROUGH_SHORTCUTS) {
    if (matches(event, sc)) {
      isPassthrough = true;
      break;
    }
  }
  if (!isPassthrough) return null;
  const action = runShortcut(event, editor, mode);
  if (event.defaultPrevented) {
    event.stopPropagation();
  }
  return action;
}
