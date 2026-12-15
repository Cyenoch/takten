import type { CommandPage, CommandScope } from "./types";

export type PlatformKind = "darwin" | "win32" | "linux" | null;

export function revealInOsLabel(platform: PlatformKind): string {
  if (platform === "darwin") return "Reveal in Finder";
  if (platform === "win32") return "Reveal in Explorer";
  if (platform === "linux") return "Reveal in File Manager";
  const navPlatform = globalThis.navigator?.platform ?? "";
  if (/Mac/i.test(navPlatform)) return "Reveal in Finder";
  if (/Win/i.test(navPlatform)) return "Reveal in Explorer";
  return "Reveal in File Manager";
}

export function revealProjectInOsLabel(platform: PlatformKind): string {
  if (platform === "darwin") return "Reveal Project in Finder";
  if (platform === "win32") return "Reveal Project in Explorer";
  if (platform === "linux") return "Reveal Project in File Manager";
  const navPlatform = globalThis.navigator?.platform ?? "";
  if (/Mac/i.test(navPlatform)) return "Reveal Project in Finder";
  if (/Win/i.test(navPlatform)) return "Reveal Project in Explorer";
  return "Reveal Project in File Manager";
}

export function revealActiveFileInOsLabel(platform: PlatformKind): string {
  if (platform === "darwin") return "Reveal Active File in Finder";
  if (platform === "win32") return "Reveal Active File in Explorer";
  if (platform === "linux") return "Reveal Active File in File Manager";
  const navPlatform = globalThis.navigator?.platform ?? "";
  if (/Mac/i.test(navPlatform)) return "Reveal Active File in Finder";
  if (/Win/i.test(navPlatform)) return "Reveal Active File in Explorer";
  return "Reveal Active File in File Manager";
}

