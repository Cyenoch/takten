import { documentKind } from "@takten/scene";
import * as stylex from "@stylexjs/stylex";
import { useForm } from "@tanstack/react-form";
import { useDebouncedValue, useThrottledCallback } from "@tanstack/react-pacer";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";

import {
  assetRenameSchemaFor,
  canPlace,
  dragFiles,
  isCodeEditableExtension,
  issuePlace,
  openCodeLocation,
  placeFiles,
  t,
  useEditor,
  useExtensions,
  useSession,
  useStore,
  UserError,
  type EditorService,
} from "../../client/api";
import { useOptionalDesktopBridge } from "../../client/app";
import { desktopChannel } from "../../client/codeChannel";
import { panelsUxText } from "../../client/messages/panelsUx";
import { shortcutLabel } from "../../client/shortcuts";
import { useWindowChrome } from "../../client/windowChrome";
import {
  assetRenamePath,
  Badge,
  Button,
  clampThumbnailZoom,
  ContextMenu,
  createInlineRename,
  Dialog,
  Empty,
  FileIcon,
  gridColumnCount,
  Icon,
  IconButton,
  isComposing,
  issueText,
  MenuItems,
  MenuSeparator,
  RowButton,
  SearchInput,
  Select,
  shared,
  TextInput,
  THUMBNAIL_DEFAULT_ZOOM,
  THUMBNAIL_MAX_ZOOM,
  THUMBNAIL_MIN_ZOOM,
  THUMBNAIL_ZOOM_STEP,
  type IconSource,
  type InlineRenameController,
  type MenuEntry,
} from "../../ui";
import { color, font, motion, radius, size, space } from "../../ui/tokens.stylex";
import { CreateMenu } from "./create";
import { claimAudioPreview, releaseAudioPreview } from "./audioPreview";
import { Details, goToUse, type Renamed } from "./details";
import {
  assetSearchTarget,
  folderOf,
  gridLinesOf,
  gridSectionsOf,
  isAssetsDirectoryInScope,
  planBatchMove,
  planSafeDelete,
  selectAssetRange,
  stepFrom,
  treeRowsOf,
  type Item,
  type Line,
  type PlannedAssetMove,
  type Step,
  type TreeRow,
} from "./model";
import {
  addFiles,
  assertSupportedBatchMovePlan,
  createAssetFolder,
  deleteEmptyFolder,
  deleteFiles,
  duplicateAsset,
  executeBatchMove,
  listAssetDirectories,
  ownerOf,
  setStartScene,
  uploadFolder,
  usesOf,
  type FileUses,
  type OwnedFileText,
} from "./service";

export const FOLDER_ICON: IconSource = { path: "M2 4h4.2l1.4 1.5H14V12.5H2z" };
const ALL = "";
const OTHER = "*";
const MULTI_PANE = "@container (min-width: 560px)";
const DUAL_PANE = "@container (min-width: 560px) and (max-width: 839.98px)";
const TRI_PANE = "@container (min-width: 840px)";

export interface FolderPaneRow {
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  readonly active: boolean;
}

/** Builds a collapsible project folder hierarchy for wide multi-pane Content Browser mode. */
export function buildFolderPaneRows(
  files: Iterable<string>,
  options: {
    readonly emptyFolders?: ReadonlySet<string>;
    readonly expanded: ReadonlySet<string>;
    readonly activeFolder: string;
    readonly rootLabel: string;
  },
): readonly FolderPaneRow[] {
  const childrenByParent = new Map<string, Set<string>>();
  const addChain = (dirPath: string) => {
    if (!dirPath) return;
    const parts = dirPath.split("/").filter(Boolean);
    let parent = "";
    for (const part of parts) {
      const current = parent === "" ? part : `${parent}/${part}`;
      let set = childrenByParent.get(parent);
      if (!set) {
        set = new Set();
        childrenByParent.set(parent, set);
      }
      set.add(current);
      parent = current;
    }
  };
  for (const file of files) {
    addChain(folderOf(file));
  }
  if (options.emptyFolders) {
    for (const dir of options.emptyFolders) {
      addChain(dir);
    }
  }
  const rows: FolderPaneRow[] = [];
  const walk = (path: string, name: string, depth: number) => {
    const children = [...(childrenByParent.get(path) ?? [])].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true }),
    );
    const hasChildren = children.length > 0;
    const expanded = path === "" || options.expanded.has(path);
    rows.push({
      path,
      name,
      depth,
      hasChildren,
      expanded,
      active: options.activeFolder === path,
    });
    if (hasChildren && expanded) {
      for (const child of children) {
        const slash = child.lastIndexOf("/");
        walk(child, slash >= 0 ? child.slice(slash + 1) : child, depth + 1);
      }
    }
  };
  walk("", options.rootLabel, 0);
  return rows;
}

