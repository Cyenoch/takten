import type { ContentTarget, DataSet } from "@takten/commands";
import type { ComponentMap, ComponentRegistry, ComponentType, DocumentSet } from "@takten/scene";
import type { CodeSymbol, LspDocumentSymbol } from "@takten/tools-host/lsp";

import type { CodeTreeEntry } from "../../codeRoutes";
import type { Density, IconSource, MenuEntry, Scheme } from "../../ui";
import type { DarkFlavor } from "../../ui/theme";
import type { FileKind, Template } from "../assets/kinds";
import type { CodeDiffView, CodeTab } from "../code/store";
import type { ContentMeta } from "../contentState";
import type { DesktopBridge } from "../desktopBridge";
import type { Action, OpenDocument, Problem, ViewportSettings } from "../editor";
import type { Side } from "../layout/model";
import type { PlayService } from "../play/plugin";
import type { ServicesController } from "../servicesState";
import type { FrecencyStore } from "./frecency";
import type { PlatformKind } from "./messages";
import type { ParsedCommandQuery } from "./query";
import type { CommandDialogStore } from "./store";

export type CommandDialogMode = "command" | "quickOpen";

export type CommandScope = "all" | "commands" | "scenes" | "entities" | "assets" | "code" | "data";

export type CommandScopeSource = "tab" | "prefix";

export type CommandPageKind = "root" | "sub";

export type CommandPrefixChar = ">" | "/" | "@" | "#" | "!";

export type CommandDomain =
  | "tab"
  | "panel"
  | "command"
  | "scene"
  | "prefab"
  | "entity"
  | "asset"
  | "codeFile"
  | "codeSymbol"
  | "table"
  | "i18n"
  | "diagnostic";

export type CommandSymbolKind = "document" | "workspace";

export type CommandTabularKind = "file" | "entry";

export type RootCommandPage = { readonly kind: "root" };

export type CommandPage =
  | RootCommandPage
  | {
      readonly kind: "add-component";
      readonly file?: string;
      readonly entityIds: readonly string[];
      readonly sourceTab: "all" | "project" | "builtin";
    }
  | { readonly kind: "switch-layout" }
  | { readonly kind: "create-new" }
  | { readonly kind: "create-code-file"; readonly initialDir: string }
  | { readonly kind: "panel-actions"; readonly panelId: string }
  | { readonly kind: "entity-code"; readonly file?: string; readonly entityId: string }
  | { readonly kind: "open-tables" }
  | { readonly kind: "open-i18n" }
  | { readonly kind: "open-particles" }
  | { readonly kind: "theme-appearance" };

export type SubCommandPage = Exclude<CommandPage, RootCommandPage>;

export interface CommandRootFrame {
  readonly page: RootCommandPage;
  readonly query: string;
  readonly scopeSource: CommandScopeSource;
}

export interface CommandSubFrame {
  readonly page: SubCommandPage;
  readonly query: string;
}

export type CommandPageFrame = CommandRootFrame | CommandSubFrame;

/** Non-empty stack whose bottom frame is always the root page paired with its own query. */
export type CommandPageStack = readonly [CommandRootFrame, ...CommandSubFrame[]];

export type CommandDialogState =
  | { readonly status: "closed" }
  | {
      readonly status: "open";
      readonly mode: CommandDialogMode;
      readonly scope: CommandScope;
      readonly pages: CommandPageStack;
    };

export type CommandActionOutcome = void | boolean | Promise<unknown>;

export interface CommandActionRunContext {
  readonly signal?: AbortSignal;
}

export interface CommandItemAction {
  readonly label: string;
  /** Optional destructive confirmation pattern specific to this action (falls back to `item.needs` on primary). */
  readonly needs?: RegExp;
  /** Explicit override for frecency recording eligibility when this action completes successfully. */
  readonly frecencyEligible?: boolean;
  /** Keeps the dialog open after succeeding (used for inline recovery actions such as tree retry). */
  readonly keepOpenOnSuccess?: boolean;
  /** Marks actions that transfer focus outside the dialog (synchronously, asynchronously, or declaratively). */
  readonly transfersFocus?: boolean;
  readonly run?: (context?: CommandActionRunContext) => CommandActionOutcome;
}

