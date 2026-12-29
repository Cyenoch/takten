import { AssetLoadError, NoLoaderError } from "@takten/assets";
import { hashString } from "@takten/math";
import {
  CommandError,
  findDataKind,
  editingRegistry,
  type CommandCall,
  type ContentTarget,
  type DataKind,
  type DataRoot,
  type FileMove,
} from "@takten/commands";
import type { App } from "@takten/core";
import {
  DocumentError,
  documentKind,
  resolveDocument,
  type ComponentRegistry,
  type ComponentType,
  type DocumentIssue,
  type DocumentSet,
  type FieldLocation,
  type ResolvedDocument,
  type ResolvedEntity,
  type SourceDocument,
  type ComponentMap,
  type JsonValue,
} from "@takten/scene";
import type { TsCodeRefSnapshot } from "@takten/tools-host/lsp";
import { ScopedRegistry, type DuplicateRegistrationError } from "@takten/tools-host/plugins";
import { logger } from "@takten/log";
import { Context, Effect, Schema, type Scope } from "effect";
import type { ComponentType as ReactComponent } from "react";

import type { EditableProject } from "../project";
import { RequestError, type Drag, type SessionClient } from "@takten/session/client";
import { createFile } from "./assets/files";
import { isOfKind, type FileKind } from "./assets/kinds";
import {
  ContentStateSync,
  ReloadGate,
  type ContentLoadState,
  type VerifiedContent,
} from "./codeChannel";
import type { EditorContentSnapshot } from "./contentSnapshot";
import {
  computeContentReferencesState,
  deriveContentDataKinds,
  type CellFocusTarget,
  type ContentMeta,
  type ContentReferencesState,
  type ContentTargetUsage,
  type TableColumnUsage,
} from "./contentState";
import { openColumnUsagesState, openTargetUsagesState } from "./usagesModel";
import { iconFor, iconOf, type EntityIcon } from "./entityIcon";
import { issueLines, issueReason } from "./issues";
import { t } from "./messages";
import { assetPreviewUrl } from "./platform";
import { NO_VALUES, withPose, type Pose, type PoseValues } from "./pose";
import type { ServiceClient } from "./service";
import { Store, type Observable } from "./store";
import { setUiPreviewWorkspaceActive } from "./uiMode";
import { TasksStore } from "./tasks/store";
import { entityName } from "./tree";
import { createNotices, type IconSource } from "../ui";
import type { Side } from "./layout/model";
import type { RunEdits } from "./play/edits";
import { Workspace } from "./layout/workspace";
import type { EditView } from "./viewport/editView";
import type {
  EntityBounds,
  EntityOutline,
  ViewportHandles,
  ViewportOffsets3D,
  ViewportTool,
} from "./viewport/types";
import type {
  UiStyleWritebackAdapter,
  UiStyleWritebackResult,
  UiStyleWritebackTarget,
} from "../plugins/uiInspector/codeFormat";
import { PlayRuntimeError, UserError } from "./userError";

export type { UiStyleWritebackAdapter, UiStyleWritebackResult, UiStyleWritebackTarget };

const log = logger("editor");

/** Raised when a plugin attempts to register an invalid panel, inspector, action, tool, or file kind. */
export class EditorRegistrationError extends Schema.TaggedError<EditorRegistrationError>()(
  "EditorRegistrationError",
  {
    what: Schema.String,
    owner: Schema.String,
    reason: Schema.String,
    message: Schema.String,
  },
) {}

const PANEL_AREAS: ReadonlySet<string> = new Set([
  "left",
  "right",
  "bottom",
  "top",
  "subtop",
  "center",
]);
const INSPECTOR_TARGETS: ReadonlySet<string> = new Set(["asset", "view", "both"]);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function registrationFail(what: string, owner: string, reason: string) {
  return Effect.fail(
    new EditorRegistrationError({
      what,
      owner,
      reason,
      message: `[editor] invalid ${what} registered by "${owner}": ${reason}`,
    }),
  );
}

/** Effect service key providing the browser editor's `EditorService`. */
export class EditorServiceKey extends Context.Service<EditorServiceKey, EditorService>()(
  "@takten/editor/EditorService",
) {}

export interface EditorServiceParts {
  readonly connection: SessionClient;
  readonly project: EditableProject;
  readonly service: ServiceClient;
  readonly buildId?: string;
}

export interface Panel {
  readonly id: string;
  readonly title: string;
  readonly icon: IconSource;
  /**
   * Where it is until the user moves it. `top` is the middle of the top bar and `center` the viewport; each shows the
   * first panel only.
   */
  readonly area: Side | "top" | "subtop" | "center";
  /** Lower comes first. Default 0. */
  readonly order?: number;
  /**
   * For a tool: whether it has something to work on, e.g. a selected tile layer. It is only there while that is so,
   * unless the user opens or pins it. Asked whenever the selection, the documents or the open file change.
   */
  readonly when?: () => boolean;
  /** Nothing to show now: a region with only such panels folds to their tabs. Asked like `when`. */
  readonly empty?: () => boolean;
  /** Its content has scrollbars of its own, so none is kept free beside it. */
  readonly ownScroll?: boolean;
  /** Its window may be another one: use `ownerDocument` instead of `document`. */
  readonly render: ReactComponent;
  /** Shown next to the title, e.g. the number of problems. Return null for none. */
  readonly badge?: ReactComponent;
}

export interface ComponentCardProps {
  readonly component: string;
  /** Ids of every selected entity; all of them have the component. */
  readonly entities: readonly string[];
  /** Currently open scene/prefab path. */
  readonly file: string;
  /** True while inspecting live Play-mode runtime state. */
  readonly live: boolean;
}

/** Replaces the generated fields of one component. */
export interface ComponentCard {
  readonly component: string;
  readonly render: ReactComponent<ComponentCardProps>;
}

export type DocumentInspectorTarget = "asset" | "view" | "both";

export interface DocumentInspectorProps {
  /** Project-relative file path (e.g. `assets/items.json`, `tables/weapons.csv`, `scenes/main.scene`). */
  readonly file: string;
  /** Whether the selected path is a folder in the Assets browser. */
  readonly isFolder: boolean;
  /** Resolved `FileKind` for `file`, if any. */
  readonly kind: FileKind | undefined;
  /** Where the inspector is rendering: `"asset"` (Assets details pane) or `"view"` (main center view). */
  readonly mode: "asset" | "view";
}

/** Custom inspector renderer for documents, tables, data files, or assets. */
export interface DocumentInspector {
  readonly id: string;
  /** Optional section heading shown in the Assets details pane. */
  readonly title?: string;
  /** Placement target: `"asset"` (default), `"view"`, or `"both"`. */
  readonly target?: DocumentInspectorTarget;
  /** Higher priority wins when selecting a `"view"` inspector; ties favor the latest registered. Default 0. */
  readonly order?: number;
  /** Whether this inspector applies to `file`. */
  matches(file: string, editor: EditorService, isFolder?: boolean): boolean;
  readonly render: ReactComponent<DocumentInspectorProps>;
}

/** What people call a value in a data file, and how they read it. */
export interface DataValueName {
  readonly title: string;
  readonly unit?: string | undefined;
  /** Radians in the file, degrees on screen. */
  readonly angle?: boolean;
  /** The change is not one that people see as from this to that, e.g. x of a direction that they see as an angle. */
  readonly titleOnly?: boolean;
  /** For texts that stand for something else. */
  readonly textOf?: ((value: string) => string) | undefined;
}

/**
 * Gives data files to the edit view and to the running game, which otherwise only know what is on disk. Called
 * for files that are not saved when the app starts, and in the edit view for every change after that.
 */
export interface DataFiles {
  readonly suffix: string;
  /** For the history, which otherwise only names the file. `label` identifies the undo step. */
  valueName?(
    path: readonly string[],
    before?: unknown,
    after?: unknown,
    label?: string,
  ): DataValueName;
  /** What commands of its own did to one file, for the history; null for what it does not know. */
  describe?(commands: readonly CommandCall[]): string | null;
  /** Called for saved files too: the game does not load the file itself, but what is compiled from it. */
  readonly compiled?: boolean;
  /** `path` is the name that components and the game use. Must not need a step of the world. */
  apply(app: App, path: string, content: DataRoot, options?: { readonly forEdit?: boolean }): void;
  /** Called when a previously synced data file disappears from the session `data` map. */
  remove?(app: App, path: string, options?: { readonly forEdit?: boolean }): void;
  /** Located issues in a data file that only the running app or compiler can know. */
  problems?(file: string, content: DataRoot, app: App | null): readonly Problem[];
}