export const COMMAND_DIALOG_MESSAGES = {
  labels: {
    command: "Command Palette",
    quickOpen: "Quick Open",
    scopeTabs: "Search Scope",
    resultsList: "Commands & Search Results",
    clearSearch: "Clear Search",
    back: "Back",
    removePrefix: "Clear scope prefix",
  },
  placeholders: {
    command: "Search commands, panels, scenes, entities, assets, or code…",
    quickOpen: "Quick open file (supports :line:col, @symbol, #workspace symbol)",
    docSymbol: "Type @ to filter symbols in the current file",
    workspaceSymbol: "Type # to search workspace symbols",
    subPage(page: Exclude<CommandPage, { readonly kind: "root" }>): string {
      switch (page.kind) {
        case "add-component":
          return "Search components to add…";
        case "switch-layout":
          return "Choose or search layout presets…";
        case "create-new":
          return "Search scenes, prefabs, files, or entities to create…";
        case "create-code-file":
          return "Enter new file path (e.g. src/systems/enemy.ts)…";
        case "panel-actions":
          return "Search panel actions…";
        case "entity-code":
          return "Search entity component definitions…";
        case "open-tables":
          return "Choose a table to open…";
        case "open-i18n":
          return "Choose an i18n catalog to open…";
        case "open-particles":
          return "Choose a particle effect file…";
        case "theme-appearance":
          return "Search appearance and density settings…";
      }
    },
  },
  scopes: {
    all: "All",
    commands: "Commands & Panels",
    scenes: "Scenes & Prefabs",
    entities: "Entities",
    assets: "Assets",
    code: "Code",
    data: "Data & Problems",
  } satisfies Readonly<Record<CommandScope, string>>,
  sections: {
    recent: "Recent & Common",
    openTabs: "Open Tabs",
    panels: "Panels & Views",
    commonCommands: "Common Commands",
    selectedEntity: "Selected Entity",
    documentsAndPlay: "Documents & Play",
    viewsAndLayouts: "Views & Layouts",
    appearanceAndDesktop: "Appearance & Desktop",
    viewportAndTools: "Viewport & Tools",
    scenes: "Scenes",
    prefabs: "Prefabs",
    entities: "Entities",
    otherAssets: "Other Assets",
    codeFiles: "Code Files",
    docSymbols: "Document Symbols",
    workspaceSymbols: "Workspace Symbols",
    tables: "Tables",
    tableRows: "Table Rows",
    i18n: "I18n Catalogs",
    particles: "Particle Effects",
    problems: "Problems & Diagnostics",
    subLayouts: "Available Layouts",
    subCreateFiles: "New File",
    subCreateEntities: "New Entity Preset",
    subCreateCodeFile: "New Code File",
    subPanelActions: "Panel Layout & Actions",
    subEntityComponents: "Entity Components",
    subAppearanceScheme: "Color Scheme",
    subAppearanceDarkFlavor: "Dark Flavor",
    subAppearanceDensity: "UI Density",
  },
  actions: {
    open: "Open",
    execute: "Run",
    openSubPage: "Open",
    openPanel: "Open Panel",
    panelActions: "Panel Actions",
    closePanel: "Close Panel",
    pinPanel: "Pin Panel",
    unpinPanel: "Unpin Panel",
    openDrawer: "Open Drawer",
    closeDrawer: "Close Drawer",
    switchToTab: "Switch Tab",
    closeTab: "Close Tab",
    closeDiffTab: "Close Diff",
    viewSource: "View Source",
    openVisual: "Open Visual View",
    instantiatePrefab: "Instantiate in Scene",
    revealInAssets: "Reveal in Assets",
    frameAndSelect: "Select & Frame",
    focusInspector: "Focus Inspector",
    openEdit: "Edit",
    assignTexture: "Assign to Selected Sprite",
    placeInScene: "Place in Scene",
    openCode: "Open Code",
    openExternal: "Open in External Editor",
    jumpToLine: "Jump to Line",
    jumpToCell: "Jump to Cell",
    findUsages: "Find All Usages",
    openProblemsPanel: "Open Problems Panel",
    addComponent: "Add Component",
    goToDefinition: "Go to Definition",
    findComponentUsages: "Find Code Usages",
    switchLayout: "Switch Layout",
    applyAppearance: "Apply",
    createFile: "Create File",
    retry: "Retry",
  },
  badges: {
    entry: "Entry",
    current: "Current",
    open: "Open",
    readOnly: "Read-only",
    conflict: "Conflict",
    project: "Project",
    builtin: "Built-in",
    prefab: "Prefab",
    error: "Error",
    warning: "Warning",
    risky: "Confirm",
  },
  panelStates: {
    left: "Left",
    right: "Right",
    bottom: "Bottom",
    open: "Open",
    folded: "Collapsed",
    closed: "Closed",
    floating: "Floating",
    away: "Pop-out Window",
    pinned: "Pinned",
  },
  subPages: {
    titles: {
      "add-component": "Add Component",
      "switch-layout": "Switch Layout",
      "create-new": "New…",
      "create-code-file": "New Code File",
      "panel-actions": "Panel Actions",
      "entity-code": "Entity Component Code",
      "open-tables": "Open Table",
      "open-i18n": "Open I18n Catalog",
      "open-particles": "Open Particle Effect",
      "theme-appearance": "Appearance & Density",
    } satisfies Readonly<Record<Exclude<CommandPage, { readonly kind: "root" }>["kind"], string>>,
    addComponentTabs: {
      label: "Component Source Filter",
      all: "All",
      project: "Project",
      builtin: "Built-in",
      crossTabHint: "Search across all categories",
    },
    createCodeFile: {
      promptHint: "Enter a path relative to the project root (e.g. src/systems/enemy.ts)",
      promptHintWithDir: (dir: string) =>
        `Enter a path (defaults to ${dir}/ when folder is omitted, e.g. enemy.ts)`,
      empty: "Enter a file path",
      tooLong: "Path is too long: max 1,024 characters",
      invalidPath:
        "Invalid path: cannot contain .., backslashes, colons, reserved folders, or leading/trailing /",
      alreadyExists: (path: string) => `Path conflict or already exists: ${path}`,
      createFailed: (reason: string) => `Creation failed: ${reason}`,
      createLabel: (path: string) => `New code file: ${path}`,
    },
  },
  footer: {
    switchScope: "Switch Scope",
    switchTab: "Switch Tab",
    back: "Back",
    close: "Close",
    riskyConfirm: "Select or type a confirmation keyword first",
    moreMatches: (count: number) => `${count} more matches`,
    narrowHint: (total: number) => `${total} total; type more to narrow results`,
  },
  empty: {
    command: "No matching commands, panels, scenes, entities, or assets",
    quickOpen: "No matching files or symbols",
    loadingFiles: "Loading file list…",
    codeTreeError: "Failed to load file list",
    retryLoadTree: "Retry Loading File List",
    loadingSymbols: "Searching workspace symbols…",
    loadingDocSymbols: "Loading document symbols…",
    noDocSymbols: "No symbols in the current file",
    symbolLoadError: (message: string) => `Failed to load symbols: ${message}`,
    noProblems: "No problems",
    noComponents: "No components available to add",
    noLayouts: "No layouts available",
    noTables: "No tables configured in this project",
    noI18n: "No i18n catalogs configured in this project",
    noParticles: "No particle effect files in this project",
    noEntityComponents: "This entity has no components",
  },
  commands: {
    saveAll: "Save All",
    projectReload: "Reload Project",
    playRestart: "Restart Play",
    playToggleRunEnv: "Toggle Sandbox / Live Dev",
    playSwitchToLive: "Switch to Live Dev",
    playSwitchToSandbox: "Switch to Sandbox",
    viewportResetZoom: "Reset Viewport Zoom (100%)",
    viewToVisual: "Switch to Visual View",
    viewToCode: "Switch to Code View",
    layoutSwitch: "Switch Layout…",
    layoutRestoreDefault: "Reset Default Layout",
    createNew: "New…",
    createPrefab: "New Prefab",
    createCodeFile: "New Code File…",
    appearanceToggleTheme: "Toggle Dark / Light Theme",
    appearanceMenu: "Appearance & Density…",
    desktopOpenLauncher: "Open Project Launcher",
    desktopOpenProject: "Open Project…",
    windowCloseTab: "Close Active Tab",
    windowCloseWindow: "Close Project Window",
    entityAddComponent: "Add Component…",
    entityComponentCode: "Go to Component Code / Find Usages…",
    panelActions: "Panel Actions…",
    panelOpenServices: "Open Services Drawer",
    panelCloseServices: "Close Services Drawer",
    openPanel: (title: string) => `Open ${title} Panel`,
    openTables: "Open Table…",
    openTableSingle: (name: string) => `Open Table: ${name}`,
    openI18n: "Open I18n Catalog",
    openI18nMenu: "Open I18n Catalog…",
    openParticles: "Open Particle Effect…",
    openParticleSingle: (name: string) => `Open Particle Effect: ${name}`,
    schemeSystem: "Color Scheme: System",
    schemeLight: "Color Scheme: Light",
    schemeDark: "Color Scheme: Dark",
    darkFlavorMocha: "Dark Flavor: Mocha",
    darkFlavorMacchiato: "Dark Flavor: Macchiato",
    darkFlavorFrappe: "Dark Flavor: Frappé",
    densityCompact: "Density: Compact",
    densityRoomy: "Density: Roomy",
    gridShow: "Show Grid",
    gridHide: "Hide Grid",
    snapOn: "Enable Grid Snap",
    snapOff: "Disable Grid Snap",
    lightingShow: "Show Lighting",
    lightingHide: "Hide Lighting",
    lspUnavailable: "TypeScript language service unavailable",
  },
  blocked: {
    noUnsaved: "No unsaved changes",
    noActiveFile: "No active code file",
    noCloseableTab: "No closeable tabs",
    noActiveRun: "Play a scene first",
    noEditableDocument: "Open an editable scene or prefab first",
    noEntitySelected: "Select an entity first",
    liveRunning: "Cannot modify while playing",
    hasLocalDraft: "Unsaved code draft exists",
    noServices: "No local services configured",
    noComponents: "No components available to add",
    unavailable: "Unavailable in the current environment",
    dirtyBackgroundTab: "Switch to Code view to close an unsaved tab",
    documentChanged: (file: string) => `Active document changed; no longer at ${file}`,
    missingComponentDefinition: (name: string) =>
      `No code definition found for component "${name}"`,
  },
} as const;