export type CommandBadgeTone = "neutral" | "accent" | "warning" | "error";

export interface CommandItem {
  readonly id: string;
  readonly domain: CommandDomain;
  readonly title: string;
  readonly subtitle?: string;
  readonly keywords?: string;
  /** Optional explicit key into `BUILTIN_ALIASES`; defaults to `id` when omitted. */
  readonly aliasKey?: string;
  /** File or asset path used for path-aware fuzzy matching (`pathMode: true`). */
  readonly path?: string;
  /** Authoritative section heading; items stay inside their section for spatial stability. */
  readonly section: string;
  /** Optional override for which scope tabs include this item. */
  readonly scopes?: readonly CommandScope[];
  /** Distinguishes `@` document symbols from `#` workspace symbols when `domain === "codeSymbol"`. */
  readonly symbolKind?: CommandSymbolKind;
  /** Distinguishes always-searchable table/catalog files (`"file"`) from gated rows/keys (`"entry"`). */
  readonly tabularKind?: CommandTabularKind;
  readonly icon?: IconSource;
  /** Optional file path rendered with `<FileIcon>` when `thumbnailUrl` is absent. */
  readonly fileIconPath?: string;
  readonly thumbnailUrl?: string;
  readonly badge?: string;
  readonly badgeTone?: CommandBadgeTone;
  readonly dirty?: boolean;
  readonly shortcut?: string;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  /** Destructive-action safety guard: query must match this pattern or item must be explicitly navigated to. */
  readonly needs?: RegExp;
  /** Show in root results only when query is non-empty (mirrors `Action.onlyFound`). */
  readonly onlyFound?: boolean;
  /** Contextual relevance boost (e.g. selected-entity commands when entities are selected). */
  readonly contextual?: boolean;
  /** Whether executing this item records frecency (false for ephemeral entities, symbols, diagnostics). */
  readonly frecencyEligible?: boolean;
  /** Already filtered externally (e.g. workspace LSP symbols), so fuzzy re-filtering is skipped. */
  readonly prefiltered?: boolean;
  /** True when the represented file is already open in a workspace/code tab. */
  readonly openTab?: boolean;
  /** Written by the engine, not by people: ranked after every other match. */
  readonly generated?: boolean;
  /** Inline drill-down target opened instead of closing the dialog. */
  readonly subPage?: SubCommandPage;
  /** When set, renders an inline source-open button alongside the row (`Alt+Enter`). */
  readonly quickOpenSourcePath?: string;
  readonly primaryAction?: CommandItemAction;
  readonly secondaryAction?: CommandItemAction;
}

export interface RankedCommandItem {
  readonly item: CommandItem;
  readonly score: number;
  readonly risky: boolean;
  readonly fromRecent: boolean;
  /** Place among the recently used items; `Infinity` when not used lately. */
  readonly recency: number;
}

export interface CommandSection {
  readonly id: string;
  readonly title: string;
  readonly items: readonly RankedCommandItem[];
  readonly totalCount: number;
  readonly truncatedCount: number;
}

export interface CommandProviderContext {
  readonly mode: CommandDialogMode;
  readonly scope: CommandScope;
  readonly page: CommandPage;
  readonly editorMode: "visual" | "code";
  readonly activeFile: string | null;
  readonly selectionCount: number;
  readonly hasActiveRun: boolean;
  readonly isDesktop: boolean;
}

export interface CommandRankContext {
  readonly query: string;
  readonly mode: CommandDialogMode;
  readonly scope: CommandScope;
  readonly scopeSource?: CommandScopeSource;
  readonly pageKind?: CommandPageKind;
}

export interface CommandPanelSnapshot {
  readonly id: string;
  readonly title: string;
  readonly icon: IconSource;
  readonly area: Side | "top" | "subtop" | "center";
  readonly side: Side | null;
  readonly isOpen: boolean;
  readonly isFolded: boolean;
  readonly isFloating: boolean;
  readonly isAway: boolean;
  readonly isTool: boolean;
  readonly isPinned: boolean;
  readonly badgeText?: string;
  readonly badgeTone?: CommandBadgeTone;
}