/** Something small at the end of the name of a field, e.g. nine places to choose an anchor from. */
export interface FieldControl {
  /** Whether it belongs to a line of the inspector, which has one or two fields. Asked whenever that is drawn. */
  fits(component: string, fields: readonly string[]): boolean;
  /** Why the field can't be changed now, e.g. something else decides it; null while it can. Asked often: keep it cheap. */
  locked?(entity: string, component: string, field: string): string | null;
  /** A small `IconButton`, or the trigger of a menu or popover. */
  readonly render: ReactComponent<FieldControlProps>;
}

export interface FieldControlProps {
  readonly component: string;
  readonly fields: readonly string[];
  /** Ids of every selected entity; all of them have the component. */
  readonly entities: readonly string[];
  /** Of all of them, as one undo step. In a running game it is set there. */
  set(values: Readonly<Record<string, JsonValue>>): void;
}

/** Names for the numbers of a list that a system writes, e.g. the parameters of a state machine. */
export interface ItemNames {
  readonly component: string;
  readonly field: string;
  /** In the order of the list; null while nobody knows them. */
  names(components: ComponentMap): readonly ItemName[] | null;
}

export interface ItemName {
  readonly title: string;
  /** Its number stands for on or off. */
  readonly isSwitch?: boolean;
}

/** Something the user can do: listed in the command palette, and run by its shortcut. */
export interface Action {
  readonly id: string;
  /** A function if it does something else depending on the state, like starting and stopping. */
  readonly title: string | (() => string);
  /** Optional extended tooltip label (e.g., server undo/redo step label) while preserving `title` for `aria-label`. */
  readonly tooltip?: string | (() => string);
  readonly icon?: IconSource | (() => IconSource);
  /** The palette finds it by these too. */
  readonly keywords?: string;
  /** `Mod` is Command on a Mac and Control elsewhere, e.g. `Mod+Shift+Z`, `Delete`, `F2`. */
  readonly shortcut?: string;
  /**
   * Id of a viewport tool: the action is only there while that tool is active. Its shortcut then goes before
   * the same shortcut of an action without a tool.
   */
  readonly tool?: string;
  /** Also offered in the context menu of entities, in the list and in the viewport. */
  readonly menu?: "entity";
  /** Takes something away: the palette only puts it first if one searches for exactly that. */
  readonly deletes?: boolean;
  /** Not in the palette, e.g. a second shortcut for another action. */
  readonly hidden?: boolean;
  /** In the palette only once it is searched for, because there are many like it. */
  readonly onlyFound?: boolean;
  /**
   * What to do before it can be used, e.g. `Select an entity first`; null if it can be used now. Asked whenever the action is shown
   * or its shortcut is pressed. Default always null.
   */
  blocked?(): string | null;
  /** A change that the service has not answered yet can end what blocks it, so until then its shortcut is not blocked. */
  readonly follows?: boolean;
  run(): void | Promise<unknown>;
}

export interface UiState {
  /** The open document. */
  readonly file: string | null;
  /** Open visual document tabs in display order. */
  readonly openTabs: readonly string[];
  /** Recently opened visual document paths, latest first. */
  readonly recentFiles: readonly string[];
  /** The entity whose name is being edited in the entity list. */
  readonly renaming: string | null;
  /** Entity ids of the open document, in the order they were selected. */
  readonly selection: readonly string[];
  /** Component and field to bring into view, e.g. after a click on a problem. */
  readonly focus: { readonly component: string; readonly field?: string } | null;
  /** Which cards and groups of fields were opened or folded by hand, e.g. `Sprite` or `Sprite/borders`. */
  readonly folds: Readonly<Record<string, boolean>>;
  /** What the properties are filtered by. */
  readonly propertySearch: string;
}

export interface Problem extends DocumentIssue {
  readonly severity: "error" | "warning";
}

export interface Extensions {
  readonly panels: readonly Panel[];
  readonly cards: ReadonlyMap<string, ComponentCard>;
  readonly documentInspectors: readonly DocumentInspector[];
  readonly fileKinds: readonly FileKind[];
  readonly dataFiles: readonly DataFiles[];
  readonly actions: readonly Action[];
  readonly tools: readonly ViewportTool[];
  readonly handles: readonly ViewportHandles[];
  readonly offsets3D?: { readonly owner: string; readonly apply: ViewportOffsets3D };
  readonly bounds: readonly EntityBounds[];
  readonly outlines: readonly EntityOutline[];
  readonly icons: readonly EntityIcon[];
  readonly itemNames: readonly ItemNames[];
  readonly fieldControls: readonly FieldControl[];
  readonly uiWritebacks: readonly UiStyleWritebackAdapter[];
}

export interface ViewportSettings {
  /** Id of the active tool. */
  readonly tool: string;
  readonly grid: boolean;
  readonly snap: boolean;
  /** Off shows the pictures as they were drawn. The game and the document do not know about it. */
  readonly lighting: boolean;
  /** Off hides the screen layers, the game's interface. The game and the document do not know about it. */
  readonly ui: boolean;
  /** World units. */
  readonly gridSize: number;
}

/** The open document with its prefabs expanded, or why that is not possible. */
export type OpenDocument =
  | { readonly kind: "none" }
  | {
      readonly kind: "ok";
      readonly file: string;
      readonly source: SourceDocument;
      readonly resolved: ResolvedDocument;
      /** The values are those of the running game. Commands do not change them, `running.edits` does. */
      readonly live: boolean;
    }
  | { readonly kind: "broken"; readonly file: string; readonly issues: readonly DocumentIssue[] };

const ASSET_ERROR_PREFIX_RE = /^(?:\[scene\]\s+\S+\s+cannot be prepared:\s*)?\[assets\]\s/;

const titleOf = (error: unknown): string => {
  if (error instanceof UserError) return error.title;
  if (error instanceof DocumentError) return t.problems.invalid;
  if (error instanceof AssetLoadError || error instanceof NoLoaderError) return t.error.ASSET_LOAD;
  if (error instanceof Error && ASSET_ERROR_PREFIX_RE.test(error.message))
    return t.error.ASSET_LOAD;
  if (error instanceof PlayRuntimeError) return t.error.PLAY_RUNTIME;
  if (error instanceof RequestError || error instanceof CommandError) {
    return (t.error as Readonly<Record<string, string>>)[error.code] ?? error.code;
  }
  return t.error.RUNTIME;
};

/** Their titles say all there is to know. The messages have the internal names of steps and commands. */
const CLEAR: ReadonlySet<string> = new Set([
  "COMPONENT_EXISTS",
  "COMPONENT_NOT_FOUND",
  "CONNECTION_LOST",
  "ENTITY_NOT_FOUND",
  "ID_TAKEN",
  "NOTHING_TO_REVERT",
  "OUTDATED",
  "TRANSACTION_CLOSED",
  "TRANSACTION_OPEN",
]);

export type { ContentLoadState, VerifiedContent };

export interface EditorNavigationOrigin {
  readonly file: string | null;
  readonly selection: readonly string[];
  readonly focus: UiState["focus"];
}

export interface EditorNavigationRecorder {
  onVisualOpen(
    file: string,
    target:
      | { readonly kind: "none" }
      | {
          readonly kind: "entities";
          readonly entities: readonly string[];
          readonly focus?: { readonly component: string; readonly field?: string };
        }
      | { readonly kind: "cell"; readonly rowId?: string; readonly column?: string },
    reason: "file-switch" | "explicit-jump",
    before: EditorNavigationOrigin,
  ): void;
  onVisualAssetFocus(file: string, before: EditorNavigationOrigin): void;
}

const MAX_RECENT_VISUAL_FILES = 12;

function visualTabsStorageKey(projectName: string): string {
  return `takten-editor.visualTabs.${projectName}`;
}

