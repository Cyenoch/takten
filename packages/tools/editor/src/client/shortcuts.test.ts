import { beforeAll, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";

import { withPatchedGlobals } from "../testing";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../ui/testBundle";
import type { Action, EditorService } from "./editor";
import type { buildShortcutGuideGroups as BuildShortcutGuideGroupsType } from "./shortcutGuide";
import {
  CODE_EDITOR_PASSTHROUGH_SHORTCUTS,
  matchDesktopCloseShortcut,
  matches,
  runCodeEditorPassthroughShortcut,
  runShortcut,
  shortcutLabel,
} from "./shortcuts";

let buildShortcutGuideGroups: typeof BuildShortcutGuideGroupsType;

beforeAll(async () => {
  const clientDir = import.meta.dir;
  ({
    mods: { buildShortcutGuideGroups },
  } = await compileEditorTestModule<{
    readonly buildShortcutGuideGroups: typeof BuildShortcutGuideGroupsType;
  }>({
    resolveFrom: dirname(clientDir),
    code: `export { buildShortcutGuideGroups } from ${JSON.stringify(join(clientDir, "shortcutGuide.tsx"))};\n`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

function makeEditor(shortcuts: readonly string[]): EditorService {
  const actions: Action[] = shortcuts.map((shortcut) => ({
    id: `act.${shortcut}`,
    title: shortcut,
    shortcut,
    run: () => {},
  }));
  return {
    extensions: { state: { actions } },
    activeTool: undefined,
    blocked: () => null,
    connection: { isWaiting: false },
  } as unknown as EditorService;
}

function makeActionsEditor(
  specs: readonly { readonly id: string; readonly shortcut: string; readonly tool?: string }[],
  blocked: (action: Action) => string | null = () => null,
): EditorService {
  const actions: Action[] = specs.map((spec) => ({
    id: spec.id,
    title: spec.id,
    shortcut: spec.shortcut,
    ...(spec.tool !== undefined ? { tool: spec.tool } : {}),
    run: () => {},
  }));
  return {
    extensions: { state: { actions } },
    activeTool: undefined,
    blocked,
    connection: { isWaiting: false },
  } as unknown as EditorService;
}

function makeTarget(
  insideCodeEditor: boolean,
  tagSelector?: "input" | "textarea" | "contenteditable" | "button" | "role=button" | "role=tab",
): EventTarget {
  return {
    closest(selector: string) {
      if (selector === "[data-code-editor]") return insideCodeEditor ? {} : null;
      if (tagSelector === undefined) return null;
      if (tagSelector === "contenteditable" && selector.includes("[contenteditable]")) return {};
      if (tagSelector === "role=button" && selector.includes("[role=button]")) return {};
      if (tagSelector === "role=tab" && selector.includes("[role=tab]")) return {};
      if (
        (tagSelector === "input" || tagSelector === "textarea" || tagSelector === "button") &&
        selector.split(/\s*,\s*/).includes(tagSelector)
      ) {
        return {};
      }
      return null;
    },
  } as unknown as EventTarget;
}

function makeKeyEvent(
  shortcut: string,
  target: EventTarget,
  overrides: {
    readonly key?: string;
    readonly code?: string;
    readonly isComposing?: boolean;
  } = {},
): { event: KeyboardEvent; prevented: () => boolean } {
  const parts = shortcut.split("+");
  const key = parts.pop()!;
  const wantsMod = parts.includes("Mod");
  const wantsCtrl = parts.includes("Ctrl");
  const wantsShift = parts.includes("Shift");
  const wantsAlt = parts.includes("Alt");
  const isMac = /Mac|iP(?:hone|ad|od)/.test(globalThis.navigator?.platform ?? "");
  let isPrevented = false;
  const event = {
    key: overrides.key ?? key,
    ...(overrides.code !== undefined ? { code: overrides.code } : {}),
    metaKey: isMac ? wantsMod : false,
    ctrlKey: wantsCtrl || (isMac ? false : wantsMod),
    shiftKey: wantsShift,
    altKey: wantsAlt,
    isComposing: overrides.isComposing ?? false,
    keyCode: overrides.isComposing ? 229 : 0,
    get defaultPrevented() {
      return isPrevented;
    },
    target,
    preventDefault: () => {
      isPrevented = true;
    },
  } as unknown as KeyboardEvent;
  return { event, prevented: () => isPrevented };
}

function withPlatform<T>(platform: string, run: () => T): T {
  const base = globalThis.navigator ?? {};
  return withPatchedGlobals({ navigator: { ...base, platform } }, run);
}

function withDocument<T>(hasModal: boolean, run: () => T): T {
  return withPatchedGlobals(
    {
      document: {
        querySelector: (selector: string) =>
          hasModal && selector === "[aria-modal=true][data-open]" ? {} : null,
      },
    },
    run,
  );
}

describe("shortcuts [data-code-editor] focus isolation", () => {
  test("intercepts only workspace passthrough shortcuts inside [data-code-editor] and leaves Monaco editing keys untouched", () => {
    withDocument(false, () => {
      const allShortcuts = [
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
        "Mod+/",
        "Mod+Z",
        "Mod+Shift+Z",
        "Mod+F",
        "Mod+H",
        "Mod+D",
        "F2",
        "F12",
        "Alt+F12",
        "Mod+Shift+O",
        "Escape",
        "Delete",
      ];
      const editor = makeEditor(allShortcuts);
      const inside = makeTarget(true);
      const insideTextArea = makeTarget(true, "textarea");
      const outside = makeTarget(false);

      for (const expected of [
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
      ]) {
        expect(CODE_EDITOR_PASSTHROUGH_SHORTCUTS.has(expected)).toBe(true);
      }
      expect(CODE_EDITOR_PASSTHROUGH_SHORTCUTS.has("Mod+/")).toBe(false);

      for (const sc of CODE_EDITOR_PASSTHROUGH_SHORTCUTS) {
        const { event, prevented } = makeKeyEvent(sc, inside);
        const action = runShortcut(event, editor);
        expect(action?.id).toBe(`act.${sc}`);
        expect(prevented()).toBe(true);
      }

      // Explicitly verify Mod+Enter and Mod+J pass through when focus is in Monaco's textarea.
      for (const sc of ["Mod+Enter", "Mod+J"]) {
        const { event, prevented } = makeKeyEvent(sc, insideTextArea);
        expect(runShortcut(event, editor, "code")?.id).toBe(`act.${sc}`);
        expect(prevented()).toBe(true);
      }

      const monacoNativeKeys = [
        "Mod+Z",
        "Mod+Shift+Z",
        "Mod+F",
        "Mod+H",
        "Mod+D",
        "F2",
        "F12",
        "Alt+F12",
        "Mod+Shift+O",
        "Escape",
        "Delete",
      ];
      for (const sc of monacoNativeKeys) {
        const { event, prevented } = makeKeyEvent(sc, inside);
        const action = runShortcut(event, editor);
        expect(action).toBeNull();
        expect(prevented()).toBe(false);

        // Outside [data-code-editor], the same shortcuts still fire editor actions.
        const outEv = makeKeyEvent(sc, outside);
        expect(runShortcut(outEv.event, editor)?.id).toBe(`act.${sc}`);
      }
    });
  });

  test("blocks visual/scene shortcuts in code mode even when focus is outside [data-code-editor], while routing shell/undo/redo/find", () => {
    withDocument(false, () => {
      const editor = makeActionsEditor([
        { id: "view.toggleCode", shortcut: "Mod+Shift+E" },
        { id: "save", shortcut: "Mod+S" },
        { id: "saveAll", shortcut: "Mod+Alt+S" },
        { id: "undo", shortcut: "Mod+Z" },
        { id: "redo", shortcut: "Mod+Shift+Z" },
        { id: "find", shortcut: "Mod+F" },
        { id: "palette", shortcut: "Mod+K" },
        { id: "code.quickOpen", shortcut: "Mod+P" },
        { id: "code.search", shortcut: "Mod+Shift+F" },
        { id: "layout.toggle.left", shortcut: "Mod+B" },
        { id: "play.toggle", shortcut: "Mod+Enter" },
        { id: "selectAll", shortcut: "Mod+A" },
        { id: "selectNone", shortcut: "Escape" },
        { id: "delete", shortcut: "Delete" },
        { id: "delete.backspace", shortcut: "Backspace" },
        { id: "duplicate", shortcut: "Mod+D" },
        { id: "cut", shortcut: "Mod+X" },
        { id: "copy", shortcut: "Mod+C" },
        { id: "paste", shortcut: "Mod+V" },
        { id: "rename", shortcut: "F2" },
        { id: "viewport.frame", shortcut: "F" },
        { id: "viewport.grid", shortcut: "G" },
        { id: "tool.move", shortcut: "W" },
        { id: "tiles.erase", shortcut: "E", tool: "tiles" },
      ]);
      const tabBarOrPanel = makeTarget(false);
      const searchInput = makeTarget(false, "input");

      // Visual-only actions MUST NOT fire in code mode when focus is on tab bar / FilesPanel / TopBar.
      for (const sc of [
        "Mod+A",
        "Escape",
        "Delete",
        "Backspace",
        "Mod+D",
        "Mod+X",
        "Mod+C",
        "Mod+V",
        "F2",
        "F",
        "G",
        "W",
        "E",
      ]) {
        const { event, prevented } = makeKeyEvent(sc, tabBarOrPanel);
        expect(runShortcut(event, editor, "code")).toBeNull();
        expect(prevented()).toBe(false);
      }

      // Workspace + routable code commands MUST work when focus is outside Monaco in code mode.
      for (const [sc, expectedId] of [
        ["Mod+Shift+E", "view.toggleCode"],
        ["Mod+S", "save"],
        ["Mod+Alt+S", "saveAll"],
        ["Mod+Z", "undo"],
        ["Mod+Shift+Z", "redo"],
        ["Mod+F", "find"],
        ["Mod+K", "palette"],
        ["Mod+P", "code.quickOpen"],
        ["Mod+Shift+F", "code.search"],
        ["Mod+B", "layout.toggle.left"],
        ["Mod+Enter", "play.toggle"],
      ] as const) {
        const { event, prevented } = makeKeyEvent(sc, tabBarOrPanel);
        expect(runShortcut(event, editor, "code")?.id).toBe(expectedId);
        expect(prevented()).toBe(true);
      }

      // When typing in an external <input> (e.g. SearchPanel / QuickOpen) in code mode,
      // Mod+Z / Mod+Shift+Z must stay native to the <input> rather than mutating the code file.
      for (const sc of ["Mod+Z", "Mod+Shift+Z"]) {
        const { event, prevented } = makeKeyEvent(sc, searchInput);
        expect(runShortcut(event, editor, "code")).toBeNull();
        expect(prevented()).toBe(false);
      }

      // Focus on interactive controls INSIDE [data-code-editor] (breadcrumb buttons, banner buttons, code tabs)
      // MUST route Mod+F / Mod+Z / Mod+Shift+Z to code workspace actions instead of leaking to browser native!
      for (const controlTarget of [
        makeTarget(true, "button"),
        makeTarget(true, "role=button"),
        makeTarget(true, "role=tab"),
      ]) {
        for (const [sc, expectedId] of [
          ["Mod+F", "find"],
          ["Mod+Z", "undo"],
          ["Mod+Shift+Z", "redo"],
          ["Mod+S", "save"],
          ["Mod+Alt+S", "saveAll"],
        ] as const) {
          const { event, prevented } = makeKeyEvent(sc, controlTarget);
          expect(runShortcut(event, editor, "code")?.id).toBe(expectedId);
          expect(prevented()).toBe(true);
        }
        for (const blockedVisual of ["Mod+A", "Delete", "F2", "F", "W"]) {
          const { event, prevented } = makeKeyEvent(blockedVisual, controlTarget);
          expect(runShortcut(event, editor, "code")).toBeNull();
          expect(prevented()).toBe(false);
        }
      }

      // Focus inside the Monaco editor canvas itself (not a button/tab) still leaves Mod+F / Mod+Z native to Monaco.
      const monacoTextArea = makeTarget(true, "textarea");
      for (const sc of ["Mod+F", "Mod+Z", "Mod+Shift+Z"]) {
        const { event, prevented } = makeKeyEvent(sc, monacoTextArea);
        expect(runShortcut(event, editor, "code")).toBeNull();
        expect(prevented()).toBe(false);
      }

      // Switching back to visual mode immediately restores visual shortcuts.
      for (const [sc, expectedId] of [
        ["Mod+A", "selectAll"],
        ["Delete", "delete"],
        ["F", "viewport.frame"],
        ["W", "tool.move"],
      ] as const) {
        const { event } = makeKeyEvent(sc, tabBarOrPanel);
        expect(runShortcut(event, editor, "visual")?.id).toBe(expectedId);
      }
    });
  });
});

describe("navigation shortcuts & cross-platform matching", () => {
  test("decouples explicit Ctrl from Mod and matches '-' via Minus code for Ctrl+Shift+- on macOS", () => {
    withPlatform("MacIntel", () => {
      const dummyTarget = makeTarget(false);

      // Ctrl+- matches Control+- but NOT Mod+- (Cmd+-) and NOT Ctrl+Shift+-.
      const ctrlMinus = makeKeyEvent("Ctrl+-", dummyTarget, { key: "-", code: "Minus" });
      expect(matches(ctrlMinus.event, "Ctrl+-")).toBe(true);
      expect(matches(ctrlMinus.event, "Mod+-")).toBe(false);
      expect(matches(ctrlMinus.event, "Ctrl+Shift+-")).toBe(false);

      const cmdMinus = makeKeyEvent("Mod+-", dummyTarget, { key: "-", code: "Minus" });
      expect(matches(cmdMinus.event, "Ctrl+-")).toBe(false);
      expect(matches(cmdMinus.event, "Mod+-")).toBe(true);

      // macOS Control+Shift+- produces event.key === "_" with event.code === "Minus".
      const ctrlShiftUnderscore = makeKeyEvent("Ctrl+Shift+-", dummyTarget, {
        key: "_",
        code: "Minus",
      });
      expect(matches(ctrlShiftUnderscore.event, "Ctrl+Shift+-")).toBe(true);
      expect(matches(ctrlShiftUnderscore.event, "Ctrl+-")).toBe(false);
    });

    withPlatform("Win32", () => {
      const dummyTarget = makeTarget(false);
      const altLeft = makeKeyEvent("Alt+ArrowLeft", dummyTarget);
      const altRight = makeKeyEvent("Alt+ArrowRight", dummyTarget);
      expect(matches(altLeft.event, "Alt+ArrowLeft")).toBe(true);
      expect(matches(altRight.event, "Alt+ArrowRight")).toBe(true);
      expect(matches(altLeft.event, "Mod+ArrowLeft")).toBe(false);
    });
  });

  test("formats Ctrl and arrow labels on macOS and Win/Linux", () => {
    withPlatform("MacIntel", () => {
      expect(shortcutLabel("Ctrl+-")).toBe("⌃-");
      expect(shortcutLabel("Ctrl+Shift+-")).toBe("⌃⇧-");
      expect(shortcutLabel("Alt+ArrowLeft")).toBe("⌥←");
      expect(shortcutLabel("Alt+ArrowRight")).toBe("⌥→");
      expect(shortcutLabel("Mod+Shift+Z")).toBe("⌘⇧Z");
    });

    withPlatform("Linux x86_64", () => {
      expect(shortcutLabel("Alt+ArrowLeft")).toBe("Alt+←");
      expect(shortcutLabel("Alt+ArrowRight")).toBe("Alt+→");
      expect(shortcutLabel("Mod+S")).toBe("Ctrl+S");
    });
  });

  test("routes navigate.* inside [data-code-editor], code mode, and typing targets while leaving macOS Alt+Arrow untouched", () => {
    withPlatform("MacIntel", () => {
      withDocument(false, () => {
        const editor = makeActionsEditor([
          { id: "navigate.back", shortcut: "Ctrl+-" },
          { id: "navigate.forward", shortcut: "Ctrl+Shift+-" },
        ]);

        const insideMonaco = makeTarget(true, "textarea");
        const inputTarget = makeTarget(false, "input");
        const panelTarget = makeTarget(false);

        for (const target of [insideMonaco, inputTarget, panelTarget]) {
          const back = makeKeyEvent("Ctrl+-", target, { key: "-", code: "Minus" });
          expect(runShortcut(back.event, editor, "code")?.id).toBe("navigate.back");
          expect(back.prevented()).toBe(true);

          const fwd = makeKeyEvent("Ctrl+Shift+-", target, { key: "_", code: "Minus" });
          expect(runShortcut(fwd.event, editor, "visual")?.id).toBe("navigate.forward");
          expect(fwd.prevented()).toBe(true);
        }

        // macOS Alt+ArrowLeft / Alt+ArrowRight must NEVER be hijacked (reserved for word movement).
        for (const sc of ["Alt+ArrowLeft", "Alt+ArrowRight"]) {
          const monacoMove = makeKeyEvent(sc, insideMonaco);
          expect(runShortcut(monacoMove.event, editor, "code")).toBeNull();
          expect(monacoMove.prevented()).toBe(false);

          const inputMove = makeKeyEvent(sc, inputTarget);
          expect(runShortcut(inputMove.event, editor, "visual")).toBeNull();
          expect(inputMove.prevented()).toBe(false);
        }

        // IME composition blocks navigation shortcuts cleanly without preventing default.
        const composing = makeKeyEvent("Ctrl+-", inputTarget, {
          key: "-",
          code: "Minus",
          isComposing: true,
        });
        expect(runShortcut(composing.event, editor, "code")).toBeNull();
        expect(composing.prevented()).toBe(false);
      });

      // Open modal dialog blocks navigate.* execution.
      withDocument(true, () => {
        const editor = makeActionsEditor([{ id: "navigate.back", shortcut: "Ctrl+-" }]);
        const { event } = makeKeyEvent("Ctrl+-", makeTarget(false), { key: "-", code: "Minus" });
        expect(runShortcut(event, editor, "code")).toBeNull();
      });
    });

    withPlatform("Win32", () => {
      withDocument(false, () => {
        const editor = makeActionsEditor([
          { id: "navigate.back", shortcut: "Alt+ArrowLeft" },
          { id: "navigate.forward", shortcut: "Alt+ArrowRight" },
        ]);

        for (const target of [
          makeTarget(true, "textarea"),
          makeTarget(false, "input"),
          makeTarget(false),
        ]) {
          const back = makeKeyEvent("Alt+ArrowLeft", target);
          expect(runShortcut(back.event, editor, "code")?.id).toBe("navigate.back");
          expect(back.prevented()).toBe(true);

          const fwd = makeKeyEvent("Alt+ArrowRight", target);
          expect(runShortcut(fwd.event, editor, "visual")?.id).toBe("navigate.forward");
          expect(fwd.prevented()).toBe(true);
        }
      });
    });
  });

  test("matches macOS Option-key letter shortcuts (Cmd+Option+S -> key 'ß', code 'KeyS') in visual and code modes", () => {
    withPlatform("MacIntel", () => {
      withDocument(false, () => {
        const editor = makeActionsEditor([{ id: "saveAll", shortcut: "Mod+Alt+S" }]);
        const insideMonaco = makeTarget(true, "textarea");
        const visualCanvas = makeTarget(false);

        const macOptSCode = makeKeyEvent("Mod+Alt+S", insideMonaco, { key: "ß", code: "KeyS" });
        expect(matches(macOptSCode.event, "Mod+Alt+S")).toBe(true);
        expect(runShortcut(macOptSCode.event, editor, "code")?.id).toBe("saveAll");
        expect(macOptSCode.prevented()).toBe(true);

        const macOptSVisual = makeKeyEvent("Mod+Alt+S", visualCanvas, { key: "ß", code: "KeyS" });
        expect(runShortcut(macOptSVisual.event, editor, "visual")?.id).toBe("saveAll");
        expect(macOptSVisual.prevented()).toBe(true);
      });
    });
  });

  test("matchDesktopCloseShortcut maps Mod+W and Mod+Shift+W across platforms while ignoring IME composition and extra modifiers", () => {
    const target = makeTarget(true, "textarea");

    withPlatform("MacIntel", () => {
      expect(matchDesktopCloseShortcut(makeKeyEvent("Mod+W", target).event)).toBe(
        "window.closeTabOrWindow",
      );
      expect(matchDesktopCloseShortcut(makeKeyEvent("Mod+Shift+W", target).event)).toBe(
        "window.closeWindow",
      );
      expect(
        matchDesktopCloseShortcut(makeKeyEvent("Mod+W", target, { isComposing: true }).event),
      ).toBeNull();
      expect(matchDesktopCloseShortcut(makeKeyEvent("Mod+Alt+W", target).event)).toBeNull();
    });

    withPlatform("Win32", () => {
      expect(matchDesktopCloseShortcut(makeKeyEvent("Mod+W", target).event)).toBe(
        "window.closeTabOrWindow",
      );
      expect(matchDesktopCloseShortcut(makeKeyEvent("Mod+Shift+W", target).event)).toBe(
        "window.closeWindow",
      );
      expect(matchDesktopCloseShortcut(makeKeyEvent("Alt+W", target).event)).toBeNull();
    });
  });

  test("gives Monaco exclusive ownership of Mod+/ inside [data-code-editor] while capture passthrough claims Play shortcuts", () => {
    withDocument(false, () => {
      const editor = makeActionsEditor([
        { id: "help.shortcuts", shortcut: "Mod+/" },
        { id: "help.shortcuts.question", shortcut: "?" },
        { id: "play.toggle", shortcut: "Mod+Enter" },
        { id: "play.fromStart", shortcut: "Mod+Shift+Enter" },
      ]);

      const panel = makeTarget(false);
      const input = makeTarget(false, "input");
      const monaco = makeTarget(true, "textarea");

      // Shift+? on a real keyboard triggers ? outside typing targets.
      const shiftedQuestion = makeKeyEvent("?", panel, { key: "?" });
      Object.assign(shiftedQuestion.event, { shiftKey: true });
      expect(runShortcut(shiftedQuestion.event, editor, "visual")?.id).toBe(
        "help.shortcuts.question",
      );
      expect(shiftedQuestion.prevented()).toBe(true);

      // ? does NOT fire inside input or Monaco editor; Mod+/ fires outside [data-code-editor]
      // (including inputs) and leaves Monaco (even read-only/diff) with exclusive Mod+/ ownership.
      expect(runShortcut(makeKeyEvent("?", input).event, editor, "visual")).toBeNull();
      expect(runShortcut(makeKeyEvent("?", monaco).event, editor, "code")).toBeNull();
      expect(runShortcut(makeKeyEvent("Mod+/", input).event, editor, "visual")?.id).toBe(
        "help.shortcuts",
      );
      expect(runShortcut(makeKeyEvent("Mod+/", panel).event, editor, "code")?.id).toBe(
        "help.shortcuts",
      );
      const monacoSlash = makeKeyEvent("Mod+/", monaco);
      expect(runShortcut(monacoSlash.event, editor, "code")).toBeNull();
      expect(monacoSlash.prevented()).toBe(false);

      // Capture-phase passthrough claims Mod+Enter / Mod+Shift+Enter inside [data-code-editor] and stops propagation.
      let stopped = false;
      const playToggleEv = makeKeyEvent("Mod+Enter", monaco);
      Object.assign(playToggleEv.event, {
        stopPropagation: () => {
          stopped = true;
        },
      });
      expect(runCodeEditorPassthroughShortcut(playToggleEv.event, editor, "code")?.id).toBe(
        "play.toggle",
      );
      expect(playToggleEv.prevented()).toBe(true);
      expect(stopped).toBe(true);
    });
  });

  test("buildShortcutGuideGroups derives searchable categorized shortcuts from live actions and folds hidden aliases", () => {
    const actions: Action[] = [
      { id: "save", title: "Save", shortcut: "Mod+S", run: () => {} },
      { id: "palette", title: "Command Palette", shortcut: "Mod+K", hidden: true, run: () => {} },
      { id: "help.shortcuts", title: "Keyboard Shortcuts", shortcut: "Mod+/", run: () => {} },
      {
        id: "help.shortcuts.question",
        title: "Keyboard Shortcuts",
        shortcut: "?",
        hidden: true,
        run: () => {},
      },
      { id: "code.quickOpen", title: "Quick Open", shortcut: "Mod+P", run: () => {} },
      {
        id: "layout.toggle.bottom",
        title: "Toggle Bottom Panel",
        shortcut: "Mod+J",
        run: () => {},
      },
      { id: "play.toggle", title: "Play", shortcut: "Mod+Enter", run: () => {} },
      { id: "delete", title: "Delete", shortcut: "Delete", run: () => {} },
      {
        id: "delete.backspace",
        title: "Delete",
        shortcut: "Backspace",
        hidden: true,
        run: () => {},
      },
      { id: "tiles.erase", title: "Erase", shortcut: "E", tool: "tiles", run: () => {} },
      { id: "noShortcut", title: "No Shortcut", run: () => {} },
    ];

    const groups = buildShortcutGuideGroups(actions);
    expect(groups.map((g) => g.category)).toEqual([
      "General",
      "Code & Navigation",
      "Layout & Panels",
      "Play & Debug",
      "Viewport & Editing",
      "Tools",
    ]);

    const general = groups[0]!;
    expect(general.items.find((i) => i.id === "palette")?.shortcuts).toEqual(["Mod+K"]);
    expect(general.items.find((i) => i.id === "help.shortcuts")?.shortcuts).toEqual(["Mod+/", "?"]);
    expect(
      groups.find((g) => g.category === "Viewport & Editing")?.items.find((i) => i.id === "delete")
        ?.shortcuts,
    ).toEqual(["Delete", "Backspace"]);

    const filtered = buildShortcutGuideGroups(actions, "erase");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.category).toBe("Tools");
    expect(filtered[0]!.items[0]!.tool).toBe("tiles");
  });

  test("routes Shift+F10 to code mode and ranges, respecting captured game input and Monaco", () => {
    withDocument(false, () => {
      let playBlocked: string | null = null;
      const editor = makeActionsEditor(
        [{ id: "play.stepBackward", shortcut: "Shift+F10" }],
        () => playBlocked,
      );

      const gameCanvas = {
        tagName: "CANVAS",
        closest(selector: string) {
          if (selector === "[data-game]") return {};
          return null;
        },
      } as unknown as EventTarget;

      const rangeSlider = {
        tagName: "INPUT",
        type: "range",
        getAttribute(name: string) {
          return name === "type" ? "range" : null;
        },
        closest(selector: string) {
          if (selector.split(/\s*,\s*/).includes("input")) return this;
          return null;
        },
      } as unknown as EventTarget;

      const textInput = {
        tagName: "INPUT",
        type: "text",
        getAttribute(name: string) {
          return name === "type" ? "text" : null;
        },
        closest(selector: string) {
          if (selector.split(/\s*,\s*/).includes("input")) return this;
          return null;
        },
      } as unknown as EventTarget;

      const textarea = makeTarget(false, "textarea");
      const contentEditable = makeTarget(false, "contenteditable");
      const panel = makeTarget(false);
      const monaco = makeTarget(true, "textarea");

      // Shift+F10 fires Step Backward on panels and ranges, with game capture taking precedence.
      expect(runShortcut(makeKeyEvent("Shift+F10", panel).event, editor, "code")?.id).toBe(
        "play.stepBackward",
      );
      expect(runShortcut(makeKeyEvent("Shift+F10", gameCanvas).event, editor)).toBeNull();
      expect(runShortcut(makeKeyEvent("Shift+F10", rangeSlider).event, editor, "visual")?.id).toBe(
        "play.stepBackward",
      );

      // Text typing targets remain protected from Shift+F10.
      expect(runShortcut(makeKeyEvent("Shift+F10", textInput).event, editor, "visual")).toBeNull();
      expect(runShortcut(makeKeyEvent("Shift+F10", textarea).event, editor, "visual")).toBeNull();
      expect(
        runShortcut(makeKeyEvent("Shift+F10", contentEditable).event, editor, "visual"),
      ).toBeNull();

      // Inside [data-code-editor]: passthrough intercepts Shift+F10 only while runnable.
      let stoppedEnabled = false;
      const enabledEv = makeKeyEvent("Shift+F10", monaco);
      Object.assign(enabledEv.event, {
        stopPropagation: () => {
          stoppedEnabled = true;
        },
      });
      expect(runCodeEditorPassthroughShortcut(enabledEv.event, editor, "code")?.id).toBe(
        "play.stepBackward",
      );
      expect(enabledEv.prevented()).toBe(true);
      expect(stoppedEnabled).toBe(true);

      // When blocked (e.g. not paused), passthrough leaves Shift+F10 unprevented for Monaco's context menu.
      playBlocked = "Only available while paused";
      let stoppedBlocked = false;
      const blockedEv = makeKeyEvent("Shift+F10", monaco);
      Object.assign(blockedEv.event, {
        stopPropagation: () => {
          stoppedBlocked = true;
        },
      });
      expect(runCodeEditorPassthroughShortcut(blockedEv.event, editor, "code")).toBeNull();
      expect(blockedEv.prevented()).toBe(false);
      expect(stoppedBlocked).toBe(false);
    });
  });

  test("protects native Mod+Z / Mod+Shift+Z inside Visual-mode text fields while allowing range sliders and non-text targets", () => {
    withPlatform("MacIntel", () =>
      withDocument(false, () => {
        const editor = makeActionsEditor([
          { id: "undo", shortcut: "Mod+Z" },
          { id: "redo", shortcut: "Mod+Shift+Z" },
        ]);
        const textInput = {
          tagName: "INPUT",
          type: "text",
          getAttribute: (name: string) => (name === "type" ? "text" : null),
          closest: (selector: string) => (selector.split(/\s*,\s*/).includes("input") ? {} : null),
        } as unknown as EventTarget;
        const rangeSlider = {
          tagName: "INPUT",
          type: "range",
          getAttribute: (name: string) => (name === "type" ? "range" : null),
          closest(selector: string) {
            return selector.split(/\s*,\s*/).includes("input") ? this : null;
          },
        } as unknown as EventTarget;
        const textarea = makeTarget(false, "textarea");
        const contentEditable = makeTarget(false, "contenteditable");
        const canvas = makeTarget(false);

        for (const fieldTarget of [textInput, textarea, contentEditable]) {
          for (const sc of ["Mod+Z", "Mod+Shift+Z"]) {
            const { event, prevented } = makeKeyEvent(sc, fieldTarget);
            expect(runShortcut(event, editor, "visual")).toBeNull();
            expect(prevented()).toBe(false);
          }
        }

        for (const nonTextTarget of [rangeSlider, canvas]) {
          const undoEv = makeKeyEvent("Mod+Z", nonTextTarget);
          expect(runShortcut(undoEv.event, editor, "visual")?.id).toBe("undo");
          expect(undoEv.prevented()).toBe(true);

          const redoEv = makeKeyEvent("Mod+Shift+Z", nonTextTarget);
          expect(runShortcut(redoEv.event, editor, "visual")?.id).toBe("redo");
          expect(redoEv.prevented()).toBe(true);
        }
      }),
    );
  });
});

test("physical punctuation works across layouts and playback yields to text, menus and IME", () => {
  withDocument(false, () => {
    const editor = makeActionsEditor([
      { id: "play.pause", shortcut: "F9" },
      { id: "play.step10", shortcut: "Shift+Period" },
    ]);
    const panel = makeTarget(false);
    const period = makeKeyEvent("Shift+Period", panel, { key: ":", code: "Period" });
    expect(runShortcut(period.event, editor)?.id).toBe("play.step10");
    expect(shortcutLabel("Shift+Period")).toEndWith(".");
    for (const target of [
      makeTarget(false, "input"),
      makeTarget(false, "textarea"),
      makeTarget(false, "contenteditable"),
      {
        closest: (selector: string) => (selector.includes("[role=menu]") ? {} : null),
      } as unknown as EventTarget,
    ]) {
      expect(runShortcut(makeKeyEvent("F9", target).event, editor)).toBeNull();
    }
    expect(runShortcut(makeKeyEvent("F9", panel, { isComposing: true }).event, editor)).toBeNull();
    expect(runShortcut(makeKeyEvent("F9", panel).event, editor)?.id).toBe("play.pause");
  });
});

test("Space belongs to a focused timeline and respects native activation and modal ownership", () => {
  const editor = makeActionsEditor([{ id: "play.pause.space", shortcut: "Space" }]);
  const slider = {
    tagName: "INPUT",
    type: "range",
    closest: (selector: string) =>
      selector.includes("[data-play-scrubber]") || selector.includes("input") ? {} : null,
  } as unknown as EventTarget;
  const space = (target: EventTarget) => makeKeyEvent("Space", target, { key: " " }).event;
  withDocument(false, () => {
    expect(runShortcut(space(slider), editor)?.id).toBe("play.pause.space");
    expect(runShortcut(space(makeTarget(false, "button")), editor)).toBeNull();
    expect(runShortcut(space(makeTarget(false)), editor)).toBeNull();
  });
  withDocument(true, () => expect(runShortcut(space(slider), editor)).toBeNull());
});

test("an open menu owns playback keys before moving focus into the menu", () => {
  const editor = makeActionsEditor([{ id: "play.pause", shortcut: "F9" }]);
  withPatchedGlobals(
    {
      document: {
        querySelector: (s: string) => (s.includes("[role=menu][data-open]") ? {} : null),
      },
    },
    () => {
      expect(runShortcut(makeKeyEvent("F9", makeTarget(false, "button")).event, editor)).toBeNull();
    },
  );
});