export interface CommandVisualTab {
  readonly file: string;
  readonly title: string;
  readonly icon: IconSource;
  readonly dirty: boolean;
  readonly active: boolean;
}

export interface CommandAssetSnapshot {
  readonly path: string;
  readonly file: string;
  readonly name: string;
  readonly kindTitle: string;
  readonly icon: IconSource;
  readonly isPicture: boolean;
  readonly assetKind?: string;
  readonly thumbnailUrl?: string;
  readonly canOpen: boolean;
  readonly canPlace: boolean;
}

export type CommandDiagnosticSnapshot =
  | {
      readonly kind: "ts";
      readonly id: string;
      readonly file: string;
      readonly line: number;
      readonly column: number;
      readonly message: string;
      readonly code?: string | number;
      readonly severity: "error" | "warning";
    }
  | {
      readonly kind: "problem";
      readonly id: string;
      readonly problem: Problem;
      readonly reason: string;
      readonly place: string;
    }
  | {
      readonly kind: "conflict";
      readonly id: string;
      readonly file: string;
      readonly reason: string;
    }
  | {
      readonly kind: "disk";
      readonly id: string;
      readonly file: string;
      readonly message: string;
    }
  | {
      readonly kind: "refused";
      readonly id: string;
      readonly file?: string;
      readonly message: string;
    }
  | {
      readonly kind: "lsp-unavailable";
      readonly id: string;
      readonly reason: string | null;
    };

export type CommandSymbolStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "ready" }
  | { readonly kind: "error"; readonly message: string };

export interface CommandDialogDataSource {
  readonly editorMode: "visual" | "code";
  readonly panels: readonly CommandPanelSnapshot[];
  readonly activePanelId: string | null;
  readonly hasServices: boolean;
  readonly servicesOpen: boolean;
  readonly hasShell?: boolean;
  readonly hasCodeWorkspace?: boolean;
  readonly codeTabs: readonly CodeTab[];
  readonly activeCodeFile: string | null;
  readonly activeDiff: CodeDiffView | null;
  readonly visualTabs: readonly CommandVisualTab[];
  readonly actions: readonly Action[];
  readonly activeToolId: string | undefined;
  readonly getActionBlocked: (action: Action) => string | null;
  readonly viewportSettings: ViewportSettings;
  readonly scheme: Scheme;
  readonly darkFlavor?: DarkFlavor;
  readonly density: Density;
  readonly layouts: {
    readonly keys: readonly string[];
    readonly current: string;
    readonly titles: Readonly<Record<string, string>>;
  };
  readonly documents: DocumentSet;
  readonly startScene: string;
  readonly unsavedFiles: ReadonlySet<string>;
  readonly openDocument: OpenDocument;
  readonly selection: readonly string[];
  readonly registry: ComponentRegistry;
  readonly getEntityIcon: (components: ComponentMap, hasChildren?: boolean) => IconSource;
  readonly getComponentIcon: (type: ComponentType) => IconSource;
  readonly assets: readonly CommandAssetSnapshot[];
  readonly codeTree: readonly CodeTreeEntry[];
  readonly codeTreeLoading: boolean;
  readonly codeTreeError?: boolean;
  readonly workspaceSymbols: readonly CodeSymbol[];
  readonly workspaceSymbolStatus?: CommandSymbolStatus;
  readonly documentSymbols: readonly LspDocumentSymbol[];
  readonly docSymbolStatus?: CommandSymbolStatus;
  readonly dataMap: DataSet;
  readonly contentMeta: ContentMeta;
  readonly particleFiles: readonly string[];
  readonly diagnostics: readonly CommandDiagnosticSnapshot[];
  readonly hasActiveRun: boolean;
  readonly runEnvMode: "sandbox" | "live-dev" | null;
  readonly isDesktop: boolean;
  readonly platform: PlatformKind;
  readonly fileKinds: readonly FileKind[];
  readonly canOpenVisual?: (path: string) => boolean;
  readonly canInstantiatePrefab: boolean;
  readonly canAssignSpriteTexture: boolean;
  readonly hasActiveLocalDraft: boolean;
}

