import { COMMAND_DIALOG_MESSAGES } from "../messages";
import type {
  CommandDialogDataSource,
  CommandDialogHostActions,
  CommandItem,
  CommandPanelSnapshot,
  SubCommandPage,
} from "../types";
import { runWithVisualMode } from "./documents";
import { markSubPageAction } from "./subPages";

export interface PanelsAndTabsOptions {
  readonly pushPage?: (page: SubCommandPage) => void;
}

const CLOSEABLE_PANEL_IDS: ReadonlySet<string> = new Set([
  "components",
  "problems",
  "console",
  "performance",
  "history",
  "tasks",
  "sandbox",
]);

function parentDirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

function baseNameOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function formatPanelStateSubtitle(panel: CommandPanelSnapshot): string {
  const m = COMMAND_DIALOG_MESSAGES.panelStates;
  const areaLabel =
    panel.side === "left"
      ? m.left
      : panel.side === "right"
        ? m.right
        : panel.side === "bottom"
          ? m.bottom
          : panel.area === "left"
            ? m.left
            : panel.area === "right"
              ? m.right
              : m.bottom;

  let statusLabel: string;
  if (panel.isAway) statusLabel = m.away;
  else if (panel.isFloating) statusLabel = m.floating;
  else if (panel.isOpen) statusLabel = m.open;
  else if (panel.isFolded) statusLabel = m.folded;
  else statusLabel = m.closed;

  const parts = [areaLabel, statusLabel];
  if (panel.isPinned) parts.push(m.pinned);
  return parts.join(" · ");
}

