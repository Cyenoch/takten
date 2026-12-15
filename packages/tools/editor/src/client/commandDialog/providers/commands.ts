import type { Action } from "../../editor";
import {
  COMMAND_DIALOG_MESSAGES,
  revealActiveFileInOsLabel,
  revealProjectInOsLabel,
} from "../messages";
import type { CommandDialogDataSource, CommandDialogHostActions, CommandItem } from "../types";

const DELETING_PATTERN = /del|remove|cut|close|clear|discard|trash|unpack/i;

const EXCLUDED_ACTION_IDS: ReadonlySet<string> = new Set([
  "palette",
  "code.quickOpen",
  "view.toggleCode",
]);

function resolveActionTitle(action: Action, source: CommandDialogDataSource): string {
  const { viewportSettings } = source;
  const m = COMMAND_DIALOG_MESSAGES.commands;
  if (action.id === "viewport.grid") {
    return viewportSettings.grid ? m.gridHide : m.gridShow;
  }
  if (action.id === "viewport.snap") {
    return viewportSettings.snap ? m.snapOff : m.snapOn;
  }
  if (action.id === "viewport.lighting") {
    return viewportSettings.lighting ? m.lightingHide : m.lightingShow;
  }
  return typeof action.title === "function" ? action.title() : action.title;
}

function sectionForAction(action: Action): string {
  const s = COMMAND_DIALOG_MESSAGES.sections;
  if (action.menu === "entity") return s.selectedEntity;
  if (action.id.startsWith("tool.") || action.id.startsWith("viewport.")) {
    return s.viewportAndTools;
  }
  if (action.id.startsWith("layout.")) return s.viewsAndLayouts;
  if (
    action.id === "save" ||
    action.id === "saveAll" ||
    action.id === "project.reload" ||
    action.id === "undo" ||
    action.id === "redo" ||
    action.id === "discardUndo" ||
    action.id.startsWith("play.")
  ) {
    return s.documentsAndPlay;
  }
  return s.commonCommands;
}