const styles = stylex.create({
  panel: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
    containerType: "inline-size",
  },
  tools: { flexWrap: "nowrap" },
  viewControls: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: 2,
  },
  where: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minHeight: 28,
    paddingInline: size.inset,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  kind: { flexShrink: 0, width: 92, minHeight: 22, height: 22 },
  crumbs: {
    flexGrow: 1,
    minWidth: 0,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 2,
    paddingBlock: 2,
    color: color.muted,
  },
  crumbPart: { display: "inline-flex", alignItems: "center" },
  crumbSep: { color: color.muted, userSelect: "none", paddingInline: 1 },
  crumb: { height: 22, minHeight: 22, paddingInline: space.xs },
  here: { color: color.ink, fontWeight: font.strong },
  workspace: {
    flex: "1 1 0",
    minHeight: 0,
    display: { default: "flex", [MULTI_PANE]: "grid" },
    flexDirection: "column",
    gridTemplateColumns: {
      default: "minmax(0, 1fr)",
      [DUAL_PANE]: "196px minmax(0, 1fr)",
      [TRI_PANE]: "200px minmax(0, 1fr)",
    },
    gridTemplateRows: {
      default: "minmax(0, 1fr)",
      [DUAL_PANE]: "minmax(0, 1fr) auto fit-content(46%)",
      [TRI_PANE]: "minmax(0, 1fr)",
    },
  },
  workspaceWithDetails: {
    gridTemplateColumns: {
      default: "minmax(0, 1fr)",
      [DUAL_PANE]: "196px minmax(0, 1fr)",
      [TRI_PANE]: "200px minmax(0, 1fr) 1px minmax(260px, 320px)",
    },
  },
  folderPane: {
    display: { default: "none", [MULTI_PANE]: "flex" },
    flexDirection: "column",
    minHeight: 0,
    overflow: "auto",
    paddingBlock: space.xs,
    paddingInline: space.s,
    borderRightWidth: 1,
    borderRightStyle: "solid",
    borderRightColor: color.line,
    backgroundColor: color.rail,
    userSelect: "none",
    gridColumn: "1",
    gridRow: "1 / -1",
  },
  folderPaneRow: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    height: size.row,
    minWidth: 0,
    paddingInlineEnd: space.s,
    borderRadius: radius.control,
    cursor: "default",
    userSelect: "none",
    backgroundColor: { default: "transparent", ":hover": color.hover },
  },
  folderPaneActive: {
    backgroundColor: { default: color.accentSoft, ":hover": color.accentSoft },
    color: color.ink,
    fontWeight: font.strong,
  },
  folderPaneBtn: {
    flex: "1 1 0",
    minWidth: 0,
    display: "flex",
    alignItems: "center",
    gap: space.s,
    height: "100%",
    padding: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: "inherit",
    font: "inherit",
    textAlign: "start",
    cursor: "default",
  },
  folderPaneTwist: {
    flexShrink: 0,
    display: "grid",
    placeItems: "center",
    width: 14,
    height: "100%",
    padding: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: color.muted,
    cursor: "default",
  },
  list: {
    flex: "1 1 0",
    minHeight: 0,
    minWidth: 0,
    position: "relative",
    overflow: "auto",
    gridColumn: { [DUAL_PANE]: "2" },
    gridRow: { [DUAL_PANE]: "1" },
  },
  treeWrap: {
    display: "flex",
    flexDirection: "column",
    paddingBlock: space.xs,
    paddingInline: space.s,
  },
  item: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
    minWidth: 0,
    borderRadius: radius.control,
    cursor: "default",
    userSelect: "none",
    backgroundColor: { default: "transparent", ":hover": color.hover },
    transitionProperty: "background-color",
    transitionDuration: motion.fast,
  },
  row: {
    height: size.row,
    paddingInlineEnd: space.m,
  },
  twist: {
    flexShrink: 0,
    display: "grid",
    placeItems: "center",
    width: 14,
    height: "100%",
    color: color.muted,
  },
  leaf: { visibility: "hidden" },
  arrow: { transitionProperty: "transform", transitionDuration: motion.fast, transform: "none" },
  open: { transform: "rotate(90deg)" },
  rowThumb: {
    flexShrink: 0,
    width: 16,
    height: 16,
    borderRadius: radius.sm,
    objectFit: "contain",
    imageRendering: "pixelated",
  },
  folderCount: {
    flexShrink: 0,
    color: color.muted,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
  },
  gridWrap: {
    display: "flex",
    flexDirection: "column",
    paddingBottom: space.l,
  },
  gridMeasureWrap: {
    height: 0,
    overflow: "hidden",
    paddingInline: size.inset,
    pointerEvents: "none",
  },
  gridMeasureInner: {
    width: "100%",
    height: 0,
  },
  section: {
    display: "flex",
    flexDirection: "column",
  },
  sectionHeading: {
    position: "sticky",
    top: 0,
    zIndex: 2,
    display: "flex",
    alignItems: "center",
    height: 26,
    paddingInline: size.inset,
    backgroundColor: color.panel,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
  },
  grid: {
    display: "grid",
    gap: space.s,
    padding: size.inset,
  },
  tile: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: space.xs,
    padding: space.s,
    overflow: "hidden",
    scrollMarginTop: 32,
  },
  tileThumbBox: {
    position: "relative",
    display: "grid",
    placeItems: "center",
    width: "100%",
    borderRadius: radius.sm,
    overflow: "hidden",
    backgroundColor: color.field,
  },
  audioTreeHoverBtn: {
    flexShrink: 0,
    display: {
      default: "none",
      [stylex.when.ancestor(":hover")]: "inline-flex",
      [stylex.when.ancestor(":focus-within")]: "inline-flex",
    },
  },
  audioHoverBtn: {
    flexShrink: 0,
    opacity: {
      default: 0,
      [stylex.when.ancestor(":hover")]: 1,
      [stylex.when.ancestor(":focus-within")]: 1,
    },
  },
  audioActiveBtn: {
    flexShrink: 0,
    opacity: 1,
    color: color.accent,
  },
  audioTileBtn: {
    position: "absolute",
    right: space.xs,
    bottom: space.xs,
    backgroundColor: color.raised,
  },
  selected: { backgroundColor: { default: color.accentSoft, ":hover": color.accentSoft } },
  thumb: {
    width: "100%",
    height: "100%",
    objectFit: "contain",
    imageRendering: "pixelated",
  },
  label: { width: "100%", textAlign: "center", fontSize: size.small },
  rename: { height: 20 },
  over: { outline: `2px solid ${color.accent}`, outlineOffset: -2 },
  divider: {
    flexShrink: 0,
    height: { default: 1, [TRI_PANE]: "100%" },
    width: { default: "auto", [TRI_PANE]: 1 },
    backgroundColor: color.lineStrong,
    gridColumn: { [DUAL_PANE]: "2", [TRI_PANE]: "3" },
    gridRow: { [DUAL_PANE]: "2", [TRI_PANE]: "1" },
  },
  dialogBody: {
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    padding: space.xl,
    maxHeight: "56vh",
    overflow: "hidden",
  },
  dialogLead: {
    margin: 0,
    color: color.ink,
    fontSize: size.text,
  },
  dialogList: {
    display: "flex",
    flexDirection: "column",
    gap: 2,
    overflow: "auto",
    minHeight: 0,
    maxHeight: "36vh",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.line,
    borderRadius: radius.control,
    padding: space.xs,
  },
  dialogSectionHead: {
    paddingInline: space.s,
    paddingBlock: space.xs,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
  },
  dialogActions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: space.s,
    paddingTop: space.xs,
  },
  dialogError: {
    margin: 0,
    color: color.error,
    fontSize: size.small,
  },
});

function useFiles(editor: EditorService): readonly string[] {
  const assets = useSession((state) => state.assets);
  const documents = useSession((state) => state.documents);
  const data = useSession((state) => state.data);
  const { assetsFolder } = editor.project;
  return useMemo(() => {
    const all = new Set([...documents.keys(), ...data.keys()]);
    for (const path of assets) all.add(assetsFolder + path);
    return [...all];
  }, [assets, documents, data]);
}

function RenameBox({
  parent,
  name,
  onDone,
}: {
  readonly parent: string;
  readonly name: string;
  onDone(to: string): void;
}) {
  const controller = useRef<InlineRenameController | null>(null);
  const schema = useMemo(() => assetRenameSchemaFor(parent), [parent]);
  const form = useForm({
    defaultValues: { name },
    validators: { onChange: schema },
    onSubmit: ({ value }) => {
      controller.current?.onSubmitValue(value.name);
    },
  });
  controller.current ??= createInlineRename({
    initial: name,
    onDone,
    submit: () => form.handleSubmit(),
  });
  const renameCtrl = controller.current;
  return (
    <form.Field name="name">
      {(field) => {
        const error = issueText(field.state.meta.errors);
        return (
          <TextInput
            autoFocus
            style={styles.rename}
            label={t.assets.rename}
            value={field.state.value}
            invalid={error !== null}
            title={error ?? undefined}
            onFocus={(event) => {
              // The name without its ending.
              const dot = field.state.value.indexOf(".");
              event.currentTarget.setSelectionRange(0, dot > 0 ? dot : field.state.value.length);
            }}
            onChange={field.handleChange}
            onBlur={() => {
              field.handleBlur();
              renameCtrl.onBlur(error !== null);
            }}
            onKeyDown={(event) => renameCtrl.onKeyDown(event)}
          />
        );
      }}
    </form.Field>
  );
}

interface BlockedAssetEntry {
  readonly item: Item;
  readonly places: FileUses["places"];
  readonly lines: FileUses["lines"];
}

interface SafeDeleteState {
  readonly blocked: readonly BlockedAssetEntry[];
  readonly eligible: readonly Item[];
}