export interface CommandDialogHostActions {
  openAndFocusPanel(panelId: string): CommandActionOutcome;
  closePanel(panelId: string): CommandActionOutcome;
  togglePinPanel(panelId: string): CommandActionOutcome;
  getPanelActions(panelId: string): readonly MenuEntry[];
  openServicesDrawer(): CommandActionOutcome;
  closeServicesDrawer(): CommandActionOutcome;
  switchEditorMode(mode: "visual" | "code"): CommandActionOutcome;
  openCodeTab(file: string): CommandActionOutcome;
  closeCodeTab(file: string): CommandActionOutcome;
  closeDiffTab(): CommandActionOutcome;
  retryLoadCodeTree?(): CommandActionOutcome;
  openDocument(file: string, options?: { readonly signal?: AbortSignal }): CommandActionOutcome;
  instantiatePrefab(file: string): CommandActionOutcome;
  focusAsset(file: string): CommandActionOutcome;
  placeAsset(file: string): CommandActionOutcome;
  assignSpriteTexture(assetPath: string): CommandActionOutcome;
  goToEntity(
    file: string,
    entityIds: readonly string[],
    options?: { readonly frame?: boolean; readonly focusInspector?: boolean },
  ): CommandActionOutcome;
  openCodeLocation(
    loc: { readonly file: string; readonly line?: number; readonly column?: number },
    options?: { readonly external?: boolean; readonly signal?: AbortSignal },
  ): CommandActionOutcome;
  openComponentDefinition(
    componentName: string,
    options?: { readonly signal?: AbortSignal },
  ): CommandActionOutcome;
  showComponentUsages(componentName: string): CommandActionOutcome;
  addComponent(
    entityIds: readonly string[],
    componentName: string,
    file?: string,
  ): CommandActionOutcome;
  createFileFromKind(kind: FileKind, template: Template): CommandActionOutcome;
  createPrefab(): CommandActionOutcome;
  createCodeFile(path: string): CommandActionOutcome;
  createEntityFromPreset(presetId: string): CommandActionOutcome;
  performAction(action: Action): CommandActionOutcome;
  saveAll(): CommandActionOutcome;
  reloadProject(): CommandActionOutcome;
  restartPlay(): CommandActionOutcome;
  toggleRunEnv(): CommandActionOutcome;
  resetZoom(): CommandActionOutcome;
  useLayout(key: string): CommandActionOutcome;
  restoreDefaultLayout(): CommandActionOutcome;
  setAppearance(patch: {
    readonly scheme?: Scheme;
    readonly darkFlavor?: DarkFlavor;
    readonly density?: Density;
  }): CommandActionOutcome;
  revealPath(path: string): CommandActionOutcome;
  openLauncher(): CommandActionOutcome;
  openProject(): CommandActionOutcome;
  closeActiveTab(): CommandActionOutcome;
  closeWindow(): CommandActionOutcome;
  focusCell(file: string, rowId?: string, column?: string): CommandActionOutcome;
  openTargetUsages(target: ContentTarget, label?: string): CommandActionOutcome;
  goToProblem(problem: Problem): CommandActionOutcome;
  reportError?(error: unknown): void;
}

export interface CommandDialogShellLike {
  readonly state: {
    readonly scheme: Scheme;
    readonly darkFlavor?: DarkFlavor;
    readonly density: Density;
  };
  set(
    patch: Partial<{
      readonly scheme: Scheme;
      readonly darkFlavor: DarkFlavor;
      readonly density: Density;
    }>,
  ): void;
  subscribe(listener: () => void): () => void;
}

export type CommandDialogProps =
  | {
      readonly store: CommandDialogStore;
      readonly frecency?: FrecencyStore;
      readonly dataSource: CommandDialogDataSource;
      readonly hostActions: CommandDialogHostActions;
      readonly onSearchQueryChange?: (parsed: ParsedCommandQuery) => void;
    }
  | {
      readonly store: CommandDialogStore;
      readonly frecency?: FrecencyStore;
      readonly shell?: CommandDialogShellLike | null;
      readonly play?: PlayService | null;
      readonly services?: ServicesController | null;
      readonly desktopBridge?: DesktopBridge | null;
      readonly dataSource?: undefined;
      readonly hostActions?: undefined;
      readonly onSearchQueryChange?: undefined;
    };