function deduplicatePaths(paths: readonly unknown[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of paths) {
    if (typeof entry !== "string" || entry.length === 0 || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

function readStoredOpenTabs(projectName: string): readonly string[] {
  try {
    const raw = globalThis.sessionStorage?.getItem(visualTabsStorageKey(projectName));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? deduplicatePaths(parsed) : [];
  } catch {
    return [];
  }
}

function writeStoredOpenTabs(projectName: string, tabs: readonly string[]): void {
  try {
    globalThis.sessionStorage?.setItem(visualTabsStorageKey(projectName), JSON.stringify(tabs));
  } catch {
    // Ignore storage unavailability in headless/restricted environments.
  }
}

function rewriteMovedPath(path: string, moves: readonly FileMove[]): string {
  let current = path;
  for (const { from, to } of moves) {
    if (current === from) {
      current = to;
    } else if (from !== "" && current.startsWith(`${from}/`)) {
      current = `${to}${current.slice(from.length)}`;
    }
  }
  return current;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, idx) => value === b[idx]);
}

/** What plugins of the editor work with. Whatever they add goes away when their Effect `Scope` closes. */
export class EditorService {
  private readonly panelRegistry = new ScopedRegistry<string, Panel>("panel");
  private readonly cardRegistry = new ScopedRegistry<string, ComponentCard>("card");
  private readonly documentInspectorRegistry = new ScopedRegistry<string, DocumentInspector>(
    "document inspector",
  );
  private readonly actionRegistry = new ScopedRegistry<string, Action>("action");
  private readonly shortcutRegistry = new ScopedRegistry<string, Action>("shortcut");
  private readonly fileKindRegistry = new ScopedRegistry<string | number, FileKind>("file kind");
  private readonly dataFilesRegistry = new ScopedRegistry<number, DataFiles>("data files");
  private readonly toolRegistry = new ScopedRegistry<number, ViewportTool>("viewport tool");
  private readonly handlesRegistry = new ScopedRegistry<number, ViewportHandles>(
    "viewport handles",
  );
  private offsetsRegistry?: ScopedRegistry<string, NonNullable<Extensions["offsets3D"]>>;
  private readonly boundsRegistry = new ScopedRegistry<number, EntityBounds>("entity bounds");
  private readonly outlinesRegistry = new ScopedRegistry<number, EntityOutline>("entity outline");
  private readonly iconsRegistry = new ScopedRegistry<number, EntityIcon>("entity icon");
  private readonly itemNamesRegistry = new ScopedRegistry<number, ItemNames>("list items");
  private readonly fieldControlsRegistry = new ScopedRegistry<number, FieldControl>(
    "field control",
  );
  private readonly uiWritebacksRegistry = new ScopedRegistry<string, UiStyleWritebackAdapter>(
    "ui writeback",
  );
  private nextEntryId = 0;
  readonly scriptDialog = new Store({ open: false });
  readonly fieldReview = new Store<{
    request: { target: FieldLocation } | { commands: readonly CommandCall[] } | null;
  }>({ request: null });
  readonly ui = new Store<UiState>({
    file: null,
    openTabs: [],
    recentFiles: [],
    selection: [],
    focus: null,
    renaming: null,
    folds: {},
    propertySearch: "",
  });
  readonly extensions = new Store<Extensions>({
    panels: [],
    cards: new Map(),
    documentInspectors: [],
    fileKinds: [],
    dataFiles: [],
    actions: [],
    tools: [],
    handles: [],
    bounds: [],
    outlines: [],
    icons: [],
    itemNames: [],
    fieldControls: [],
    uiWritebacks: [],
  });
  readonly viewport = new Store<ViewportSettings>({
    tool: "select",
    grid: true,
    snap: false,
    lighting: true,
    ui: true,
    gridSize: 16,
  });
  /** The edit view, once it runs. */
  readonly view = new Store<{ readonly current: EditView | null }>({ current: null });
  /**
   * The entities of the running game in document form, and the scene it was started from; null while editing. The
   * game can be in another scene by now.
   */
  readonly running = new Store<{
    readonly resolved: ResolvedDocument | null;
    readonly from: string | null;
    /** Its scene as it was when the game started. It does not get what is edited after that. */
    readonly before: ResolvedDocument | null;
    /** For setting values in it. */
    readonly edits: RunEdits | null;
  }>({ resolved: null, from: null, before: null, edits: null });
  /** What the edit view is to show instead of the document, what it does show, and the values that differ in that. */
  readonly pose = new Store<{
    readonly wanted: Pose | null;
    readonly shown: Pose | null;
    readonly values: PoseValues;
  }>({ wanted: null, shown: null, values: NO_VALUES });
  /** Entities to point out on the canvas, e.g. those of the step the pointer is on. */
  readonly marks = new Store<{ readonly entities: readonly string[] }>({ entities: [] });
  /** Files with changes that no save can write yet, e.g. because something is still missing, and what that is. */
  readonly unfinished = new Store<{ readonly files: ReadonlyMap<string, string> }>({
    files: new Map(),
  });
  private readonly reloadGate = new ReloadGate();
  private readonly contentSync: ContentStateSync;
  /** Unified atomic lifecycle of `/api/content/state` (`pending | ready | error` with optional `lastValid`). */
  readonly contentState: Store<ContentLoadState>;
  /** Derived atomic view of managed tables/i18n schema metadata from `contentState`. */
  readonly contentMeta: Observable<ContentMeta>;
  /** Derived atomic view of saved project table & i18n runtime snapshot from `contentState`. */
  readonly contentSnapshot: Observable<EditorContentSnapshot>;
  /** Deferred reload flag when the host requested `"reload"` while a view holds an active local draft. */
  readonly pendingReload = this.reloadGate.pendingReload;
  /** Latest LSP code reference snapshot served by `/_editor/lsp`. */
  readonly codeRefSnapshot = new Store<{ readonly current: TsCodeRefSnapshot | null }>({
    current: null,
  });
  /** Precise table/catalog cell focus target triggered by Problems / Find Usages navigation. */
  readonly focusedCell = new Store<{ readonly current: CellFocusTarget | null }>({
    current: null,
  });
  /** Asset selection target triggered by Code -> Visual navigation. */
  readonly focusedAsset = new Store<{
    readonly current: { readonly file: string; readonly seq: number } | null;
  }>({ current: null });
  private nextFocusSeq = 0;
  private navigationRecorder: EditorNavigationRecorder | null = null;
  private cachedAllDataKinds: {
    readonly meta: ContentMeta;
    readonly kinds: readonly DataKind[];
  } | null = null;
  private cachedContentRefs: {
    readonly documents: DocumentSet;
    readonly data: ReadonlyMap<string, DataRoot>;
    readonly snapshot: TsCodeRefSnapshot | null;
    readonly meta: ContentMeta;
    readonly value: ContentReferencesState;
  } | null = null;
  readonly notices = createNotices();
  /** Explicit diagnostics from broken or invalid project-level editor plugins. */
  readonly pluginDiagnostics = new Store<{ readonly list: readonly Problem[] }>({ list: [] });
  /** Unified background task status store (system syncs, builds, session, services, and jobs). */
  readonly tasks = new TasksStore();
  /** Where the panels are. */
  readonly workspace: Workspace;
  private readonly resolved = new Map<
    string,
    {
      readonly documents: DocumentSet;
      readonly registry: ComponentRegistry;
      readonly document: ResolvedDocument;
    }
  >();
  /** What was selected in files that were open before. */
  private readonly selections = new Map<string, readonly string[]>();
  private readonly historyApplied = new Map<number, boolean>();
  private historySeeded = false;
  private opened: {
    readonly registry: ComponentRegistry;
    readonly documents: unknown;
    readonly file: string | null;
    readonly running: ResolvedDocument | null;
    readonly pose: PoseValues;
    readonly value: OpenDocument;
  } | null = null;

  constructor(private readonly parts: EditorServiceParts) {
    this.contentSync = new ContentStateSync(
      () => this.service.get("/api/content/state"),
      (error) => this.report(error),
      {
        buildId: parts.buildId,
        onBuildMismatch: () => this.requestReload(),
      },
    );
    this.contentState = this.contentSync.state;
    this.contentMeta = this.contentSync.meta;
    this.contentSnapshot = this.contentSync.snapshot;
    this.workspace = new Workspace(this, `takten-editor.layout.${parts.project.name}`);
    const restoredTabs = readStoredOpenTabs(parts.project.name);
    if (restoredTabs.length > 0) {
      this.ui.set({ openTabs: restoredTabs });
    }
    this.syncOpenDocuments();
  }

  get connection(): SessionClient {
    return this.parts.connection;
  }

  get project(): EditableProject {
    return this.parts.project;
  }

  get service(): ServiceClient {
    return this.parts.service;
  }

  get registry(): ComponentRegistry {
    return editingRegistry(this.project.registry, this.connection.state.data, this.allDataKinds);
  }

  /** Whether the project registers this editing command (built-in or shipped by an enabled feature). */
  hasCommand(name: string): boolean {
    return this.parts.project.commands.has(name);
  }

  panel(
    panel: Panel,
    owner = "editor",
  ): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
    if (!isNonEmptyString(panel?.id)) {
      return registrationFail("panel", owner, "panel.id must be a non-empty string");
    }
    if (!isNonEmptyString(panel.title)) {
      return registrationFail("panel", owner, `panel "${panel.id}" requires a non-empty title`);
    }
    if (!PANEL_AREAS.has(panel.area)) {
      return registrationFail(
        "panel",
        owner,
        `panel "${panel.id}" has invalid area "${String(panel.area)}"`,
      );
    }
    if (typeof panel.render !== "function") {
      return registrationFail(
        "panel",
        owner,
        `panel "${panel.id}" requires a render component function`,
      );
    }
    return Effect.gen({ self: this }, function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => this.syncPanels()));
      yield* this.panelRegistry.add(panel.id, panel, owner);
      this.syncPanels();
    });
  }

  componentCard(
    card: ComponentCard,
    owner = "editor",
  ): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
    if (!isNonEmptyString(card?.component)) {
      return registrationFail("componentCard", owner, "card.component must be a non-empty string");
    }
    if (typeof card.render !== "function") {
      return registrationFail(
        "componentCard",
        owner,
        `componentCard "${card.component}" requires a render component function`,
      );
    }
    return Effect.gen({ self: this }, function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => this.syncCards()));
      yield* this.cardRegistry.add(card.component, card, owner);
      this.syncCards();
    });
  }

  /** Registers a custom inspector renderer for documents, tables, data files, or assets. */
  documentInspector(
    inspector: DocumentInspector,
    owner = "editor",
  ): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
    if (!isNonEmptyString(inspector?.id)) {
      return registrationFail(
        "documentInspector",
        owner,
        "inspector.id must be a non-empty string",
      );
    }
    if (inspector.target !== undefined && !INSPECTOR_TARGETS.has(inspector.target)) {
      return registrationFail(
        "documentInspector",
        owner,
        `inspector "${inspector.id}" has invalid target "${String(inspector.target)}"`,
      );
    }
    if (inspector.order !== undefined && !Number.isFinite(inspector.order)) {
      return registrationFail(
        "documentInspector",
        owner,
        `inspector "${inspector.id}" order must be a finite number`,
      );
    }
    if (typeof inspector.matches !== "function") {
      return registrationFail(
        "documentInspector",
        owner,
        `inspector "${inspector.id}" requires a matches() predicate`,
      );
    }
    if (typeof inspector.render !== "function") {
      return registrationFail(
        "documentInspector",
        owner,
        `inspector "${inspector.id}" requires a render component function`,
      );
    }
    return Effect.gen({ self: this }, function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => this.syncDocumentInspectors()));
      yield* this.documentInspectorRegistry.add(inspector.id, inspector, owner);
      this.syncDocumentInspectors();
    });
  }

  fileKind(
    kind: FileKind,
    owner = "editor",
  ): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
    const validPattern =
      (typeof kind?.files === "string" && kind.files.length > 0) || kind?.files instanceof RegExp;
    if (!validPattern) {
      return registrationFail(
        "fileKind",
        owner,
        "kind.files must be a non-empty suffix string or RegExp",
      );
    }
    if (!isNonEmptyString(kind.title)) {
      return registrationFail("fileKind", owner, "kind.title must be a non-empty string");
    }
    return Effect.gen({ self: this }, function* () {
      const sync = () =>
        this.extensions.set({
          fileKinds: this.fileKindRegistry.entries().map(([, value]) => value),
        });
      yield* Effect.addFinalizer(() => Effect.sync(sync));
      // Path-specific matchers can share a suffix. A format-wide registration owns it.
      const key = kind.matches ? ++this.nextEntryId : String(kind.files);
      yield* this.fileKindRegistry.add(key, kind, owner);
      const templates = kind.create?.templates ?? [];
      for (const template of templates) {
        const which = templates.length > 1 ? template.title : null;
        yield* this.action(
          {
            id: `new.${kind.files}.${template.title}`,
            title: t.files.create(kind.title, which),
            icon: "plus",
            onlyFound: kind.asset === undefined,
            run: () => createFile(this, kind, template),
          },
          owner,
        );
      }
      sync();
    });
  }

  dataFiles(files: DataFiles, owner = "editor"): Effect.Effect<void, never, Scope.Scope> {
    return this.addEntry("dataFiles", this.dataFilesRegistry, files, owner);
  }

  action(
    action: Action,
    owner = "editor",
  ): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
    if (!isNonEmptyString(action?.id)) {
      return registrationFail("action", owner, "action.id must be a non-empty string");
    }
    if (typeof action.run !== "function") {
      return registrationFail("action", owner, `action "${action.id}" requires a run() function`);
    }
    return Effect.gen({ self: this }, function* () {
      if (this.actionRegistry.has(action.id)) {
        return yield* this.actionRegistry.add(action.id, action, owner);
      }
      const shortcutKey =
        action.shortcut === undefined ? undefined : `${action.tool ?? ""}\0${action.shortcut}`;
      if (shortcutKey !== undefined && this.shortcutRegistry.has(shortcutKey)) {
        return yield* this.shortcutRegistry.add(shortcutKey, action, owner);
      }
      yield* Effect.addFinalizer(() => Effect.sync(() => this.syncActions()));
      yield* this.actionRegistry.add(action.id, action, owner);
      if (shortcutKey !== undefined) {
        yield* this.shortcutRegistry.add(shortcutKey, action, owner);
      }
      this.syncActions();
    });
  }

  /** What is missing before the action can be used; null if it can be used now. */
  blocked(action: Action): string | null {
    if (action.tool !== undefined && action.tool !== this.activeTool?.id) return t.blocked.tool;
    return action.blocked?.() ?? null;
  }

  /** Runs an action that is not blocked, and tells the user if it fails. */
  perform(action: Action): void {
    void this.attempt(Promise.resolve().then(() => action.run()));
  }

  /** Adds a tool to the bar of the viewport; its shortcut also becomes an action. */
  viewportTool(
    tool: ViewportTool,
    owner = "editor",
  ): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
    if (!isNonEmptyString(tool?.id)) {
      return registrationFail("viewportTool", owner, "tool.id must be a non-empty string");
    }
    if (!isNonEmptyString(tool.title)) {
      return registrationFail(
        "viewportTool",
        owner,
        `viewportTool "${tool.id}" requires a non-empty title`,
      );
    }
    if (typeof tool.create !== "function") {
      return registrationFail(
        "viewportTool",
        owner,
        `viewportTool "${tool.id}" requires a create() function`,
      );
    }
    return Effect.gen({ self: this }, function* () {
      yield* this.action(
        {
          id: `tool.${tool.id}`,
          title: t.viewport.tool(tool.title),
          icon: tool.icon,
          onlyFound: true,
          ...(tool.shortcut !== undefined && { shortcut: tool.shortcut }),
          blocked: () => (this.usableTools().includes(tool) ? null : t.blocked.tool),
          run: () => this.viewport.set({ tool: tool.id }),
        },
        owner,
      );
      yield* this.addEntry("tools", this.toolRegistry, tool, owner);
    });
  }

  /** The tools that can be used with what is selected now. */
  usableTools(): readonly ViewportTool[] {
    const { selected } = this;
    return this.extensions.state.tools.filter(
      ({ when }) =>
        when === undefined ||
        (selected.length > 0 && selected.every(({ components }) => when in components)),
    );
  }

  /** The chosen tool, or the first one while that cannot be used. */
  get activeTool(): ViewportTool | undefined {
    const tools = this.usableTools();
    return tools.find(({ id }) => id === this.viewport.state.tool) ?? tools[0];
  }

  /** The selected entities of the open document, with their final components. */
  get selected(): readonly ResolvedEntity[] {
    const open = this.document;
    if (open.kind !== "ok") return [];
    return this.ui.state.selection.flatMap((id) => open.resolved.entities.get(id) ?? []);
  }

  viewportHandles(
    handles: ViewportHandles,
    owner = "editor",
  ): Effect.Effect<void, never, Scope.Scope> {
    return this.addEntry("handles", this.handlesRegistry, handles, owner);
  }

  /** One project policy owns the 3D edit viewport's display translations. */
  viewportOffsets3D(
    apply: ViewportOffsets3D,
    owner = "editor",
  ): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
    if (typeof apply !== "function")
      return registrationFail("viewportOffsets3D", owner, "expected a synchronous function");
    return Effect.gen({ self: this }, function* () {
      const registry = (this.offsetsRegistry ??= new ScopedRegistry("3D viewport offsets"));
      const sync = () => this.extensions.set({ offsets3D: registry.get("viewport") });
      yield* Effect.addFinalizer(() => Effect.sync(sync));
      yield* registry.add("viewport", { owner, apply }, owner);
      sync();
    });
  }

  /** If an entity has several of these components, the one that was added first counts. */
  entityBounds(bounds: EntityBounds, owner = "editor"): Effect.Effect<void, never, Scope.Scope> {
    return this.addEntry("bounds", this.boundsRegistry, bounds, owner);
  }

  entityOutline(outline: EntityOutline, owner = "editor"): Effect.Effect<void, never, Scope.Scope> {
    return this.addEntry("outlines", this.outlinesRegistry, outline, owner);
  }

  /** If several fit an entity, the one that was added last counts: a game knows its own entities best. */
  entityIcon(icon: EntityIcon, owner = "editor"): Effect.Effect<void, never, Scope.Scope> {
    return this.addEntry("icons", this.iconsRegistry, icon, owner);
  }

  /** Why a field of an entity can't be changed now, from the field controls; null while it can. */
  lockOf(entity: string, component: string, field: string): string | null {
    for (const control of this.extensions.state.fieldControls) {
      const reason = control.locked?.(entity, component, field) ?? null;
      if (reason !== null) return reason;
    }
    return null;
  }

  fieldControl(control: FieldControl, owner = "editor"): Effect.Effect<void, never, Scope.Scope> {
    return this.addEntry("fieldControls", this.fieldControlsRegistry, control, owner);
  }

  listItems(names: ItemNames, owner = "editor"): Effect.Effect<void, never, Scope.Scope> {
    return this.addEntry("itemNames", this.itemNamesRegistry, names, owner);
  }

  /** Registers a pluggable source-writeback adapter for live UI Inspector style overrides. */
  uiWriteback(
    adapter: UiStyleWritebackAdapter,
    owner = "editor",
  ): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
    if (!isNonEmptyString(adapter?.id)) {
      return registrationFail("uiWriteback", owner, "adapter.id must be a non-empty string");
    }
    if (!isNonEmptyString(adapter.title)) {
      return registrationFail(
        "uiWriteback",
        owner,
        `uiWriteback "${adapter.id}" requires a non-empty title`,
      );
    }
    if (
      adapter.order !== undefined &&
      (typeof adapter.order !== "number" || !Number.isFinite(adapter.order))
    ) {
      return registrationFail(
        "uiWriteback",
        owner,
        `uiWriteback "${adapter.id}" order must be a finite number`,
      );
    }
    if (typeof adapter.canWriteBack !== "function") {
      return registrationFail(
        "uiWriteback",
        owner,
        `uiWriteback "${adapter.id}" requires a canWriteBack() function`,
      );
    }
    if (typeof adapter.writeBack !== "function") {
      return registrationFail(
        "uiWriteback",
        owner,
        `uiWriteback "${adapter.id}" requires a writeBack() function`,
      );
    }
    return Effect.gen({ self: this }, function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => this.syncUiWritebacks()));
      yield* this.uiWritebacksRegistry.add(adapter.id, adapter, owner);
      this.syncUiWritebacks();
    });
  }

  itemNames(component: string, field: string, of: ComponentMap): readonly ItemName[] | null {
    const known = this.extensions.state.itemNames.find(
      (names) => names.component === component && names.field === field,
    );
    return known?.names(of) ?? null;
  }

  /** What it is, for lists and the canvas. */
  iconOf(components: ComponentMap, hasChildren = false): IconSource {
    return iconOf(this.extensions.state.icons, components, hasChildren);
  }

  /** The one of entities that have it with its defaults. */
  iconOfComponent({ name, fields }: ComponentType): IconSource {
    const defaults = Object.fromEntries([...fields].map(([field, type]) => [field, type.default]));
    return iconFor(this.extensions.state.icons, { [name]: defaults }) ?? "components";
  }

  /** Computed once per version of the documents. */
  get document(): OpenDocument {
    const { documents } = this.connection.state;
    const pose = this.activePose ? this.pose.state.values : NO_VALUES;
    const { file } = this.ui.state;
    const running = this.running.state.resolved;
    const { opened } = this;
    const registry = this.registry;
    if (
      opened &&
      opened.documents === documents &&
      opened.registry === registry &&
      opened.file === file &&
      opened.running === running &&
      opened.pose === pose
    ) {
      return opened.value;
    }
    const now = this.resolve(file, running);
    const value = now.kind === "ok" ? { ...now, resolved: withPose(now.resolved, pose) } : now;
    this.opened = { documents, registry, file, running, pose, value };
    return value;
  }

  /** Shows something else than the document, or the document again. A new object for every moment of an animation. */
  showPose(pose: Pose | null): void {
    this.pose.set(pose ? { wanted: pose } : { wanted: null, shown: null, values: NO_VALUES });
  }

  /** The pose that the values on the screen are from; null if it could not be shown. */
  get activePose(): Pose | null {
    return this.ifOpen(this.pose.state.shown);
  }

  get wantedPose(): Pose | null {
    return this.ifOpen(this.pose.state.wanted);
  }

  private ifOpen(pose: Pose | null): Pose | null {
    return pose?.file === this.ui.state.file && !this.running.state.resolved ? pose : null;
  }

  /**
   * The document with its prefabs expanded as it is edited, whether or not the game runs. Entities that did not
   * change are the same objects as before. Throws if prefabs contain each other.
   */
  sourceDocument(file: string): ResolvedDocument {
    const { documents } = this.connection.state;
    const last = this.resolved.get(file);
    const registry = this.registry;
    if (last?.documents === documents && last.registry === registry) return last.document;
    const document = resolveDocument(documents, registry, file, last?.document);
    this.resolved.set(file, { documents, document, registry });
    return document;
  }

  /** What is wrong with the document and the prefabs it uses. */
  problemsOf(file: string): readonly Problem[] {
    try {
      return this.sourceDocument(file).diagnostics;
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      return error.issues.map((issue) => ({ ...issue, severity: "error" }));
    }
  }

  /** What the interface calls an entity of a file, which may be gone by now. */
  nameOf(file: string, entity: string): string {
    if (!this.connection.state.documents.has(file)) return entity;
    try {
      return entityName(this.sourceDocument(file), entity);
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      return entity;
    }
  }

  /** Like `sourceDocument`, but throws a `DocumentError` if the game could not use it. */
  validDocument(file: string): ResolvedDocument {
    const errors = this.problemsOf(file).filter(({ severity }) => severity === "error");
    if (errors.length > 0) throw new DocumentError({ issues: errors });
    return this.sourceDocument(file);
  }

  kindOf(file: string): FileKind | undefined {
    return this.extensions.state.fileKinds.find((kind) => isOfKind(kind, file, this));
  }

  /** Returns matching custom document/asset inspectors for `file`, sorted by priority. */
  documentInspectorsFor(
    file: string,
    target: "asset" | "view",
    isFolder = false,
  ): readonly DocumentInspector[] {
    const inspectors = this.extensions.state.documentInspectors ?? [];
    const matching = inspectors.filter((inspector) => {
      const mode = inspector.target ?? "asset";
      if (mode !== target && mode !== "both") return false;
      try {
        return inspector.matches(file, this, isFolder);
      } catch (error) {
        log.error("Document inspector {id} matches() threw: {error}", {
          id: inspector.id,
          error,
        });
        return false;
      }
    });
    return matching.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }

  /** Returns the winning custom center-view inspector for `file`, if any. */
  viewInspectorFor(file: string): DocumentInspector | undefined {
    const matching = this.documentInspectorsFor(file, "view", false);
    return matching.at(-1);
  }

  /** Replaces the list of explicit project-plugin diagnostics surfaced in the Problems panel. */
  setPluginDiagnostics(list: readonly Problem[]): void {
    this.pluginDiagnostics.set({ list });
  }

  /** Project `dataKinds` merged with client-side kinds derived from `/api/content/meta`. */
  get allDataKinds(): readonly DataKind[] {
    const meta = this.contentMeta.state;
    if (this.cachedAllDataKinds?.meta === meta) return this.cachedAllDataKinds.kinds;
    const derived = deriveContentDataKinds(meta);
    const kinds =
      derived.length === 0 ? this.project.dataKinds : [...this.project.dataKinds, ...derived];
    this.cachedAllDataKinds = { meta, kinds };
    return kinds;
  }

  dataKindOf(file: string): DataKind | undefined {
    return findDataKind(this.allDataKinds, file);
  }

  setNavigationRecorder(recorder: EditorNavigationRecorder | null): void {
    this.navigationRecorder = recorder;
  }

  private canPreviewModel(file: string) {
    if (this.kindOf(file)?.asset !== "model3d" || !this.registry.get("Model3D")) return false;
    const path = this.assetPathOf(file);
    return path !== null && this.connection.state.assets.includes(path);
  }

  /** Whether it exists and something can show it. */
  canOpen(file: string): boolean {
    const { documents, data } = this.connection.state;
    return (
      documents.has(file) ||
      this.canPreviewModel(file) ||
      (data.has(file) &&
        (this.kindOf(file)?.view !== undefined || this.viewInspectorFor(file) !== undefined))
    );
  }

  open(file: string, options?: { readonly recordHistory?: boolean }): void {
    if (
      documentKind(file) === null &&
      !this.canPreviewModel(file) &&
      !this.kindOf(file)?.view &&
      !this.viewInspectorFor(file)
    ) {
      throw new Error(`[editor] nothing shows files like ${file}`);
    }
    setUiPreviewWorkspaceActive(false);
    const before = this.ui.state;
    const nextTabs = before.openTabs.includes(file) ? before.openTabs : [...before.openTabs, file];
    const nextRecent = [file, ...before.recentFiles.filter((other) => other !== file)].slice(
      0,
      MAX_RECENT_VISUAL_FILES,
    );
    const origin: EditorNavigationOrigin = {
      file: before.file,
      selection: before.selection,
      focus: before.focus,
    };
    if (file === before.file) {
      if (!arraysEqual(nextTabs, before.openTabs) || !arraysEqual(nextRecent, before.recentFiles)) {
        this.ui.set({ openTabs: nextTabs, recentFiles: nextRecent });
        if (!arraysEqual(nextTabs, before.openTabs)) {
          writeStoredOpenTabs(this.parts.project.name, nextTabs);
        }
      }
      if (options?.recordHistory !== false) {
        this.navigationRecorder?.onVisualOpen(
          file,
          before.selection.length > 0
            ? {
                kind: "entities",
                entities: before.selection,
                ...(before.focus !== null ? { focus: before.focus } : {}),
              }
            : { kind: "none" },
          "file-switch",
          origin,
        );
      }
      return;
    }
    if (before.file !== null) this.selections.set(before.file, before.selection);
    this.ui.set({
      file,
      openTabs: nextTabs,
      recentFiles: nextRecent,
      selection: [],
      focus: null,
      renaming: null,
    });
    if (!arraysEqual(nextTabs, before.openTabs)) {
      writeStoredOpenTabs(this.parts.project.name, nextTabs);
    }
    const now = this.document;
    if (now.kind === "ok") {
      const { entities, root } = now.resolved;
      // Who opens a prefab wants to see what it is made of.
      const selection = this.selections.get(file) ?? (root === null ? [] : [root]);
      this.select(selection.filter((id) => entities.has(id)));
    }
    if (options?.recordHistory !== false) {
      this.navigationRecorder?.onVisualOpen(file, { kind: "none" }, "file-switch", origin);
    }
  }

  /** Opens `path` as a visual document tab without duplicating existing tabs. */
  openTab(
    path: string,
    options?: { readonly activate?: boolean; readonly recordHistory?: boolean },
  ): void {
    if (
      documentKind(path) === null &&
      !this.canPreviewModel(path) &&
      !this.kindOf(path)?.view &&
      !this.viewInspectorFor(path)
    ) {
      throw new Error(`[editor] nothing shows files like ${path}`);
    }
    if (options?.activate === false) {
      const { openTabs } = this.ui.state;
      if (openTabs.includes(path)) return;
      const nextTabs = [...openTabs, path];
      this.ui.set({ openTabs: nextTabs });
      writeStoredOpenTabs(this.parts.project.name, nextTabs);
      return;
    }
    this.open(path, options);
  }

  /** Closes `path` in `openTabs`; if active, switches to a neighbor tab or clears `file`. */
  closeTab(path: string): void {
    const { openTabs, file, selection } = this.ui.state;
    const idx = openTabs.indexOf(path);
    if (idx < 0) return;
    const nextTabs = openTabs.filter((tab) => tab !== path);
    if (file !== path) {
      this.ui.set({ openTabs: nextTabs });
      writeStoredOpenTabs(this.parts.project.name, nextTabs);
      return;
    }
    this.selections.set(path, selection);
    const neighbor = nextTabs[Math.min(idx, nextTabs.length - 1)] ?? null;
    if (neighbor !== null) {
      this.ui.set({ openTabs: nextTabs });
      writeStoredOpenTabs(this.parts.project.name, nextTabs);
      this.open(neighbor);
      return;
    }
    this.ui.set({
      openTabs: [],
      file: null,
      selection: [],
      focus: null,
      renaming: null,
    });
    writeStoredOpenTabs(this.parts.project.name, []);
  }

  /** Closes all visual tabs except `path` and ensures `path` is active. */
  closeOtherTabs(path: string): void {
    const { openTabs, file } = this.ui.state;
    if (!openTabs.includes(path)) return;
    const nextTabs = [path];
    if (!arraysEqual(openTabs, nextTabs)) {
      this.ui.set({ openTabs: nextTabs });
      writeStoredOpenTabs(this.parts.project.name, nextTabs);
    }
    if (file !== path) this.open(path);
  }

  /** Closes all visual tabs to the right of `path`; selects `path` if the active tab was closed. */
  closeTabsToRight(path: string): void {
    const { openTabs, file } = this.ui.state;
    const idx = openTabs.indexOf(path);
    if (idx < 0 || idx === openTabs.length - 1) return;
    const nextTabs = openTabs.slice(0, idx + 1);
    this.ui.set({ openTabs: nextTabs });
    writeStoredOpenTabs(this.parts.project.name, nextTabs);
    if (file !== null && !nextTabs.includes(file)) {
      this.open(path);
    }
  }

  /** Reorders a visual tab inside `openTabs` from `fromIndex` to `toIndex`. */
  reorderTab(fromIndex: number, toIndex: number): void {
    const { openTabs } = this.ui.state;
    if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) return;
    if (
      fromIndex < 0 ||
      fromIndex >= openTabs.length ||
      toIndex < 0 ||
      toIndex >= openTabs.length
    ) {
      return;
    }
    if (fromIndex === toIndex) return;
    const nextTabs = [...openTabs];
    const [moved] = nextTabs.splice(fromIndex, 1);
    nextTabs.splice(toIndex, 0, moved!);
    this.ui.set({ openTabs: nextTabs });
    writeStoredOpenTabs(this.parts.project.name, nextTabs);
  }

  /**
   * Reconciles `openTabs`, `file`, and `recentFiles` against live session `documents`/`data` and
   * applied/undone file-move history entries so deleted or renamed documents stay consistent.
   */
  syncOpenDocuments(): void {
    const { connection, documents, data, history } = this.connection.state;
    const appliedMoves: FileMove[] = [];
    const undoneItems: Array<(typeof history)[number]> = [];
    const seenHistoryIds = new Set<number>();
    for (const item of history) {
      seenHistoryIds.add(item.id);
      const prevApplied = this.historyApplied.get(item.id);
      if (prevApplied === undefined) {
        if (this.historySeeded && item.applied && item.moves.length > 0) {
          appliedMoves.push(...item.moves);
        }
        this.historyApplied.set(item.id, item.applied);
      } else if (prevApplied !== item.applied) {
        if (item.moves.length > 0) {
          if (item.applied) {
            appliedMoves.push(...item.moves);
          } else {
            undoneItems.push(item);
          }
        }
        this.historyApplied.set(item.id, item.applied);
      }
    }
    const collectedMoves: FileMove[] = [];
    // Replay undone renames in reverse chronological order (newest-first) so chained undos resolve to their original paths.
    for (let i = undoneItems.length - 1; i >= 0; i--) {
      const { moves } = undoneItems[i]!;
      for (let j = moves.length - 1; j >= 0; j--) {
        const { from, to } = moves[j]!;
        collectedMoves.push({ from: to, to: from });
      }
    }
    collectedMoves.push(...appliedMoves);
    for (const id of this.historyApplied.keys()) {
      if (!seenHistoryIds.has(id)) this.historyApplied.delete(id);
    }
    if (connection === "open") {
      this.historySeeded = true;
    }

    const before = this.ui.state;
    let nextFile = before.file;
    let nextTabs = before.openTabs;
    let nextRecent = before.recentFiles;

    if (collectedMoves.length > 0) {
      if (nextFile !== null) {
        nextFile = rewriteMovedPath(nextFile, collectedMoves);
      }
      nextTabs = deduplicatePaths(nextTabs.map((tab) => rewriteMovedPath(tab, collectedMoves)));
      nextRecent = deduplicatePaths(
        nextRecent.map((recent) => rewriteMovedPath(recent, collectedMoves)),
      ).slice(0, MAX_RECENT_VISUAL_FILES);

      const movedSelections: Array<[string, readonly string[]]> = [];
      for (const [selFile, ids] of this.selections) {
        const renamed = rewriteMovedPath(selFile, collectedMoves);
        if (renamed !== selFile) {
          this.selections.delete(selFile);
          movedSelections.push([renamed, ids]);
        }
      }
      for (const [renamed, ids] of movedSelections) {
        this.selections.set(renamed, ids);
      }
    }

    if (connection !== "open") {
      if (
        nextFile !== before.file ||
        !arraysEqual(nextTabs, before.openTabs) ||
        !arraysEqual(nextRecent, before.recentFiles)
      ) {
        this.ui.set({ file: nextFile, openTabs: nextTabs, recentFiles: nextRecent });
        writeStoredOpenTabs(this.parts.project.name, nextTabs);
      }
      return;
    }

    const hasFileKinds = this.extensions.state.fileKinds.length > 0;
    const isValidOpenDoc = (path: string) =>
      hasFileKinds ? this.canOpen(path) : documents.has(path) || data.has(path);
    const prevIndex = nextFile !== null ? nextTabs.indexOf(nextFile) : -1;
    const withActive =
      nextFile !== null && isValidOpenDoc(nextFile) && !nextTabs.includes(nextFile)
        ? [...nextTabs, nextFile]
        : nextTabs;
    const prunedTabs = deduplicatePaths(withActive.filter(isValidOpenDoc));
    const prunedRecent = deduplicatePaths(nextRecent.filter(isValidOpenDoc)).slice(
      0,
      MAX_RECENT_VISUAL_FILES,
    );

    if (nextFile !== null && !isValidOpenDoc(nextFile)) {
      const fallbackIdx = prevIndex >= 0 ? Math.min(prevIndex, prunedTabs.length - 1) : 0;
      const neighborAtIdx = prunedTabs[fallbackIdx];
      const neighbor =
        neighborAtIdx !== undefined && this.canOpen(neighborAtIdx)
          ? neighborAtIdx
          : (prunedTabs.find((path) => this.canOpen(path)) ?? null);
      this.ui.set({
        openTabs: prunedTabs,
        recentFiles: prunedRecent,
        ...(neighbor === null ? { file: null, selection: [], focus: null, renaming: null } : {}),
      });
      writeStoredOpenTabs(this.parts.project.name, prunedTabs);
      if (neighbor !== null) {
        this.open(neighbor, { recordHistory: false });
      }
      return;
    }

    if (
      nextFile !== before.file ||
      !arraysEqual(prunedTabs, before.openTabs) ||
      !arraysEqual(prunedRecent, before.recentFiles)
    ) {
      this.ui.set({
        file: nextFile,
        openTabs: prunedTabs,
        recentFiles: prunedRecent,
      });
      if (!arraysEqual(prunedTabs, before.openTabs)) {
        writeStoredOpenTabs(this.parts.project.name, prunedTabs);
      }
    }
  }

  /**
   * Opens a file and selects what something else led to: a problem, a step of the history, a search result. A filter
   * from before could hide just that.
   */
  goTo(
    file: string,
    entities: readonly string[],
    focus: UiState["focus"] = null,
    options?: { readonly recordHistory?: boolean },
  ): void {
    const before = this.ui.state;
    const origin: EditorNavigationOrigin = {
      file: before.file,
      selection: before.selection,
      focus: before.focus,
    };
    this.open(file, { recordHistory: false });
    this.ui.set({ propertySearch: "" });
    const doc = this.document;
    const validEntities =
      doc.kind === "ok" ? entities.filter((id) => doc.resolved.entities.has(id)) : entities;
    this.select(validEntities, focus);
    this.view.state.current?.revealSelection();
    if (options?.recordHistory !== false) {
      this.navigationRecorder?.onVisualOpen(
        file,
        {
          kind: "entities",
          entities: validEntities,
          ...(focus !== null ? { focus } : {}),
        },
        "explicit-jump",
        origin,
      );
    }
  }

  /** Opens a table or i18n catalog file and focuses an optional row/key and optional column cell. */
  focusCell(
    file: string,
    rowId?: string,
    column?: string,
    options?: { readonly recordHistory?: boolean },
  ): void {
    const before = this.ui.state;
    const origin: EditorNavigationOrigin = {
      file: before.file,
      selection: before.selection,
      focus: before.focus,
    };
    if (this.canOpen(file)) this.open(file, { recordHistory: false });
    const seq = ++this.nextFocusSeq;
    this.focusedCell.set({
      current: {
        file,
        ...(rowId !== undefined ? { rowId } : {}),
        ...(column !== undefined ? { column } : {}),
        seq,
      },
    });
    if (options?.recordHistory !== false) {
      this.navigationRecorder?.onVisualOpen(
        file,
        {
          kind: "cell",
          ...(rowId !== undefined ? { rowId } : {}),
          ...(column !== undefined ? { column } : {}),
        },
        "explicit-jump",
        origin,
      );
    }
  }

  /** Opens the Assets panel and focuses a project asset file. */
  focusAsset(file: string, options?: { readonly recordHistory?: boolean }): void {
    const before = this.ui.state;
    const origin: EditorNavigationOrigin = {
      file: before.file,
      selection: before.selection,
      focus: before.focus,
    };
    this.showPanel("assets");
    this.focusedAsset.set({
      current: { file, seq: ++this.nextFocusSeq },
    });
    if (options?.recordHistory !== false) {
      this.navigationRecorder?.onVisualAssetFocus(file, origin);
    }
  }

  /** Aggregated content references across live session documents, data files, and LSP code sites. */
  getContentReferences(): ContentReferencesState {
    const { documents, data } = this.connection.state;
    const snapshot = this.codeRefSnapshot.state.current;
    const meta = this.contentMeta.state;
    const cached = this.cachedContentRefs;
    if (
      cached &&
      cached.documents === documents &&
      cached.data === data &&
      cached.snapshot === snapshot &&
      cached.meta === meta
    ) {
      return cached.value;
    }
    const value = computeContentReferencesState({
      documents,
      data,
      registry: this.registry,
      dataKinds: this.allDataKinds,
      snapshot,
      extraTableNames: meta.tables.map((table) => table.name),
    });
    this.cachedContentRefs = { documents, data, snapshot, meta, value };
    return value;
  }

  /** Returns live usage summary for a single table row or message key. */
  getTargetUsage(target: ContentTarget): ContentTargetUsage {
    return this.getContentReferences().get(target);
  }

  /** Returns live code usage summary for a single table column. */
  getColumnUsage(table: string, column: string): TableColumnUsage {
    return this.getContentReferences().getColumn(table, column);
  }

  /** Opens the Find Usages dialog for a table row or message key. */
  openTargetUsages(target: ContentTarget, label?: string): void {
    openTargetUsagesState(this.codeRefSnapshot.state.current?.revision ?? 0, target, label);
  }

  /** Opens the Find Usages dialog for a table column's code references. */
  openColumnUsages(table: string, column: string, label?: string): void {
    openColumnUsagesState(this.codeRefSnapshot.state.current?.revision ?? 0, table, column, label);
  }

  registerLocalDraftGuard(guard: () => boolean): () => void {
    return this.reloadGate.registerGuard(guard);
  }

  hasActiveLocalDraft(): boolean {
    return this.reloadGate.hasActiveDraft();
  }

  notifyLocalDraftChanged(): void {
    this.reloadGate.notifyChanged();
  }

  setReloadHandler(handler: () => void): void {
    this.reloadGate.setHandler(handler);
  }

  requestReload(): void {
    this.reloadGate.requestReload();
  }

  reloadNow(): void {
    this.reloadGate.reloadNow();
  }

  requireContent(): VerifiedContent {
    return this.contentSync.requireContent();
  }

  requireContentSnapshot(): EditorContentSnapshot {
    return this.contentSync.requireSnapshot();
  }

  async refreshContentState(): Promise<void> {
    await this.contentSync.refresh();
  }

  select(selection: readonly string[], focus: UiState["focus"] = null): void {
    this.ui.set({ selection: [...new Set(selection)], focus });
    // A tool that was put away because it did not fit must not be back with the next thing that is selected.
    const { tool } = this.viewport.state;
    if (!this.usableTools().some(({ id }) => id === tool)) this.viewport.set({ tool: "select" });
  }

  /** Brings a panel to the front, wherever the user has put it. */
  showPanel(id: string): void {
    this.workspace.show(id);
  }

  /** What components and the game call a file of the project; null if it is not in the assets folder. */
  assetPathOf(file: string): string | null {
    const { assetsFolder } = this.project;
    return file.startsWith(assetsFolder) ? file.slice(assetsFolder.length) : null;
  }

  /** The file of the project behind the name that components use, as commands and `open` take it. */
  assetFileOf(path: string): string {
    return this.project.assetsFolder + path;
  }

  /** For an `<img>`: the address of a file of the assets folder, by the name documents use. */
  assetUrl(path: string): string {
    return assetPreviewUrl(path);
  }

  /** Runs one command as its own undo step. False when it was refused, which the user has been told. */
  async run(name: string, input: CommandCall["input"]): Promise<boolean> {
    return this.runAll(name, [{ name, input }]);
  }

  /** Several commands as one undo step. While a pose shows, they go where its values are from. */
  async runAll(
    label: string,
    commands: readonly CommandCall[],
    expectedRevision?: string,
  ): Promise<boolean> {
    return this.sendAll(label, this.activePose?.rewrite(commands) ?? commands, expectedRevision);
  }

  /** For something that goes through many values before it is done, as one undo step. Finish it with `commit`. */
  drag(label: string): Drag {
    const drag = this.connection.drag(label);
    // Where it began, even if the animation goes on meanwhile.
    const pose = this.activePose;
    if (!pose) return drag;
    return {
      update: (commands) => drag.update(pose.rewrite(commands)),
      commit: () => drag.commit(),
      bail: () => drag.bail(),
    };
  }

  /** Always targets the documents. A pending revision can resolve to null to cancel a reserved edit. */
  async sendAll(
    label: string,
    commands: readonly CommandCall[],
    expectedRevision?: string | Promise<string | null>,
  ): Promise<boolean> {
    const [only] = commands;
    if (!only) return true;
    if (expectedRevision !== undefined) {
      const json = Schema.decodeUnknownSync(Schema.Json);
      const edit = (revision: string) => ({
        type: "edit" as const,
        label,
        expectedRevision: revision,
        commands: commands.map(({ name, input }) => ({ name, input: json(input) })),
      });
      if (typeof expectedRevision === "string")
        return this.attempt(this.connection.request(edit(expectedRevision)));
      const cancelled = new Error("Edit cancelled");
      const work = this.connection.requestOrdered(async () => {
        const revision = await expectedRevision;
        if (revision === null) throw cancelled;
        return edit(revision);
      });
      try {
        await Promise.all([expectedRevision, work]);
        return true;
      } catch (error) {
        if (error !== cancelled) this.report(error);
        return false;
      }
    }
    // A step of one command is named like it; any other label needs a group.
    if (commands.length === 1 && only.name === label) {
      return this.attempt(this.connection.run(only.name, only.input));
    }
    const group = this.connection.drag(label);
    group.update(commands);
    return this.attempt(group.commit());
  }

  /** Finishes a drag and tells the user if it was refused. */
  commit(drag: Drag): Promise<boolean> {
    return this.attempt(drag.commit());
  }

  async attempt(work: Promise<unknown>): Promise<boolean> {
    try {
      await work;
      return true;
    } catch (error) {
      this.report(error);
      return false;
    }
  }

  report(error: unknown): void {
    const expected = [RequestError, CommandError, DocumentError, UserError].some(
      (type) => error instanceof type,
    );
    if (!expected) log.error("{error}", { error });
    const isCommand = error instanceof RequestError || error instanceof CommandError;
    const issues = isCommand || error instanceof DocumentError ? error.issues : [];
    const description =
      isCommand && CLEAR.has(error.code)
        ? ""
        : issues.length > 0
          ? issueLines(this, issues)
          : isCommand
            ? issueReason(error)
            : error instanceof Error
              ? error.message
              : String(error);
    const title = titleOf(error);
    this.notices.add({
      id: `error:${hashString(`${title}\0${description}`)}`,
      title,
      description,
      type: "error",
    });
  }

  private resolve(file: string | null, running: ResolvedDocument | null): OpenDocument {
    const { documents } = this.connection.state;
    if (running && this.running.state.from === file) {
      const source = documents.get(running.file);
      if (source) return { kind: "ok", file: running.file, source, resolved: running, live: true };
    }
    const source = file === null ? undefined : documents.get(file);
    if (file === null || !source) return { kind: "none" };
    try {
      const resolved = this.sourceDocument(file);
      return { kind: "ok", file, source, resolved, live: false };
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      return { kind: "broken", file, issues: error.issues };
    }
  }

  private syncPanels(): void {
    const panels = this.panelRegistry
      .entries()
      .map(([, panel]) => panel)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    this.extensions.set({ panels });
  }

  private syncCards(): void {
    this.extensions.set({ cards: new Map(this.cardRegistry.entries()) });
  }

  private syncDocumentInspectors(): void {
    const documentInspectors = this.documentInspectorRegistry
      .entries()
      .map(([, inspector]) => inspector)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    this.extensions.set({ documentInspectors });
  }

  private syncUiWritebacks(): void {
    const uiWritebacks = this.uiWritebacksRegistry
      .entries()
      .map(([, adapter]) => adapter)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    this.extensions.set({ uiWritebacks });
  }

  private syncActions(): void {
    this.extensions.set({ actions: this.actionRegistry.entries().map(([, action]) => action) });
  }

  private addEntry<
    K extends
      | "dataFiles"
      | "tools"
      | "handles"
      | "bounds"
      | "outlines"
      | "icons"
      | "itemNames"
      | "fieldControls",
  >(
    key: K,
    registry: ScopedRegistry<number, Extensions[K][number]>,
    item: Extensions[K][number],
    owner: string,
  ): Effect.Effect<void, never, Scope.Scope> {
    const sync = () => {
      const list = registry.entries().map(([, value]) => value);
      this.extensions.set({ [key]: list } as Partial<Extensions>);
    };
    return Effect.gen({ self: this }, function* () {
      yield* Effect.addFinalizer(() => Effect.sync(sync));
      yield* Effect.orDie(registry.add(++this.nextEntryId, item, owner));
      sync();
    });
  }
}