/** Builds CommandItems for all editor actions, contextual entity commands, mode/layout, play, viewport, theme, and desktop actions. */
export function buildCommandsItems(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): readonly CommandItem[] {
  const m = COMMAND_DIALOG_MESSAGES;
  const items: CommandItem[] = [];
  const seenIds = new Set<string>();
  const hasSelection = source.selection.length > 0 && source.openDocument.kind === "ok";
  const isEditableDoc = source.openDocument.kind === "ok" && !source.openDocument.live;
  const activeAnyFile =
    source.editorMode === "code"
      ? source.activeCodeFile
      : source.openDocument.kind === "ok"
        ? source.openDocument.file
        : null;

  const hasCodeWorkspace = source.hasCodeWorkspace !== false;
  const hasShell = source.hasShell !== false;
  const currentDocFile = source.openDocument.kind === "ok" ? source.openDocument.file : undefined;

  // 1. Contextual inline sub-page commands for selected entities.
  if (hasSelection && currentDocFile !== undefined) {
    const selectedIds = source.selection;
    const blockedAdd = !isEditableDoc ? m.blocked.liveRunning : null;
    items.push({
      id: "entity.addComponent",
      domain: "command",
      title: m.commands.entityAddComponent,
      section: m.sections.selectedEntity,
      icon: "plus",
      contextual: true,
      ...(blockedAdd !== null
        ? { disabled: true, disabledReason: blockedAdd }
        : {
            subPage: {
              kind: "add-component",
              file: currentDocFile,
              entityIds: selectedIds,
              sourceTab: "all",
            },
          }),
      primaryAction: { label: m.actions.addComponent },
    });
    seenIds.add("entity.addComponent");

    items.push({
      id: "entity.componentCode",
      domain: "command",
      title: m.commands.entityComponentCode,
      section: m.sections.selectedEntity,
      icon: "code",
      contextual: true,
      subPage: { kind: "entity-code", file: currentDocFile, entityId: selectedIds[0]! },
      primaryAction: { label: m.actions.goToDefinition },
    });
    seenIds.add("entity.componentCode");
  }

  const hasSearchPanel = source.panels.some(
    (p) => p.id === "search" && (p.area === "left" || p.area === "right" || p.area === "bottom"),
  );

  // 2. Registered editor actions (filtered for active tool and non-hidden).
  for (const action of source.actions) {
    if (action.hidden) continue;
    if (EXCLUDED_ACTION_IDS.has(action.id)) continue;
    if (action.id === "code.search" && hasSearchPanel) continue;
    if (action.id.startsWith("panel.")) continue;
    if (action.tool !== undefined && action.tool !== source.activeToolId) continue;

    seenIds.add(action.id);
    const blocked = source.getActionBlocked(action);
    const icon = typeof action.icon === "function" ? action.icon() : action.icon;
    const isEntityAction = action.menu === "entity";
    const contextual = isEntityAction && hasSelection;

    items.push({
      id: action.id,
      domain: "command",
      title: resolveActionTitle(action, source),
      section: sectionForAction(action),
      ...(action.keywords !== undefined ? { keywords: action.keywords } : {}),
      ...(icon !== undefined ? { icon } : {}),
      ...(action.shortcut !== undefined ? { shortcut: action.shortcut } : {}),
      ...(action.deletes ? { needs: DELETING_PATTERN } : {}),
      ...(action.onlyFound ? { onlyFound: true } : {}),
      ...(contextual ? { contextual: true } : {}),
      ...(blocked !== null ? { disabled: true, disabledReason: blocked } : {}),
      primaryAction: {
        label: m.actions.execute,
        ...(action.id === "code.search" ||
        action.id.startsWith("panel.") ||
        action.id === "layout.next" ||
        action.id === "layout.previous"
          ? { transfersFocus: true }
          : {}),
        run: () => actions.performAction(action),
      },
    });
  }

  // 3. View mode switch (visual <-> code).
  if (source.editorMode === "code") {
    items.push({
      id: "view.toVisual",
      domain: "command",
      title: m.commands.viewToVisual,
      section: m.sections.viewsAndLayouts,
      icon: "scene",
      shortcut: "Mod+Shift+E",
      ...(!hasCodeWorkspace ? { disabled: true, disabledReason: m.blocked.unavailable } : {}),
      primaryAction: {
        label: m.actions.openVisual,
        transfersFocus: true,
        run: () => actions.switchEditorMode("visual"),
      },
    });
  } else {
    items.push({
      id: "view.toCode",
      domain: "command",
      title: m.commands.viewToCode,
      section: m.sections.viewsAndLayouts,
      icon: "code",
      shortcut: "Mod+Shift+E",
      ...(!hasCodeWorkspace ? { disabled: true, disabledReason: m.blocked.unavailable } : {}),
      primaryAction: {
        label: m.actions.openCode,
        transfersFocus: true,
        run: () => actions.switchEditorMode("code"),
      },
    });
  }

  // 4. First-class built-in commands (deduped by ID).
  const hasAnyUnsaved =
    source.unsavedFiles.size > 0 || source.codeTabs.some((t) => t.dirty && !t.readOnly);
  if (!seenIds.has("saveAll")) {
    items.push({
      id: "saveAll",
      domain: "command",
      title: m.commands.saveAll,
      section: m.sections.documentsAndPlay,
      icon: "save",
      shortcut: "Mod+Alt+S",
      ...(!hasAnyUnsaved ? { disabled: true, disabledReason: m.blocked.noUnsaved } : {}),
      primaryAction: {
        label: m.actions.execute,
        run: () => actions.saveAll(),
      },
    });
  }

  if (!seenIds.has("create.new")) {
    items.push({
      id: "create.new",
      domain: "command",
      title: m.commands.createNew,
      section: m.sections.documentsAndPlay,
      icon: "plus",
      subPage: { kind: "create-new" },
      primaryAction: { label: m.actions.openSubPage },
    });
  }

  if (!seenIds.has("project.reload")) {
    items.push({
      id: "project.reload",
      domain: "command",
      title: m.commands.projectReload,
      section: m.sections.documentsAndPlay,
      icon: "reset",
      ...(source.hasActiveLocalDraft
        ? { disabled: true, disabledReason: m.blocked.hasLocalDraft }
        : {}),
      primaryAction: {
        label: m.actions.execute,
        run: () => actions.reloadProject(),
      },
    });
  }

  if (!seenIds.has("play.restart")) {
    items.push({
      id: "play.restart",
      domain: "command",
      title: m.commands.playRestart,
      section: m.sections.documentsAndPlay,
      icon: "playFromStart",
      ...(!source.hasActiveRun ? { disabled: true, disabledReason: m.blocked.noActiveRun } : {}),
      primaryAction: {
        label: m.actions.execute,
        run: () => actions.restartPlay(),
      },
    });
  }

  if (!seenIds.has("play.toggleRunEnv")) {
    const title =
      source.runEnvMode === "sandbox"
        ? m.commands.playSwitchToLive
        : source.runEnvMode === "live-dev"
          ? m.commands.playSwitchToSandbox
          : m.commands.playToggleRunEnv;
    items.push({
      id: "play.toggleRunEnv",
      domain: "command",
      title,
      section: m.sections.documentsAndPlay,
      icon: "settings",
      ...(!source.hasActiveRun ? { disabled: true, disabledReason: m.blocked.noActiveRun } : {}),
      primaryAction: {
        label: m.actions.execute,
        run: () => actions.toggleRunEnv(),
      },
    });
  }

  if (!seenIds.has("viewport.resetZoom")) {
    items.push({
      id: "viewport.resetZoom",
      domain: "command",
      title: m.commands.viewportResetZoom,
      section: m.sections.viewportAndTools,
      icon: "frame",
      shortcut: "Mod+0",
      ...(source.editorMode === "code"
        ? { disabled: true, disabledReason: m.actions.openVisual }
        : {}),
      primaryAction: {
        label: m.actions.execute,
        run: () => actions.resetZoom(),
      },
    });
  }

  if (!seenIds.has("layout.switch")) {
    const currentTitle = source.layouts.titles[source.layouts.current] ?? source.layouts.current;
    items.push({
      id: "layout.switch",
      domain: "command",
      title: m.commands.layoutSwitch,
      subtitle: currentTitle,
      section: m.sections.viewsAndLayouts,
      icon: "layout",
      subPage: { kind: "switch-layout" },
      primaryAction: { label: m.actions.switchLayout },
    });
  }

  if (!seenIds.has("layout.restoreDefault")) {
    items.push({
      id: "layout.restoreDefault",
      domain: "command",
      title: m.commands.layoutRestoreDefault,
      section: m.sections.viewsAndLayouts,
      icon: "reset",
      primaryAction: {
        label: m.actions.execute,
        run: () => actions.restoreDefaultLayout(),
      },
    });
  }

  if (!seenIds.has("appearance.toggleTheme")) {
    items.push({
      id: "appearance.toggleTheme",
      domain: "command",
      title: m.commands.appearanceToggleTheme,
      subtitle:
        source.scheme === "dark"
          ? m.commands.schemeDark
          : source.scheme === "light"
            ? m.commands.schemeLight
            : m.commands.schemeSystem,
      section: m.sections.appearanceAndDesktop,
      icon: "theme",
      ...(!hasShell ? { disabled: true, disabledReason: m.blocked.unavailable } : {}),
      primaryAction: {
        label: m.actions.applyAppearance,
        run: () => actions.setAppearance({ scheme: source.scheme === "dark" ? "light" : "dark" }),
      },
    });
  }

  if (!seenIds.has("appearance.menu")) {
    items.push({
      id: "appearance.menu",
      domain: "command",
      title: m.commands.appearanceMenu,
      section: m.sections.appearanceAndDesktop,
      icon: "theme",
      ...(!hasShell
        ? { disabled: true, disabledReason: m.blocked.unavailable }
        : { subPage: { kind: "theme-appearance" } }),
      primaryAction: { label: m.actions.openSubPage },
    });
  }

  // 5. Desktop-only actions (hidden in Web mode).
  if (source.isDesktop) {
    items.push({
      id: "desktop.revealProject",
      domain: "command",
      title: revealProjectInOsLabel(source.platform),
      section: m.sections.appearanceAndDesktop,
      icon: "open",
      primaryAction: {
        label: m.actions.execute,
        // `ProjectPath` rejects "." and "", whereas "takten.json" reliably reveals the project folder.
        run: () => actions.revealPath("takten.json"),
      },
    });

    items.push({
      id: "desktop.revealActiveFile",
      domain: "command",
      title: revealActiveFileInOsLabel(source.platform),
      ...(activeAnyFile !== null ? { subtitle: activeAnyFile } : {}),
      section: m.sections.appearanceAndDesktop,
      icon: "open",
      ...(activeAnyFile === null ? { disabled: true, disabledReason: m.blocked.noActiveFile } : {}),
      primaryAction: {
        label: m.actions.execute,
        run: () => {
          if (activeAnyFile !== null) return actions.revealPath(activeAnyFile);
        },
      },
    });

    items.push({
      id: "desktop.openLauncher",
      domain: "command",
      title: m.commands.desktopOpenLauncher,
      section: m.sections.appearanceAndDesktop,
      icon: "window",
      primaryAction: {
        label: m.actions.execute,
        run: () => actions.openLauncher(),
      },
    });

    items.push({
      id: "desktop.openProject",
      domain: "command",
      title: m.commands.desktopOpenProject,
      section: m.sections.appearanceAndDesktop,
      icon: "group",
      primaryAction: {
        label: m.actions.execute,
        run: () => actions.openProject(),
      },
    });

    const hasCloseableTab =
      hasCodeWorkspace &&
      source.editorMode === "code" &&
      (source.activeDiff !== null || source.activeCodeFile !== null || source.codeTabs.length > 0);
    items.push({
      id: "window.closeTab",
      domain: "command",
      title: m.commands.windowCloseTab,
      section: m.sections.appearanceAndDesktop,
      icon: "close",
      shortcut: "Mod+W",
      needs: DELETING_PATTERN,
      ...(!hasCloseableTab ? { disabled: true, disabledReason: m.blocked.noCloseableTab } : {}),
      primaryAction: {
        label: m.actions.closeTab,
        run: () => actions.closeActiveTab(),
      },
    });

    items.push({
      id: "window.closeWindow",
      domain: "command",
      title: m.commands.windowCloseWindow,
      section: m.sections.appearanceAndDesktop,
      icon: "close",
      shortcut: "Mod+Shift+W",
      needs: DELETING_PATTERN,
      primaryAction: {
        label: m.actions.execute,
        run: () => actions.closeWindow(),
      },
    });
  }

  return items;
}
