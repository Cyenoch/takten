import type { DuplicateRegistrationError } from "@takten/tools-host/plugins";
import { Effect, type Scope } from "effect";

import type { MenuEntry } from "../../ui";
import type { Action, EditorRegistrationError, EditorService } from "../editor";
import { t } from "../messages";
import { SIDES, sideOf, type Side } from "./model";
import { PRESET_NAMES } from "./presets";
import { isTool, ownName, type Workspace } from "./workspace";

export const REGION_SHORTCUT: Readonly<Record<Side, string>> = {
  left: "Mod+B",
  right: "Mod+Shift+B",
  bottom: "Mod+J",
};

const DOCK_ICON = { left: "dockLeft", right: "dockRight", bottom: "dockBottom" } as const;

/** Everything that dragging a panel can do, and the rest, for its menu. */
export function panelActions(workspace: Workspace, id: string): readonly MenuEntry[] {
  const { layout, regions, away } = workspace.state;
  const side = sideOf(layout, id);
  const isAway = away.has(id);
  const index = side ? layout.regions[side].groups.findIndex((g) => g.panels.includes(id)) : -1;
  const group = side && layout.regions[side].groups[index];
  const entries: (MenuEntry | false | undefined)[] = [
    ...SIDES.filter((other) => other !== side || isAway).map((other) => ({
      id: `to.${other}`,
      title: t.layout.moveTo[other],
      icon: DOCK_ICON[other],
      run: () => workspace.moveTo(id, { side: other, as: "new" }),
    })),
    side &&
      !isAway &&
      group &&
      group.panels.length > 1 && {
        id: "split",
        title: t.layout.split,
        icon: "split",
        run: () => workspace.moveTo(id, { side, group: index, as: "after" }),
      },
    side &&
      !isAway &&
      group &&
      layout.regions[side].groups.length > 1 && {
        id: "merge",
        title: t.layout.merge,
        icon: "merge",
        run: () => workspace.moveTo(id, { side, group: index === 0 ? 1 : index - 1, as: "tab" }),
      },
    isAway
      ? { id: "back", title: t.layout.back, icon: "window", run: () => workspace.comeBack(id) }
      : { id: "window", title: t.layout.window, icon: "window", run: () => workspace.popOut(id) },
    !isAway &&
      isTool(workspace.panel(id)) && {
        id: "pin",
        title: layout.pinned.includes(id) ? t.layout.unpin : t.layout.pin,
        icon: "pin",
        run: () => workspace.pin(id, !layout.pinned.includes(id)),
      },
    side &&
      !isAway &&
      regions[side].groups.length > 0 && {
        id: "fold",
        title: t.layout.fold,
        icon: "minus",
        run: () => workspace.toggle(side),
      },
    !isAway && {
      id: "close",
      title: t.layout.closePanel,
      icon: "close",
      run: () => workspace.close(id),
    },
  ];
  return entries.filter((entry) => !!entry);
}

/** For the palette: what the menus of all panels have. */
export function panelCommands(workspace: Workspace): readonly Action[] {
  return workspace.panels.flatMap(({ id, title, icon }): Action[] => [
    {
      id: `panel.${id}`,
      title,
      icon,
      onlyFound: true,
      run() {
        workspace.show(id);
        focusPanel(workspace, id, id === "search" ? { selector: "#code-search-input" } : undefined);
      },
    },
    ...panelActions(workspace, id).map((entry): Action => ({
      id: `panel.${id}.${entry.id}`,
      title: `${title}: ${entry.title}`,
      icon: entry.icon ?? icon,
      onlyFound: true,
      run: entry.run,
    })),
  ]);
}

const DEFAULT_PANEL_FOCUS_SELECTOR = "input:not([type=checkbox]), [role=tree], button";
let pendingDocumentFocus: {
  readonly apply: () => void;
  readonly cancelFrame: () => void;
} | null = null;