function SafeDeleteDialog({
  state,
  onClose,
  onConfirm,
}: {
  readonly state: SafeDeleteState | null;
  onClose(): void;
  onConfirm(items: readonly Item[]): void;
}) {
  const editor = useEditor();
  if (!state) return null;
  const { blocked, eligible } = state;
  return (
    <Dialog open titled label={panelsUxText.assets.safeDeleteTitle} onClose={onClose}>
      <div {...stylex.props(styles.dialogBody)}>
        <p {...stylex.props(styles.dialogLead)}>
          {panelsUxText.assets.safeDeleteWarning(blocked.length)}
        </p>
        <div {...stylex.props(styles.dialogList)}>
          {blocked.map((entry) => (
            <Fragment key={entry.item.path}>
              <div
                data-safe-delete-asset={entry.item.path}
                {...stylex.props(styles.dialogSectionHead)}
              >
                {entry.item.path}
              </div>
              {entry.places.map((use) => {
                const place = issuePlace(editor, { ...use, message: "" });
                return (
                  <RowButton
                    key={`${entry.item.path}:${use.file}:${use.path}`}
                    label={place}
                    onPress={() => {
                      onClose();
                      goToUse(editor, use);
                    }}
                  >
                    <FileIcon
                      path={use.file}
                      fallbackIcon={editor.kindOf(use.file)?.icon}
                      size={14}
                    />
                    <span {...stylex.props(shared.grow, shared.ellipsis)}>{place}</span>
                  </RowButton>
                );
              })}
              {entry.lines.map((line) => (
                <RowButton
                  key={`${entry.item.path}:${line.file}:${line.line}:${line.column}`}
                  icon="link"
                  label={`${line.file}:${line.line}:${line.column}`}
                  onPress={() => {
                    onClose();
                    openCodeLocation(editor, {
                      file: line.file,
                      line: line.line,
                      column: line.column,
                    });
                  }}
                >
                  <span {...stylex.props(shared.grow, shared.ellipsis, shared.code)}>
                    {`${line.file}:${line.line}:${line.column}`}
                  </span>
                </RowButton>
              ))}
            </Fragment>
          ))}
          {eligible.length > 0 ? (
            <>
              <div data-safe-delete-eligible="" {...stylex.props(styles.dialogSectionHead)}>
                {panelsUxText.assets.safeDeleteEligible(eligible.length)}
              </div>
              {eligible.map((item) => (
                <div key={`eligible:${item.path}`} {...stylex.props(styles.dialogSectionHead)}>
                  {item.path}
                </div>
              ))}
            </>
          ) : (
            <p {...stylex.props(styles.dialogError)}>
              {panelsUxText.assets.safeDeleteNoneEligible}
            </p>
          )}
        </div>
        <div {...stylex.props(styles.dialogActions)}>
          <Button look="quiet" onClick={onClose}>
            {panelsUxText.assets.cancel}
          </Button>
          {eligible.length > 0 && (
            <Button look="dangerSolid" onClick={() => onConfirm(eligible)}>
              {panelsUxText.assets.safeDeleteAction(eligible.length)}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function NewFolderDialog({
  parentFolder,
  onClose,
  onCreate,
}: {
  readonly parentFolder: string | null;
  onClose(): void;
  onCreate(folderPath: string): Promise<void>;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setName("");
    setError(null);
    setBusy(false);
  }, [parentFolder]);

  if (parentFolder === null) return null;
  const schema = assetRenameSchemaFor(parentFolder);

  const submit = async () => {
    const result = await schema["~standard"].validate({ name });
    if ("issues" in result && result.issues && result.issues.length > 0) {
      setError(result.issues[0]?.message ?? t.validation.invalidPath);
      return;
    }
    const trimmed = ("value" in result ? result.value.name : name).trim();
    const target = assetRenamePath(parentFolder, trimmed);
    if (!isAssetsDirectoryInScope(target)) {
      setError(panelsUxText.assets.invalidFolderScope(target));
      return;
    }
    setBusy(true);
    try {
      await onCreate(target);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open titled label={panelsUxText.assets.newFolder} onClose={onClose}>
      <div {...stylex.props(styles.dialogBody)}>
        <TextInput
          autoFocus
          label={panelsUxText.assets.newFolder}
          placeholder={panelsUxText.assets.newFolderPlaceholder}
          value={name}
          invalid={error !== null}
          onChange={(next) => {
            setName(next);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isComposing(event)) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        {error !== null && (
          <p role="alert" {...stylex.props(styles.dialogError)}>
            {error}
          </p>
        )}
        <div {...stylex.props(styles.dialogActions)}>
          <Button look="quiet" onClick={onClose}>
            {panelsUxText.assets.cancel}
          </Button>
          <Button
            look="primary"
            disabled={busy || name.trim() === ""}
            onClick={() => void submit()}
          >
            {panelsUxText.assets.createFolderSubmit}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

const idOf = (path: string) => `asset:${path}`;
const ASSET_DRAG_TYPE = "application/x-engine-files";
let draggedAssetPaths: readonly string[] = [];

export function AssetsPanel() {
  const editor = useEditor();
  const files = useFiles(editor);
  const kinds = useExtensions((state) => state.fileKinds);
  const codeDesktop = useStore(desktopChannel, (s) => s.isDesktop);
  const desktopBridge = useOptionalDesktopBridge();
  const chrome = useWindowChrome();
  const isDesktop = Boolean(desktopBridge?.isDesktop || codeDesktop || chrome.desktop);
  const home = editor.project.assetsFolder.replace(/\/$/, "");
  const [folder, setFolder] = useState(home);
  const [text, setText] = useState("");
  const [debouncedText, debouncer] = useDebouncedValue(text, { wait: 100 });
  const filterText = text === "" ? "" : debouncedText;
  const [kind, setKind] = useState(ALL);
  const [viewMode, setViewMode] = useState<"tree" | "grid">("tree");
  const [zoom, setZoom] = useState(THUMBNAIL_DEFAULT_ZOOM);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const folderAncestorsOf = (path: string, includeSelf = false): readonly string[] => {
    if (!path) return [];
    const parts = path.split("/").filter(Boolean);
    const end = includeSelf ? parts.length : parts.length - 1;
    const out: string[] = [];
    let acc = "";
    for (let i = 0; i < end; i++) {
      acc = acc === "" ? parts[i]! : `${acc}/${parts[i]!}`;
      out.push(acc);
    }
    return out;
  };
  const [folderPaneExpanded, setFolderPaneExpanded] = useState<ReadonlySet<string>>(
    () => new Set(folderAncestorsOf(home, true)),
  );
  const [emptyFolders, setEmptyFolders] = useState<ReadonlySet<string>>(() => new Set());
  const [playingAudioPath, setPlayingAudioPath] = useState<string | null>(null);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renamed, setRenamed] = useState<ReadonlyMap<string, Renamed>>(new Map());
  /** Files from outside are over the list. */
  const [isOver, setOver] = useState(false);
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const [contextTarget, setContextTarget] = useState<
    { readonly kind: "blank" } | { readonly kind: "item"; readonly item: Item }
  >({ kind: "blank" });
  const [safeDelete, setSafeDelete] = useState<SafeDeleteState | null>(null);
  const [newFolderParent, setNewFolderParent] = useState<string | null>(null);
  const [gridWidth, setGridWidth] = useState(224);
  const list = useRef<HTMLDivElement>(null);
  const gridMeasure = useRef<HTMLDivElement>(null);
  const itemElements = useRef(new Map<string, HTMLElement>());
  const anchor = useRef<string | null>(null);
  const inlineAudioRef = useRef<HTMLAudioElement | null>(null);
  const inlinePlayGenRef = useRef(0);
  const stopInlineImplRef = useRef<() => void>(() => {});
  const stopInlineSelf = useCallback(() => {
    stopInlineImplRef.current();
  }, []);

  const stopInlineAudio = () => {
    inlinePlayGenRef.current += 1;
    releaseAudioPreview(stopInlineSelf);
    const audio = inlineAudioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.src = "";
      inlineAudioRef.current = null;
    }
    setPlayingAudioPath(null);
  };
  stopInlineImplRef.current = stopInlineAudio;

  const toggleInlineAudio = (filePath: string) => {
    if (playingAudioPath === filePath) {
      stopInlineAudio();
      return;
    }
    stopInlineAudio();
    const assetPath = editor.assetPathOf(filePath);
    if (assetPath === null || typeof Audio === "undefined") return;
    const gen = ++inlinePlayGenRef.current;
    claimAudioPreview(stopInlineSelf);
    const audio = new Audio(editor.assetUrl(assetPath));
    audio.onended = () => {
      if (inlineAudioRef.current === audio && inlinePlayGenRef.current === gen) {
        releaseAudioPreview(stopInlineSelf);
        inlineAudioRef.current = null;
        setPlayingAudioPath(null);
      }
    };
    audio.onerror = () => {
      if (inlineAudioRef.current === audio && inlinePlayGenRef.current === gen) {
        releaseAudioPreview(stopInlineSelf);
        inlineAudioRef.current = null;
        setPlayingAudioPath(null);
      }
    };
    inlineAudioRef.current = audio;
    setPlayingAudioPath(filePath);
    void audio.play().catch(() => {
      if (inlineAudioRef.current === audio && inlinePlayGenRef.current === gen) {
        releaseAudioPreview(stopInlineSelf);
        inlineAudioRef.current = null;
        setPlayingAudioPath(null);
      }
    });
  };

  useEffect(() => () => stopInlineAudio(), []);

  useEffect(() => {
    if (playingAudioPath !== null && !files.includes(playingAudioPath)) {
      stopInlineAudio();
    }
  }, [files, playingAudioPath]);

  const refreshDirectories = async () => {
    try {
      const dirs = await listAssetDirectories(editor, home);
      setEmptyFolders(new Set(dirs));
    } catch (error) {
      editor.report(error);
    }
  };

  useEffect(() => {
    let active = true;
    void listAssetDirectories(editor, home).then(
      (dirs) => {
        if (active) setEmptyFolders(new Set(dirs));
      },
      (error) => {
        if (active) editor.report(error);
      },
    );
    return () => {
      active = false;
    };
  }, [editor, home, files]);

  const isSearch = filterText.trim() !== "";
  const isFilterActive = isSearch || kind !== ALL;
  const titleOf = (file: string) => editor.kindOf(file)?.title;
  const matchesKind = (file: string) => kind === ALL || (titleOf(file) ?? OTHER) === kind;
  const isPicture = (file: string) =>
    editor.kindOf(file)?.isPicture === true && editor.assetPathOf(file) !== null;

  const kindItems = useMemo(() => {
    const titles = new Set(files.map((file) => titleOf(file) ?? OTHER));
    const known = kinds.map(({ title }) => title).filter((title) => titles.has(title));
    return [
      { value: ALL, title: t.assets.allKinds },
      ...[...new Set(known)].map((title) => ({ value: title, title })),
      ...(titles.has(OTHER) ? [{ value: OTHER, title: t.assets.otherKind }] : []),
    ];
  }, [files, kinds]);

  const activeFolder = isFilterActive ? "" : folder;
  const treeRows = useMemo(
    () =>
      treeRowsOf(files, {
        folder: activeFolder,
        text: filterText,
        matchesKind,
        isPicture,
        autoExpand: isFilterActive,
        expanded,
        folders: isFilterActive ? undefined : emptyFolders,
      }),
    [files, activeFolder, filterText, kind, kinds, isFilterActive, expanded, emptyFolders],
  );
  const gridSections = useMemo(
    () =>
      gridSectionsOf(
        files,
        {
          folder: activeFolder,
          text: filterText,
          matchesKind,
          isPicture,
          folders: isFilterActive ? undefined : emptyFolders,
        },
        { groupByFolder: isFilterActive, rootLabel: t.assets.project },
      ),
    [files, activeFolder, filterText, kind, kinds, isFilterActive, emptyFolders],
  );

  const visibleItems: readonly Item[] = useMemo(
    () => (viewMode === "tree" ? treeRows : gridSections.flatMap((section) => section.items)),
    [viewMode, treeRows, gridSections],
  );
  const primarySelected = selected.at(-1) ?? null;
  const chosen = visibleItems.find((item) => item.path === primarySelected) ?? null;
  const selectedItems = useMemo(
    () => visibleItems.filter((item) => selected.includes(item.path)),
    [visibleItems, selected],
  );

  const gridColumns = gridColumnCount(gridWidth, zoom, 4);
  const gridLines: Line[] = useMemo(() => {
    if (viewMode === "tree") {
      return treeRows.map((row) => ({ items: [row] }));
    }
    return gridLinesOf(gridSections, gridColumns);
  }, [viewMode, treeRows, gridSections, gridColumns]);

  const [owned, setOwned] = useState<{
    file: string;
    owner: OwnedFileText | undefined;
  } | null>(null);
  useEffect(() => {
    if (primarySelected === null) return;
    let wanted = true;
    ownerOf(editor, primarySelected).then(
      (owner) => wanted && setOwned({ file: primarySelected, owner }),
      (error: unknown) => wanted && editor.report(error),
    );
    return () => void (wanted = false);
  }, [primarySelected]);
  const ownerReason = owned?.file === primarySelected ? owned.owner : undefined;

  const syncGridWidth = () => {
    const probe = gridMeasure.current;
    if (!probe) return;
    if (probe.clientWidth > 0) setGridWidth(probe.clientWidth);
  };
  const measure = useThrottledCallback(syncGridWidth, { wait: 50 });
  useEffect(() => {
    if (viewMode !== "grid") return;
    const probe = gridMeasure.current;
    if (!probe) return;
    syncGridWidth();
    const observer = new ResizeObserver(measure);
    observer.observe(probe);
    return () => observer.disconnect();
  }, [viewMode]);

  const focusedAsset = useStore(editor.focusedAsset, (s) => s.current);
  const lastFocusedSeqRef = useRef(0);
  useEffect(() => {
    if (!focusedAsset || focusedAsset.seq === lastFocusedSeqRef.current) return;
    lastFocusedSeqRef.current = focusedAsset.seq;
    setText("");
    setKind(ALL);
    const targetFolder = folderOf(focusedAsset.file);
    setFolder(targetFolder);
    const ancestors = folderAncestorsOf(targetFolder, false);
    if (ancestors.length > 0) {
      setFolderPaneExpanded((prev) => {
        const next = new Set(prev);
        for (const ancestor of ancestors) next.add(ancestor);
        return next;
      });
    }
    anchor.current = focusedAsset.file;
    setSelected([focusedAsset.file]);
  }, [focusedAsset]);

  useEffect(() => {
    if (!primarySelected) return;
    itemElements.current.get(primarySelected)?.scrollIntoView({ block: "nearest" });
  }, [primarySelected]);

  const selectSingle = (path: string | null) => {
    anchor.current = path;
    setSelected(path === null ? [] : [path]);
  };

  const selectByClick = (event: MouseEvent, path: string) => {
    if (event.shiftKey) {
      setSelected(selectAssetRange(visibleItems, anchor.current ?? primarySelected, path));
      return;
    }
    anchor.current = path;
    if (!event.metaKey && !event.ctrlKey) {
      setSelected([path]);
      return;
    }
    setSelected((prev) =>
      prev.includes(path) ? prev.filter((other) => other !== path) : [...prev, path],
    );
  };

  const toggleFolder = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const enter = (path: string) => {
    debouncer.cancel();
    setText("");
    setKind(ALL);
    setFolder(path);
    const ancestors = folderAncestorsOf(path, false);
    if (ancestors.length > 0) {
      setFolderPaneExpanded((prev) => {
        const next = new Set(prev);
        for (const ancestor of ancestors) next.add(ancestor);
        return next;
      });
    }
    selectSingle(null);
    list.current?.scrollTo({ top: 0 });
  };
  const open = (item: Item) => {
    if (item.isFolder) enter(item.path);
    else if (editor.canOpen(item.path)) editor.open(item.path);
  };
  const startRename = (item: Item) => {
    if (ownerReason !== undefined) {
      editor.notices.add({ title: ownerReason.reason, description: "" });
      return;
    }
    setRenaming(item.path);
  };
  const rename = async (item: Item, name: string) => {
    setRenaming(null);
    list.current?.focus();
    if (name === "" || name === item.name) return;
    const to = assetRenamePath(folderOf(item.path), name);
    const isEmptyDir = item.isFolder && !files.some((f) => f.startsWith(`${item.path}/`));
    if (isEmptyDir) {
      await editor.service.post("/_editor/code/rename", { from: item.path, to });
      await refreshDirectories();
      if (isSearch || folderOf(to) !== folder) enter(folderOf(to));
      selectSingle(to);
      return;
    }
    // Afterwards the code still has the old name, and nothing could find the lines any more.
    const { lines: code } = await usesOf(editor, item.path, item.isFolder);
    if (!(await editor.run("asset.rename", { from: item.path, to }))) return;
    await refreshDirectories();
    // The search may not find it any more.
    if (isSearch || folderOf(to) !== folder) enter(folderOf(to));
    selectSingle(to);
    if (code.length > 0) setRenamed(new Map(renamed).set(to, { from: item.path, lines: code }));
  };

  const performDeleteFiles = async (items: readonly Item[]) => {
    const paths = items.map((item) => item.path);
    const firstIdx = visibleItems.findIndex((other) => other.path === paths[0]);
    if (!(await deleteFiles(editor, paths))) return;
    const removedSet = new Set(paths);
    const remaining = visibleItems.filter((other) => !removedSet.has(other.path));
    const fallback = remaining[Math.min(Math.max(0, firstIdx), remaining.length - 1)]?.path ?? null;
    selectSingle(fallback);
    await refreshDirectories();
    const isPlaying = editor.document.kind === "ok" && editor.document.live;
    const label = items.length === 1 ? (items[0] as Item).name : `${items.length} files`;
    editor.notices.add({
      type: "done",
      title: t.assets.deleted(label),
      description: isPlaying ? t.assets.undoHintPlaying : t.assets.undoHint,
    });
  };

  const remove = async (targetItems: readonly Item[]) => {
    const items = targetItems.length > 0 ? targetItems : chosen ? [chosen] : [];
    if (items.length === 0) return;

    if (items.length === 1 && items[0]?.isFolder) {
      const folderItem = items[0];
      const hasChildren = files.some((file) => file.startsWith(`${folderItem.path}/`));
      if (hasChildren) {
        editor.notices.add({ title: panelsUxText.assets.folderNotEmpty, description: "" });
        return;
      }
      await deleteEmptyFolder(editor, folderItem.path);
      setEmptyFolders((prev) => {
        const next = new Set(prev);
        next.delete(folderItem.path);
        return next;
      });
      await refreshDirectories();
      selectSingle(null);
      return;
    }

    const fileItems = items.filter((item) => !item.isFolder);
    if (fileItems.length === 0) return;

    const deletable: Item[] = [];
    for (const item of fileItems) {
      const owner = await ownerOf(editor, item.path);
      if (owner !== undefined) {
        editor.notices.add({ title: owner.reason, description: "" });
        continue;
      }
      deletable.push(item);
    }
    if (deletable.length === 0) return;

    const usages = await Promise.all(
      deletable.map(async (item) => ({
        path: item.path,
        item,
        ...(await usesOf(editor, item.path, false)),
      })),
    );
    const { documents, data } = editor.connection.state;
    const documentPaths = new Set([...documents.keys(), ...data.keys()]);
    const plan = planSafeDelete(usages, documentPaths);
    const eligibleItems = plan.eligible.map((entry) => entry.item);
    const blockedEntries: BlockedAssetEntry[] = plan.blocked.map((entry) => ({
      item: entry.item,
      places: entry.places,
      lines: entry.lines,
    }));

    if (blockedEntries.length > 0) {
      setSafeDelete({ blocked: blockedEntries, eligible: eligibleItems });
      return;
    }
    await performDeleteFiles(eligibleItems);
  };

  const handleDuplicate = async (item: Item) => {
    if (item.isFolder) return;
    const copyPath = await duplicateAsset(editor, item.path, files);
    if (copyPath !== null) selectSingle(copyPath);
  };

  const handleCopyPaths = async (items: readonly Item[]) => {
    const textToCopy = items.map((item) => editor.assetPathOf(item.path) ?? item.path).join("\n");
    if (textToCopy === "") return;
    await navigator.clipboard?.writeText?.(textToCopy);
    editor.notices.add({
      type: "done",
      title: panelsUxText.assets.copiedPath,
      description: textToCopy,
    });
  };

  const handleSetStartScene = async (item: Item) => {
    const status = await setStartScene(editor, item.path);
    editor.notices.add({
      type: "done",
      title:
        status === "deferred"
          ? panelsUxText.assets.startSceneDeferred(item.path)
          : panelsUxText.assets.startSceneSet(item.path),
      description: "",
    });
  };

  const handleCreateFolder = async (folderPath: string) => {
    await createAssetFolder(editor, folderPath);
    setEmptyFolders((prev) => new Set(prev).add(folderPath));
    const parent = folderOf(folderPath);
    if (parent !== "") setExpanded((prev) => new Set(prev).add(parent));
    selectSingle(folderPath);
    await refreshDirectories();
  };

  const add = async (added: readonly File[]) => {
    const target = uploadFolder(editor, folder);
    const last = (await addFiles(editor, added, target)).at(-1);
    if (last === undefined) return;
    if (isSearch || target !== folder) enter(target);
    setKind(ALL);
    selectSingle(last);
  };

  const visiblePathSet = useMemo(
    () => new Set(visibleItems.map((item) => item.path)),
    [visibleItems],
  );
  const protectedAssetPaths = useMemo(
    () => new Set([editor.project.startScene, "takten.json"].filter(Boolean)),
    [editor.project.startScene],
  );
  const planMoveTo = (sources: readonly string[], targetFolder: string) =>
    planBatchMove(sources, targetFolder, {
      allFiles: files,
      emptyFolders,
      visiblePaths: visiblePathSet,
      protectedPaths: protectedAssetPaths,
    });

  const moveIntoFolder = async (moved: readonly string[], targetFolder: string) => {
    const plan = planMoveTo(moved, targetFolder);
    if (!plan) return;
    assertSupportedBatchMovePlan(plan);

    const usages = await Promise.all(
      plan.moves.map(async (move) => ({
        move,
        lines: (await usesOf(editor, move.from, move.isFolder)).lines,
      })),
    );
    for (const { move, lines } of usages) {
      if (lines.some((line) => line.file === "takten.json")) {
        throw new UserError(
          `Cannot move "${move.from}": takten.json still references this path`,
          "",
        );
      }
    }

    let committedMoves: readonly PlannedAssetMove[] = [];
    let succeeded = false;
    try {
      const outcome = await executeBatchMove(editor, plan, (partial) => {
        committedMoves = partial;
      });
      committedMoves = outcome.committedMoves;
      succeeded = outcome.ok;
    } finally {
      if (committedMoves.length > 0) {
        const committedFrom = new Set(committedMoves.map((m) => m.from));
        const nextRenamed = new Map(renamed);
        let staleCount = 0;
        for (const { move, lines } of usages) {
          if (!committedFrom.has(move.from)) continue;
          const codeLines = lines.filter((line) => line.file !== "takten.json");
          if (codeLines.length > 0) {
            staleCount += codeLines.length;
            nextRenamed.set(move.to, { from: move.from, lines: codeLines });
          }
        }
        if (staleCount > 0) {
          setRenamed(nextRenamed);
          editor.notices.add({
            type: "info",
            title: panelsUxText.assets.staleCodeRefsWarning(staleCount),
            description: "",
          });
        }
      }
      await refreshDirectories();
    }

    if (!succeeded) return;
    if (targetFolder !== "") setExpanded((prev) => new Set(prev).add(targetFolder));
    selectSingle(plan.moves[0]?.to ?? null);
  };

  const dragOver = (event: DragEvent) => {
    if (
      !isFilterActive &&
      event.dataTransfer.types.includes(ASSET_DRAG_TYPE) &&
      planMoveTo(draggedAssetPaths, folder) !== null
    ) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      setOver(true);
      return;
    }
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setOver(true);
  };
  const drop = (event: DragEvent) => {
    setOver(false);
    setDropFolder(null);
    if (!isFilterActive && event.dataTransfer.types.includes(ASSET_DRAG_TYPE)) {
      const moved = draggedAssetPaths;
      draggedAssetPaths = [];
      if (planMoveTo(moved, folder) !== null) {
        event.preventDefault();
        event.stopPropagation();
        void editor.attempt(moveIntoFolder(moved, folder));
      }
      return;
    }
    if (event.dataTransfer.files.length === 0) return;
    event.preventDefault();
    void add([...event.dataTransfer.files]);
  };

  const keyDown = (event: KeyboardEvent) => {
    if (isComposing(event) || event.altKey) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === "a") {
      event.preventDefault();
      event.stopPropagation();
      setSelected(visibleItems.map((item) => item.path));
      return;
    }
    if (mod && event.key.toLowerCase() === "d" && chosen && !chosen.isFolder) {
      event.preventDefault();
      event.stopPropagation();
      void editor.attempt(handleDuplicate(chosen));
      return;
    }
    if (viewMode === "tree" && !mod && chosen) {
      const chosenRow = treeRows.find((r) => r.path === chosen.path);
      if (event.key === "ArrowRight" && chosenRow?.isFolder) {
        if (!chosenRow.expanded) toggleFolder(chosenRow.path);
        else {
          const idx = treeRows.indexOf(chosenRow);
          const next = treeRows[idx + 1];
          if (next) selectSingle(next.path);
        }
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key === "ArrowLeft" && chosenRow) {
        if (chosenRow.isFolder && chosenRow.expanded && !isFilterActive) {
          toggleFolder(chosenRow.path);
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        const parent = folderOf(chosenRow.path);
        if (treeRows.some((r) => r.path === parent)) {
          selectSingle(parent);
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
    }
    const steps: Readonly<Record<string, Step>> = {
      ArrowUp: "up",
      ArrowDown: "down",
      ArrowLeft: "left",
      ArrowRight: "right",
      Home: "first",
      End: "last",
    };
    const step = steps[event.key];
    if (step && !mod) {
      const next = stepFrom(gridLines, primarySelected, step);
      if (event.shiftKey && next !== null) {
        setSelected(selectAssetRange(visibleItems, anchor.current ?? primarySelected, next));
      } else {
        selectSingle(next);
      }
    } else if (event.key === "Enter" && chosen && !mod) open(chosen);
    else if (event.key === "F2" && chosen) startRename(chosen);
    else if (
      (event.key === "Delete" || (mod && event.key === "Backspace")) &&
      selectedItems.length > 0
    ) {
      void editor.attempt(remove(selectedItems));
    } else if (event.key === "Backspace" && !mod && !isFilterActive && folder !== "") {
      enter(folderOf(folder));
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const menu = (item: Item | null): MenuEntry[][] => {
    const blankFolderAllowed =
      folder !== "src" &&
      !folder.startsWith("src/") &&
      folder !== ".takten" &&
      !folder.startsWith(".takten/");
    if (!item) {
      return blankFolderAllowed
        ? [
            [
              {
                id: "new-folder",
                title: panelsUxText.assets.newFolder,
                icon: FOLDER_ICON,
                run: () => setNewFolderParent(folder),
              },
            ],
          ]
        : [];
    }
    const targets = selectedItems.some((s) => s.path === item.path) ? selectedItems : [item];
    const targetPaths = targets.map((tItem) => tItem.path);
    const single = targets.length === 1;
    const isScene = single && !item.isFolder && documentKind(item.path) === "scene";
    const canSetStart = isScene && item.path !== editor.project.startScene;

    const primaryGroup: MenuEntry[] = [
      {
        id: "open",
        title: t.assets.open,
        icon: "open",
        disabled: !single || (!item.isFolder && !editor.canOpen(item.path)),
        run: () => open(item),
      },
      ...(!item.isFolder || targets.some((tItem) => !tItem.isFolder)
        ? [
            {
              id: "place",
              title: t.assets.place,
              icon: "place" as const,
              disabled: !canPlace(editor, targetPaths),
              run: () => void placeFiles(editor, targetPaths),
            },
          ]
        : []),
      ...(single && !item.isFolder && isCodeEditableExtension(item.path)
        ? [
            {
              id: "view-source",
              title: "View Source",
              icon: "code" as const,
              run: () => openCodeLocation(editor, { file: item.path }),
            },
          ]
        : []),
    ];

    const newFolderTarget = item.isFolder ? item.path : folderOf(item.path);
    const canCreateChildFolder =
      newFolderTarget !== "src" &&
      !newFolderTarget.startsWith("src/") &&
      newFolderTarget !== ".takten" &&
      !newFolderTarget.startsWith(".takten/");
    const fileGroup: MenuEntry[] = [
      ...(canCreateChildFolder
        ? [
            {
              id: "new-folder",
              title: panelsUxText.assets.newFolder,
              icon: FOLDER_ICON,
              run: () => setNewFolderParent(newFolderTarget),
            },
          ]
        : []),
      ...(single && !item.isFolder
        ? [
            {
              id: "duplicate",
              title: panelsUxText.assets.duplicate,
              icon: "duplicate" as const,
              hint: shortcutLabel("Mod+D"),
              run: () => void editor.attempt(handleDuplicate(item)),
            },
          ]
        : []),
      ...(single
        ? [
            {
              id: "rename",
              title: t.assets.rename,
              icon: "edit" as const,
              hint: "F2",
              run: () => startRename(item),
            },
          ]
        : []),
      {
        id: "copy-path",
        title: panelsUxText.assets.copyPath,
        icon: "copy",
        run: () => void editor.attempt(handleCopyPaths(targets)),
      },
    ];

    const projectGroup: MenuEntry[] = [
      ...(canSetStart
        ? [
            {
              id: "set-start-scene",
              title: panelsUxText.assets.setStartScene,
              icon: "play" as const,
              run: () => void editor.attempt(handleSetStartScene(item)),
            },
          ]
        : []),
      ...(single && isDesktop
        ? [
            {
              id: "reveal-in-finder",
              title: panelsUxText.assets.revealInFinder,
              icon: "open" as const,
              run: () =>
                void editor.attempt(
                  desktopBridge
                    ? desktopBridge.reveal(item.path)
                    : editor.service.post("/_editor/desktop/action", {
                        _tag: "Reveal",
                        path: item.path,
                      }),
                ),
            },
          ]
        : []),
    ];

    const deleteGroup: MenuEntry[] = [
      {
        id: "delete",
        title: item.isFolder && single ? panelsUxText.assets.deleteFolder : t.assets.delete,
        icon: "trash",
        hint: "Delete",
        run: () => void editor.attempt(remove(targets)),
      },
    ];

    return [primaryGroup, fileGroup, projectGroup, deleteGroup].filter((g) => g.length > 0);
  };

  const setItemEl = (path: string) => (el: HTMLElement | null) => {
    if (el) itemElements.current.set(path, el);
    else itemElements.current.delete(path);
  };

  const folderDropHandlers = (targetFolder: string) => ({
    onDragOver: (event: DragEvent) => {
      if (
        !event.dataTransfer.types.includes(ASSET_DRAG_TYPE) ||
        planMoveTo(draggedAssetPaths, targetFolder) === null
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      setDropFolder(targetFolder);
    },
    onDragLeave: ({ currentTarget, relatedTarget }: DragEvent) => {
      if (!currentTarget.contains(relatedTarget as Node | null)) {
        setDropFolder((prev) => (prev === targetFolder ? null : prev));
      }
    },
    onDrop: (event: DragEvent) => {
      setDropFolder(null);
      if (!event.dataTransfer.types.includes(ASSET_DRAG_TYPE)) return;
      const moved = draggedAssetPaths;
      draggedAssetPaths = [];
      if (planMoveTo(moved, targetFolder) === null) return;
      event.preventDefault();
      event.stopPropagation();
      void editor.attempt(moveIntoFolder(moved, targetFolder));
    },
  });

  const renderTreeRow = (row: TreeRow) => {
    const isSelected = selected.includes(row.path);
    const isStart = row.path === editor.project.startScene;
    const path = editor.assetPathOf(row.path);
    const isAudio = !row.isFolder && editor.kindOf(row.path)?.asset === "sound" && path !== null;
    const isPlayingAudio = isAudio && playingAudioPath === row.path;
    const name =
      renaming === row.path ? (
        <RenameBox
          parent={folderOf(row.path)}
          name={row.name}
          onDone={(next) => void editor.attempt(rename(row, next))}
        />
      ) : (
        <span {...stylex.props(shared.grow, shared.ellipsis)}>{row.name}</span>
      );
    return (
      <div
        key={row.path}
        ref={setItemEl(row.path)}
        id={idOf(row.path)}
        role="treeitem"
        aria-level={row.depth + 1}
        aria-selected={isSelected}
        aria-expanded={row.isFolder ? row.expanded : undefined}
        title={row.path}
        draggable={renaming === null}
        onDragStart={(event) => {
          const paths = selectedItems.some((s) => s.path === row.path)
            ? selectedItems.map((s) => s.path)
            : [row.path];
          draggedAssetPaths = paths;
          dragFiles(event, paths);
        }}
        onDragEnd={() => {
          draggedAssetPaths = [];
          setDropFolder(null);
        }}
        {...(row.isFolder ? folderDropHandlers(row.path) : {})}
        onClick={(event) => selectByClick(event, row.path)}
        onDoubleClick={() => open(row)}
        onContextMenu={() => {
          setContextTarget({ kind: "item", item: row });
        }}
        {...stylex.props(
          stylex.defaultMarker(),
          styles.item,
          styles.row,
          isSelected && styles.selected,
          dropFolder === row.path && styles.over,
        )}
        style={{ paddingInlineStart: 4 + row.depth * 14 }}
      >
        <span
          {...stylex.props(styles.twist, !row.isFolder && styles.leaf)}
          onClick={(event) => {
            event.stopPropagation();
            if (row.isFolder && !isFilterActive) toggleFolder(row.path);
          }}
        >
          <Icon name="chevron" size={12} style={[styles.arrow, row.expanded && styles.open]} />
        </span>
        {row.isPicture && path !== null ? (
          <img
            alt=""
            draggable={false}
            loading="lazy"
            decoding="async"
            src={editor.assetUrl(path)}
            {...stylex.props(shared.checker, styles.rowThumb)}
          />
        ) : (
          <FileIcon
            path={row.path}
            isDir={row.isFolder}
            open={row.expanded}
            fallbackIcon={
              row.isFolder ? undefined : (editor.kindOf(row.path)?.icon ?? "components")
            }
            size={14}
          />
        )}
        {name}
        {isAudio && (
          <IconButton
            small
            icon={isPlayingAudio ? "stop" : "play"}
            label={isPlayingAudio ? "Stop audio preview" : "Play audio preview"}
            style={isPlayingAudio ? styles.audioActiveBtn : styles.audioTreeHoverBtn}
            onClick={(event) => {
              event.stopPropagation();
              toggleInlineAudio(row.path);
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          />
        )}
        {isStart && <Badge>{panelsUxText.assets.startSceneBadge}</Badge>}
        {row.isFolder && <span {...stylex.props(styles.folderCount)}>{row.itemCount}</span>}
      </div>
    );
  };

  const renderGridTile = (item: Item) => {
    const isSelected = selected.includes(item.path);
    const isStart = item.path === editor.project.startScene;
    const path = editor.assetPathOf(item.path);
    const isAudio = !item.isFolder && editor.kindOf(item.path)?.asset === "sound" && path !== null;
    const isPlayingAudio = isAudio && playingAudioPath === item.path;
    const name =
      renaming === item.path ? (
        <RenameBox
          parent={folderOf(item.path)}
          name={item.name}
          onDone={(next) => void editor.attempt(rename(item, next))}
        />
      ) : (
        <span {...stylex.props(shared.ellipsis, styles.label)}>
          {item.name}
          {isStart ? ` · ${panelsUxText.assets.startSceneBadge}` : ""}
        </span>
      );
    return (
      <div
        key={item.path}
        ref={setItemEl(item.path)}
        id={idOf(item.path)}
        role="option"
        aria-selected={isSelected}
        title={item.path}
        draggable={renaming === null}
        onDragStart={(event) => {
          const paths = selectedItems.some((s) => s.path === item.path)
            ? selectedItems.map((s) => s.path)
            : [item.path];
          draggedAssetPaths = paths;
          dragFiles(event, paths);
        }}
        onDragEnd={() => {
          draggedAssetPaths = [];
          setDropFolder(null);
        }}
        {...(item.isFolder ? folderDropHandlers(item.path) : {})}
        onClick={(event) => selectByClick(event, item.path)}
        onDoubleClick={() => open(item)}
        onContextMenu={() => {
          setContextTarget({ kind: "item", item });
        }}
        {...stylex.props(
          stylex.defaultMarker(),
          styles.item,
          styles.tile,
          isSelected && styles.selected,
          dropFolder === item.path && styles.over,
        )}
      >
        <div
          {...stylex.props(styles.tileThumbBox, item.isPicture && path !== null && shared.checker)}
          style={{ height: zoom }}
        >
          {item.isPicture && path !== null ? (
            <img
              alt=""
              draggable={false}
              loading="lazy"
              decoding="async"
              src={editor.assetUrl(path)}
              {...stylex.props(styles.thumb)}
            />
          ) : (
            <FileIcon
              path={item.path}
              isDir={item.isFolder}
              fallbackIcon={
                item.isFolder ? undefined : (editor.kindOf(item.path)?.icon ?? "components")
              }
              size={Math.min(28, Math.round(zoom * 0.4))}
            />
          )}
          {isAudio && (
            <IconButton
              small
              icon={isPlayingAudio ? "stop" : "play"}
              label={isPlayingAudio ? "Stop audio preview" : "Play audio preview"}
              style={[
                styles.audioTileBtn,
                isPlayingAudio ? styles.audioActiveBtn : styles.audioHoverBtn,
              ]}
              onClick={(event) => {
                event.stopPropagation();
                toggleInlineAudio(item.path);
              }}
              onDoubleClick={(event) => event.stopPropagation()}
            />
          )}
        </div>
        {name}
      </div>
    );
  };

  const folderPaneRows = useMemo(
    () =>
      buildFolderPaneRows(files, {
        emptyFolders,
        expanded: folderPaneExpanded,
        activeFolder: isFilterActive ? "" : folder,
        rootLabel: t.assets.project,
      }),
    [files, emptyFolders, folderPaneExpanded, isFilterActive, folder],
  );
  const toggleFolderPaneNode = (path: string) => {
    setFolderPaneExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const crumbs = folder === "" ? [] : folder.split("/");
  const contextItem =
    contextTarget.kind === "item"
      ? (visibleItems.find((item) => item.path === contextTarget.item.path) ?? contextTarget.item)
      : null;
  const menuGroups = menu(contextItem);

  return (
    <div {...stylex.props(styles.panel)}>
      <div {...stylex.props(shared.panelBar, styles.tools)}>
        <SearchInput
          label={t.assets.search}
          placeholder={t.assets.search}
          clearLabel={t.app.clearSearch}
          value={text}
          onChange={setText}
          onKeyDown={(event) => {
            if (isComposing(event)) return;
            if (event.key === "Escape") {
              debouncer.cancel();
              setText("");
              return;
            }
            if (event.key !== "ArrowDown" && event.key !== "Enter") return;
            event.preventDefault();
            debouncer.flush();
            const target = assetSearchTarget(
              files,
              {
                folder,
                text,
                matchesKind,
                isPicture,
                viewMode,
                kindActive: kind !== ALL,
                expanded,
              },
              primarySelected,
            );
            list.current?.focus();
            selectSingle(target);
          }}
        />
        <div {...stylex.props(styles.viewControls)}>
          <IconButton
            small
            icon="tree"
            label={t.assets.treeView}
            pressed={viewMode === "tree"}
            onClick={() => setViewMode("tree")}
          />
          <IconButton
            small
            icon="tileLayer"
            label={t.assets.gridView}
            pressed={viewMode === "grid"}
            onClick={() => setViewMode("grid")}
          />
        </div>
        <CreateMenu onAdd={(added) => void add(added)} />
      </div>
      <div {...stylex.props(styles.where)}>
        <nav aria-label={t.assets.folder} {...stylex.props(styles.crumbs, shared.small)}>
          {[t.assets.project, ...crumbs].map((part, index) => {
            const path = crumbs.slice(0, index).join("/");
            const isHere = !isFilterActive && path === folder;
            return (
              <span key={path} {...stylex.props(styles.crumbPart)}>
                {index > 0 && <span {...stylex.props(styles.crumbSep)}>/</span>}
                <Button
                  look="quiet"
                  aria-current={isHere ? "location" : undefined}
                  style={[styles.crumb, isHere && styles.here, dropFolder === path && styles.over]}
                  {...folderDropHandlers(path)}
                  onClick={() => enter(path)}
                >
                  {part}
                </Button>
              </span>
            );
          })}
        </nav>
        {/* Next to the type filter, so the search keeps its width in a narrow dock. */}
        {viewMode === "grid" && (
          <div {...stylex.props(styles.viewControls)}>
            <IconButton
              small
              icon="minus"
              label={`${t.assets.zoomOut} (${zoom}px)`}
              disabled={zoom <= THUMBNAIL_MIN_ZOOM}
              onClick={() => setZoom((z) => clampThumbnailZoom(z - THUMBNAIL_ZOOM_STEP))}
            />
            <IconButton
              small
              icon="plus"
              label={`${t.assets.zoomIn} (${zoom}px)`}
              disabled={zoom >= THUMBNAIL_MAX_ZOOM}
              onClick={() => setZoom((z) => clampThumbnailZoom(z + THUMBNAIL_ZOOM_STEP))}
            />
          </div>
        )}
        <Select
          label={t.assets.kind}
          value={kind}
          items={kindItems}
          style={styles.kind}
          onChange={setKind}
        />
      </div>
      <div
        data-assets-workspace=""
        {...stylex.props(styles.workspace, chosen && styles.workspaceWithDetails)}
      >
        <nav aria-label="Folders" data-assets-folder-pane="" {...stylex.props(styles.folderPane)}>
          {folderPaneRows.map((row) => (
            <div
              key={`fp:${row.path}`}
              data-folder-tree-row={row.path}
              {...stylex.props(
                styles.folderPaneRow,
                row.active && styles.folderPaneActive,
                dropFolder === row.path && styles.over,
              )}
              style={{ paddingInlineStart: 4 + row.depth * 12 }}
              {...folderDropHandlers(row.path)}
            >
              <button
                type="button"
                aria-label={row.expanded ? `Collapse ${row.name}` : `Expand ${row.name}`}
                disabled={!row.hasChildren || row.path === ""}
                onClick={() => toggleFolderPaneNode(row.path)}
                {...stylex.props(
                  styles.folderPaneTwist,
                  (!row.hasChildren || row.path === "") && styles.leaf,
                )}
              >
                <Icon
                  name="chevron"
                  size={12}
                  style={[styles.arrow, row.expanded && styles.open]}
                />
              </button>
              <button
                type="button"
                aria-current={row.active ? "location" : undefined}
                onClick={() => enter(row.path)}
                {...stylex.props(styles.folderPaneBtn)}
              >
                <FileIcon path={row.path} isDir open={row.expanded} size={14} />
                <span {...stylex.props(shared.grow, shared.ellipsis)}>{row.name}</span>
              </button>
            </div>
          ))}
        </nav>
        <ContextMenu
          trigger={
            <div
              ref={list}
              role={viewMode === "tree" ? "tree" : "listbox"}
              aria-label={t.assets.list}
              aria-multiselectable
              aria-activedescendant={chosen ? idOf(chosen.path) : undefined}
              tabIndex={0}
              onKeyDown={keyDown}
              onClick={(event) => {
                if (event.target === event.currentTarget) selectSingle(null);
              }}
              onContextMenu={(event) => {
                const onItem = (event.target as Element | null)?.closest(
                  '[role="treeitem"], [role="option"]',
                );
                if (!onItem) setContextTarget({ kind: "blank" });
              }}
              onDragOver={dragOver}
              onDragLeave={({ currentTarget, relatedTarget }) => {
                if (!currentTarget.contains(relatedTarget as Node | null)) {
                  setOver(false);
                  setDropFolder(null);
                }
              }}
              onDrop={drop}
              {...stylex.props(styles.list, shared.focus, isOver && styles.over)}
            >
              {visibleItems.length === 0 ? (
                <Empty>{isFilterActive ? t.assets.noMatch : t.assets.emptyFolder}</Empty>
              ) : viewMode === "tree" ? (
                <div {...stylex.props(styles.treeWrap)}>{treeRows.map(renderTreeRow)}</div>
              ) : (
                <div {...stylex.props(styles.gridWrap)}>
                  <div {...stylex.props(styles.gridMeasureWrap)} aria-hidden="true">
                    <div ref={gridMeasure} {...stylex.props(styles.gridMeasureInner)} />
                  </div>
                  {gridSections.map((section) => (
                    <section key={section.key} {...stylex.props(styles.section)}>
                      {section.title !== null && (
                        <div
                          role="presentation"
                          data-assets-sticky-heading=""
                          {...stylex.props(styles.sectionHeading)}
                        >
                          {section.title}
                        </div>
                      )}
                      <div
                        {...stylex.props(styles.grid)}
                        style={{
                          gridTemplateColumns: `repeat(${gridColumns}, minmax(0, 1fr))`,
                        }}
                      >
                        {section.items.map(renderGridTile)}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </div>
          }
        >
          {menuGroups.map((group, idx) => (
            <Fragment key={idx}>
              {idx > 0 && <MenuSeparator />}
              <MenuItems items={group} />
            </Fragment>
          ))}
        </ContextMenu>
        {chosen && (
          <>
            <div
              role="separator"
              aria-orientation="horizontal"
              data-assets-divider=""
              {...stylex.props(styles.divider)}
            />
            <Details
              key={chosen.path}
              file={chosen.path}
              isFolder={chosen.isFolder}
              owner={ownerReason}
              renamed={renamed.get(chosen.path)}
              onRename={() => startRename(chosen)}
              onDelete={() =>
                void editor.attempt(
                  remove(
                    selectedItems.some((s) => s.path === chosen.path) ? selectedItems : [chosen],
                  ),
                )
              }
            />
          </>
        )}
      </div>
      <SafeDeleteDialog
        state={safeDelete}
        onClose={() => setSafeDelete(null)}
        onConfirm={(items) => {
          setSafeDelete(null);
          void editor.attempt(performDeleteFiles(items));
        }}
      />
      <NewFolderDialog
        parentFolder={newFolderParent}
        onClose={() => setNewFolderParent(null)}
        onCreate={(path) => handleCreateFolder(path)}
      />
    </div>
  );
}