/** Builds CommandItems for open tabs (code, git diff, visual), dock panels, Services drawer, and document views. */
export function buildPanelsAndTabsItems(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
  options: PanelsAndTabsOptions = {},
): readonly CommandItem[] {
  const m = COMMAND_DIALOG_MESSAGES;
  const items: CommandItem[] = [];

  // 1. Open visual document tabs (adapter seam supporting future visual multi-tab).
  for (const vtab of source.visualTabs) {
    items.push({
      id: `tab:visual:${vtab.file}`,
      domain: "tab",
      title: vtab.title,
      subtitle: parentDirOf(vtab.file) || vtab.file,
      path: vtab.file,
      keywords: `${vtab.file} visual scene tab`,
      section: m.sections.openTabs,
      scopes: ["all", "commands", "scenes"],
      icon: vtab.icon,
      fileIconPath: vtab.file,
      dirty: vtab.dirty,
      ...(vtab.active && source.editorMode === "visual"
        ? { badge: m.badges.current, badgeTone: "accent" as const }
        : {}),
      primaryAction: {
        label: m.actions.openVisual,
        transfersFocus: true,
        run: (ctx) =>
          runWithVisualMode(actions, () =>
            actions.openDocument(vtab.file, ctx?.signal ? { signal: ctx.signal } : undefined),
          ),
      },
      secondaryAction: {
        label: m.actions.viewSource,
        transfersFocus: true,
        run: (ctx) =>
          actions.openCodeLocation(
            { file: vtab.file },
            ctx?.signal ? { signal: ctx.signal } : undefined,
          ),
      },
    });
  }

  // 2. Active Git diff tab.
  if (source.activeDiff !== null) {
    const diff = source.activeDiff;
    items.push({
      id: `tab:diff:${diff.file}`,
      domain: "tab",
      title: `${diff.file} (${diff.originalLabel} ↔ ${diff.modifiedLabel})`,
      subtitle: "Git Diff",
      path: diff.file,
      keywords: `${diff.file} diff git`,
      section: m.sections.openTabs,
      scopes: ["all", "commands", "code"],
      icon: "git",
      ...(source.editorMode === "code"
        ? { badge: m.badges.current, badgeTone: "accent" as const }
        : {}),
      primaryAction: {
        label: m.actions.switchToTab,
        transfersFocus: true,
        run: () => actions.switchEditorMode("code"),
      },
      secondaryAction: {
        label: m.actions.closeDiffTab,
        run: () => actions.closeDiffTab(),
      },
    });
  }

  // 3. Open code tabs.
  for (const tab of source.codeTabs) {
    const isCurrent =
      source.editorMode === "code" &&
      source.activeDiff === null &&
      source.activeCodeFile === tab.file;
    let badge: string | undefined;
    let badgeTone: CommandItem["badgeTone"];
    if (tab.conflict !== undefined) {
      badge = m.badges.conflict;
      badgeTone = "error";
    } else if (tab.readOnly) {
      badge = m.badges.readOnly;
      badgeTone = "neutral";
    } else if (isCurrent) {
      badge = m.badges.current;
      badgeTone = "accent";
    }
    let secondaryAction: CommandItem["secondaryAction"];
    if (!tab.dirty || source.editorMode === "code") {
      secondaryAction = {
        label: m.actions.closeTab,
        frecencyEligible: false,
        run: () => actions.closeCodeTab(tab.file),
      };
    }
    items.push({
      id: `tab:code:${tab.file}`,
      domain: "tab",
      title: baseNameOf(tab.file),
      subtitle: parentDirOf(tab.file) || undefined,
      path: tab.file,
      keywords: `${tab.file} tab code`,
      section: m.sections.openTabs,
      scopes: ["all", "commands", "code"],
      icon: tab.managed ? "scene" : "file",
      fileIconPath: tab.file,
      dirty: tab.dirty,
      ...(badge !== undefined ? { badge, badgeTone } : {}),
      primaryAction: {
        label: m.actions.switchToTab,
        transfersFocus: true,
        run: () => actions.openCodeTab(tab.file),
      },
      ...(secondaryAction ? { secondaryAction } : {}),
    });
  }

  // 4. Dock panels (left / right / bottom).
  const dockPanels = source.panels.filter(
    (p) => p.area === "left" || p.area === "right" || p.area === "bottom",
  );
  for (const panel of dockPanels) {
    let secondaryAction: CommandItem["secondaryAction"];
    if (panel.isTool) {
      secondaryAction = {
        label: panel.isPinned ? m.actions.unpinPanel : m.actions.pinPanel,
        frecencyEligible: false,
        run: () => actions.togglePinPanel(panel.id),
      };
    } else if (CLOSEABLE_PANEL_IDS.has(panel.id) && panel.isOpen) {
      secondaryAction = {
        label: m.actions.closePanel,
        frecencyEligible: false,
        run: () => actions.closePanel(panel.id),
      };
    } else if (options.pushPage) {
      const pushPage = options.pushPage;
      secondaryAction = markSubPageAction({
        label: m.actions.panelActions,
        run: () => pushPage({ kind: "panel-actions", panelId: panel.id }),
      });
    }

    items.push({
      id: `panel.${panel.id}`,
      ...(panel.id === "search" ? { aliasKey: "code.search" } : {}),
      domain: "panel",
      title: m.commands.openPanel(panel.title),
      subtitle: formatPanelStateSubtitle(panel),
      keywords: `${panel.id} ${panel.title} panel`,
      section: m.sections.panels,
      icon: panel.icon,
      ...(panel.badgeText !== undefined ? { badge: panel.badgeText } : {}),
      ...(panel.badgeTone !== undefined ? { badgeTone: panel.badgeTone } : {}),
      ...(panel.id === "search" ? { shortcut: "Mod+Shift+F" } : {}),
      primaryAction: {
        label: m.actions.openPanel,
        transfersFocus: true,
        run: () => actions.openAndFocusPanel(panel.id),
      },
      ...(secondaryAction ? { secondaryAction } : {}),
    });
  }

  // 5. Panel actions sub-page entry.
  if (dockPanels.length > 0) {
    const defaultPanelId =
      source.activePanelId ?? dockPanels.find((p) => p.isOpen)?.id ?? dockPanels[0]!.id;
    items.push({
      id: "panel.actions",
      aliasKey: "layout.switch",
      domain: "panel",
      title: m.commands.panelActions,
      subtitle: dockPanels.find((p) => p.id === defaultPanelId)?.title,
      keywords: "panel actions move split merge popout dock",
      section: m.sections.panels,
      icon: "layout",
      subPage: { kind: "panel-actions", panelId: defaultPanelId },
      primaryAction: {
        label: m.actions.panelActions,
      },
    });
  }

  // 6. Services drawer (only when project declares local services).
  if (source.hasServices) {
    items.push({
      id: "panel.services",
      domain: "panel",
      title: source.servicesOpen ? m.commands.panelCloseServices : m.commands.panelOpenServices,
      subtitle: source.servicesOpen ? m.panelStates.open : m.panelStates.closed,
      keywords: "services docker backend drawer",
      section: m.sections.panels,
      icon: "services",
      primaryAction: {
        label: source.servicesOpen ? m.actions.closeDrawer : m.actions.openDrawer,
        ...(!source.servicesOpen ? { transfersFocus: true } : {}),
        run: () =>
          source.servicesOpen ? actions.closeServicesDrawer() : actions.openServicesDrawer(),
      },
      ...(source.servicesOpen
        ? {
            secondaryAction: {
              label: m.actions.closeDrawer,
              run: () => actions.closeServicesDrawer(),
            },
          }
        : {}),
    });
  }

  // 7. Center Document Views (Tables, i18n, Particles).
  const { tables, i18n } = source.contentMeta;
  if (tables.length === 1) {
    const table = tables[0]!;
    items.push({
      id: "view.tables",
      domain: "panel",
      title: m.commands.openTableSingle(table.name),
      subtitle: table.file,
      keywords: `${table.name} ${table.file} tables`,
      section: m.sections.panels,
      icon: "file",
      primaryAction: {
        label: m.actions.open,
        transfersFocus: true,
        run: (ctx) =>
          runWithVisualMode(actions, () =>
            actions.openDocument(table.file, ctx?.signal ? { signal: ctx.signal } : undefined),
          ),
      },
    });
  } else if (tables.length > 1) {
    items.push({
      id: "view.tables",
      domain: "panel",
      title: m.commands.openTables,
      subtitle: `${tables.length}`,
      keywords: "tables",
      section: m.sections.panels,
      icon: "file",
      subPage: { kind: "open-tables" },
      primaryAction: {
        label: m.actions.openSubPage,
      },
    });
  }

  if (i18n !== null) {
    const extraCatalogs = i18n.locales.length > 1 || Object.keys(i18n.targetOverlays).length > 0;
    items.push({
      id: "view.i18n",
      domain: "panel",
      title: extraCatalogs ? m.commands.openI18nMenu : m.commands.openI18n,
      subtitle: i18n.sourceFile,
      keywords: `${i18n.sourceFile} i18n localization`,
      section: m.sections.panels,
      icon: "text",
      ...(extraCatalogs
        ? {
            subPage: { kind: "open-i18n" },
            primaryAction: { label: m.actions.openSubPage },
            secondaryAction: {
              label: m.actions.open,
              transfersFocus: true,
              run: (ctx) =>
                runWithVisualMode(actions, () =>
                  actions.openDocument(
                    i18n.sourceFile,
                    ctx?.signal ? { signal: ctx.signal } : undefined,
                  ),
                ),
            },
          }
        : {
            primaryAction: {
              label: m.actions.open,
              transfersFocus: true,
              run: (ctx) =>
                runWithVisualMode(actions, () =>
                  actions.openDocument(
                    i18n.sourceFile,
                    ctx?.signal ? { signal: ctx.signal } : undefined,
                  ),
                ),
            },
          }),
    });
  }

  if (source.particleFiles.length === 1) {
    const file = source.particleFiles[0]!;
    items.push({
      id: "view.particles",
      domain: "panel",
      title: m.commands.openParticleSingle(baseNameOf(file)),
      subtitle: file,
      keywords: `${file} particles vfx`,
      section: m.sections.panels,
      icon: "particles",
      primaryAction: {
        label: m.actions.open,
        transfersFocus: true,
        run: (ctx) =>
          runWithVisualMode(actions, () =>
            actions.openDocument(file, ctx?.signal ? { signal: ctx.signal } : undefined),
          ),
      },
    });
  } else if (source.particleFiles.length > 1) {
    items.push({
      id: "view.particles",
      domain: "panel",
      title: m.commands.openParticles,
      subtitle: `${source.particleFiles.length}`,
      keywords: "particles vfx",
      section: m.sections.panels,
      icon: "particles",
      subPage: { kind: "open-particles" },
      primaryAction: {
        label: m.actions.openSubPage,
      },
    });
  }

  return items;
}