function escapeCssIdentifier(id: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(id);
  }
  return id.replace(/["\\]/g, "\\$&");
}

function scheduleNextFrame(page: Document, fn: () => void): () => void {
  const raf = page.defaultView?.requestAnimationFrame ?? globalThis.requestAnimationFrame;
  if (typeof raf === "function") {
    const id = raf(fn);
    return () => (page.defaultView?.cancelAnimationFrame ?? globalThis.cancelAnimationFrame)?.(id);
  }
  const timer = setTimeout(fn, 0);
  return () => clearTimeout(timer);
}

/** Claims and cancels any pending next-frame focus timer so a closing dialog can run it after unmount. */
export function takeScheduledDocumentFocus(): (() => void) | null {
  const pending = pendingDocumentFocus;
  if (!pending) return null;
  pendingDocumentFocus = null;
  pending.cancelFrame();
  return pending.apply;
}

/** Schedules a single cancelable next-frame focus transfer, superseding any prior pending request. */
export function scheduleDocumentFocus(
  targetDocument: Document | undefined,
  applyFocus: () => boolean,
): () => void {
  pendingDocumentFocus?.cancelFrame();
  pendingDocumentFocus = null;
  if (!targetDocument) return () => {};

  let cancelled = false;
  let cancelFrame = () => {};
  const entry: { readonly apply: () => void; readonly cancelFrame: () => void } = {
    apply: () => {
      if (!cancelled) applyFocus();
    },
    cancelFrame: () => cancelFrame(),
  };
  cancelFrame = scheduleNextFrame(targetDocument, () => {
    if (pendingDocumentFocus === entry) pendingDocumentFocus = null;
    entry.apply();
  });
  pendingDocumentFocus = entry;
  return () => {
    cancelled = true;
    cancelFrame();
    if (pendingDocumentFocus === entry) pendingDocumentFocus = null;
  };
}

/** Puts the focus where one types or chooses first in a panel that was just shown. */
export function focusPanel(
  workspace: Workspace,
  id: string,
  options?: { readonly selector?: string },
): () => void {
  const page =
    workspace.state.away.get(id)?.document ??
    (typeof document !== "undefined" ? document : undefined);
  return scheduleDocumentFocus(page, () => {
    if (!page) return false;
    const panel = page.querySelector<HTMLElement>(`[data-panel="${escapeCssIdentifier(id)}"]`);
    const candidates: HTMLElement[] = [];
    if (options?.selector) {
      candidates.push(...(panel ?? page).querySelectorAll<HTMLElement>(options.selector));
    }
    if (panel) {
      candidates.push(...panel.querySelectorAll<HTMLElement>(DEFAULT_PANEL_FOCUS_SELECTOR), panel);
    }
    for (const candidate of candidates) {
      if (!candidate.isConnected) continue;
      candidate.focus({ preventScroll: true });
      if (page.activeElement === candidate || candidate.contains?.(page.activeElement)) {
        return true;
      }
    }
    return false;
  });
}

export const layoutTitle = (key: string): string =>
  ownName(key) ?? t.layout.preset[key as keyof typeof t.layout.preset];

/** Presets, then the layouts that people saved. */
export function layoutKeys(workspace: Workspace): readonly string[] {
  const own = Object.keys(workspace.state.layouts).filter((key) => ownName(key) !== undefined);
  return [...PRESET_NAMES, ...own.sort()];
}

export function layoutCommands(workspace: Workspace): readonly Action[] {
  return layoutKeys(workspace).map((key) => ({
    id: `layout.${key}`,
    title: t.layout.use(layoutTitle(key)),
    icon: "layout",
    onlyFound: true,
    run: () => workspace.use(key),
  }));
}

/** Goes to the next part of the window that can be worked in. */
function focusNext(step: 1 | -1): void {
  const parts = [...document.querySelectorAll<HTMLElement>("[data-region], [data-float]")];
  const at = parts.findIndex((part) => part.contains(document.activeElement));
  const from = at === -1 && step === -1 ? 0 : at;
  const next = parts.at((from + step) % parts.length);
  const canvas = next?.querySelector<HTMLElement>("[role=application]");
  (canvas?.checkVisibility({ visibilityProperty: true }) ? canvas : next)?.focus();
}

export function registerLayoutActions(
  editor: EditorService,
  naming: () => void,
  owner = "editor-layout",
): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
  return Effect.gen(function* () {
    const { workspace } = editor;
    for (const side of SIDES) {
      yield* editor.action(
        {
          id: `layout.toggle.${side}`,
          title: () =>
            workspace.state.regions[side].groups.length > 0
              ? t.layout.foldSide[side]
              : t.layout.openSide[side],
          icon: DOCK_ICON[side],
          onlyFound: true,
          shortcut: REGION_SHORTCUT[side],
          run: () => workspace.toggle(side),
        },
        owner,
      );
    }
    yield* editor.action(
      {
        id: "layout.next",
        icon: "layout",
        title: t.layout.next,
        onlyFound: true,
        shortcut: "F6",
        run: () => focusNext(1),
      },
      owner,
    );
    yield* editor.action(
      {
        id: "layout.previous",
        icon: "layout",
        title: t.layout.previous,
        onlyFound: true,
        shortcut: "Shift+F6",
        run: () => focusNext(-1),
      },
      owner,
    );
    yield* editor.action(
      {
        id: "layout.undo",
        title: t.layout.undo,
        icon: "undo",
        onlyFound: true,
        blocked: () => (workspace.state.earlier.length > 0 ? null : t.blocked.layout),
        run: () => workspace.undo(),
      },
      owner,
    );
    yield* editor.action(
      {
        id: "layout.restore",
        title: () =>
          t.layout.restore(workspace.changed ? layoutTitle(workspace.state.current) : undefined),
        icon: "reset",
        onlyFound: true,
        blocked: () => (workspace.changed ? null : t.blocked.preset),
        run: () => workspace.restore(),
      },
      owner,
    );
    yield* editor.action(
      {
        id: "layout.save",
        title: t.layout.saveAs,
        icon: "plus",
        onlyFound: true,
        run: naming,
      },
      owner,
    );
    yield* editor.action(
      {
        id: "layout.delete",
        title: t.layout.remove,
        icon: "close",
        onlyFound: true,
        blocked: () =>
          ownName(workspace.state.current) === undefined ? t.blocked.ownLayout : null,
        run: () => workspace.remove(),
      },
      owner,
    );
  });
}
