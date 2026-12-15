export const visualTabsMessages = {
  stripLabel: "Visual Document Tabs",
  entryBadge: "Entry",
  entryTooltip: "Entry Scene",
  closeTab: (name: string) => `Close ${name}`,
  contextMenu: {
    close: "Close",
    closeOthers: "Close Others",
    closeRight: "Close to the Right",
    revealInAssets: "Reveal in Assets",
    openInCode: "Open in Code",
  },
  closeUnsavedDialog: {
    title: "Close Unsaved Tab",
    message: (file: string) =>
      `${file} has unsaved edits. You can save all edits first, or close the tab only (unsaved changes stay in the current edit session).`,
    cancel: "Cancel",
    closeOnly: "Close Tab Only",
    saveAndClose: "Save & Close",
  },
  switcher: {
    all: "All",
    scenes: "Scenes",
    prefabs: "Prefabs",
    data: "Data",
    recent: "Recent",
    recentGroup: "Recently Opened",
  },
  saveState: {
    popoverLabel: "Unsaved Changes",
    title: (count: number) => `Unsaved Changes (${count})`,
    saveAll: "Save All",
    visualSection: "Visual Documents",
    codeSection: "Code Files",
    unfinished: "Incomplete",
  },
  viewMode: {
    visualDirtyHint: "Scene view has unsaved changes",
    codeDirtyHint: "Code view has unsaved changes",
  },
} as const;
