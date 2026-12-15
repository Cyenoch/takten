import { documentKind, prefabFile } from "@takten/scene";
import * as stylex from "@stylexjs/stylex";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  Button,
  ContextMenu,
  Dialog,
  FileIcon,
  Icon,
  MenuItems,
  MenuSeparator,
  shared,
  type IconSource,
  type MenuEntry,
  type PickerItem,
  type PickerTab,
} from "../ui";
import { attachTabListWheel, scrollActiveTabIntoView } from "../ui/tabsModel";
import { color, font, motion, radius, size, space } from "../ui/tokens.stylex";
import { isOfKind, withoutEnding, type FileKind } from "./assets/kinds";
import { openCodeLocation } from "./codeIntel";
import type { CodeTab } from "./code/store";
import type { EditorService } from "./editor";
import { useEditor, useExtensions, useSession, useUi, useUnsaved } from "./hooks";
import { t } from "./messages";
import { visualTabsMessages as vt } from "./messages/visualTabs";

const TAB_DRAG_MIME = "application/x-takten-visual-tab";
const PREFAB_ENDING = prefabFile("");

const closeVisualTabHandlers = new WeakMap<EditorService, (file: string) => boolean>();

export function isVisualDocUnsaved(editor: EditorService, path: string): boolean {
  return (
    editor.connection.state.status.unsaved.includes(path) || editor.unfinished.state.files.has(path)
  );
}

/**
 * Routes a visual tab close request through the mounted `VisualDocTabs` prompt dialog when dirty,
 * failing safe on unsaved tabs when unmounted.
 */
export function requestCloseVisualTabOrPrompt(editor: EditorService, file: string): boolean {
  const handler = closeVisualTabHandlers.get(editor);
  if (handler) {
    return handler(file);
  }
  if (!editor.ui.state.openTabs.includes(file)) return false;
  if (isVisualDocUnsaved(editor, file)) return true;
  editor.closeTab(file);
  return true;
}

export interface SaveAllCodeBridge {
  readonly store: {
    readonly state: {
      readonly tabs: readonly Pick<CodeTab, "file" | "dirty" | "readOnly" | "binary">[];
    };
  };
  saveFile(file: string): Promise<boolean>;
}

const activeSaveAllByEditor = new WeakMap<
  EditorService,
  { readonly promise: Promise<void>; readonly includesCode: boolean }
>();

async function runSaveAll(
  editor: EditorService,
  codeBridge: SaveAllCodeBridge | null,
): Promise<void> {
  if (codeBridge !== null) {
    const dirtyCodeTabs = codeBridge.store.state.tabs.filter(
      (tab) => tab.dirty && !tab.readOnly && !tab.binary,
    );
    for (const tab of dirtyCodeTabs) {
      try {
        await codeBridge.saveFile(tab.file);
      } catch (error) {
        editor.report(error);
      }
    }
  }
  const { status } = editor.connection.state;
  if (status.unsaved.length + editor.unfinished.state.files.size > 0) {
    await editor.connection.request({ type: "save" });
    const left = [...editor.unfinished.state.files.values()];
    if (left.length > 0) {
      editor.notices.add({ title: t.app.notWritten, description: left.join("; ") });
    }
  }
}

/**
 * Flushes both dirty code buffers and unsaved visual session documents in one command,
 * coalescing concurrent runs per editor and isolating per-file code save errors.
 */
export function performSaveAll(
  editor: EditorService,
  codeBridge: SaveAllCodeBridge | null,
): Promise<void> {
  const active = activeSaveAllByEditor.get(editor);
  if (active && (codeBridge === null || active.includesCode)) {
    return active.promise;
  }
  const run = (async () => {
    if (active) await active.promise.catch(() => {});
    await runSaveAll(editor, codeBridge);
  })().finally(() => {
    if (activeSaveAllByEditor.get(editor)?.promise === run) {
      activeSaveAllByEditor.delete(editor);
    }
  });
  activeSaveAllByEditor.set(editor, { promise: run, includesCode: codeBridge !== null });
  return run;
}

export interface UnsavedSummary {
  readonly visualFiles: readonly string[];
  readonly codeTabs: readonly CodeTab[];
  readonly totalCount: number;
  readonly hasVisualUnsaved: boolean;
  readonly hasCodeDirty: boolean;
}

export function collectUnsavedSummary(
  visualUnsaved: ReadonlySet<string>,
  codeTabs: readonly CodeTab[],
): UnsavedSummary {
  const visualFiles = [...visualUnsaved].sort();
  const dirtyCodeTabs = codeTabs.filter((tab) => tab.dirty);
  const all = new Set<string>(visualFiles);
  for (const tab of dirtyCodeTabs) {
    all.add(tab.file);
  }
  return {
    visualFiles,
    codeTabs: dirtyCodeTabs,
    totalCount: all.size,
    hasVisualUnsaved: visualFiles.length > 0,
    hasCodeDirty: dirtyCodeTabs.length > 0,
  };
}

export function stripVisualSuffix(path: string, kind?: FileKind): string {
  if (kind) return withoutEnding(kind, path);
  return path.replace(/\.(?:scene|prefab|messages|csv|\w+\.json)$/, "");
}

/**
 * Computes short leaf tab labels, adding only as many parent directory segments as needed to
 * disambiguate colliding basenames.
 */
export function disambiguateTabLabels(
  paths: readonly string[],
  fileKinds: readonly FileKind[] = [],
  editor?: EditorService,
): ReadonlyMap<string, string> {
  const uniquePaths = [...new Set(paths)];
  const segmentsByPath = new Map<string, readonly string[]>();
  const depths = new Map<string, number>();
  const labels = new Map<string, string>();

  for (const path of uniquePaths) {
    const kind = fileKinds.find((candidate) => isOfKind(candidate, path, editor));
    const base = stripVisualSuffix(path, kind);
    const parts = base.split("/").filter((part) => part.length > 0);
    segmentsByPath.set(path, parts.length > 0 ? parts : [path]);
    depths.set(path, 1);
  }

  const labelAtDepth = (path: string, depth: number): string => {
    const parts = segmentsByPath.get(path)!;
    if (depth > parts.length) return path;
    return parts.slice(parts.length - depth).join("/");
  };

  for (let round = 0; round < 32; round++) {
    const buckets = new Map<string, string[]>();
    for (const path of uniquePaths) {
      const label = labelAtDepth(path, depths.get(path)!);
      labels.set(path, label);
      const list = buckets.get(label);
      if (list) list.push(path);
      else buckets.set(label, [path]);
    }
    let expanded = false;
    for (const group of buckets.values()) {
      if (group.length <= 1) continue;
      for (const path of group) {
        const cur = depths.get(path)!;
        const max = segmentsByPath.get(path)!.length + 1;
        if (cur < max) {
          depths.set(path, cur + 1);
          expanded = true;
        }
      }
    }
    if (!expanded) break;
  }

  return labels;
}

export function computeTabDropIndex(
  fromIndex: number,
  targetIndex: number,
  side: "before" | "after",
): number {
  const rawInsertion = side === "before" ? targetIndex : targetIndex + 1;
  return fromIndex < rawInsertion ? rawInsertion - 1 : rawInsertion;
}

export function resolveVisualTabDropIndicator(
  openTabs: readonly string[],
  dragPath: string | null,
  targetIndex: number,
  side: "before" | "after",
): { readonly index: number; readonly side: "before" | "after" } | null {
  if (dragPath === null) return null;
  const fromIndex = openTabs.indexOf(dragPath);
  if (fromIndex < 0 || fromIndex === targetIndex) return null;
  if (computeTabDropIndex(fromIndex, targetIndex, side) === fromIndex) return null;
  return { index: targetIndex, side };
}

export function buildVisualTabMenuItems({
  path,
  index,
  openTabs,
  onClose,
  onCloseOthers,
  onCloseRight,
  onRevealInAssets,
  onOpenInCode,
}: {
  readonly path: string;
  readonly index: number;
  readonly openTabs: readonly string[];
  onClose(path: string): void;
  onCloseOthers(path: string): void;
  onCloseRight(path: string): void;
  onRevealInAssets(path: string): void;
  onOpenInCode(path: string): void;
}): {
  readonly closeActions: readonly MenuEntry[];
  readonly navigationActions: readonly MenuEntry[];
} {
  const closeActions: readonly MenuEntry[] = [
    {
      id: "tab.close",
      title: vt.contextMenu.close,
      icon: "close",
      run: () => onClose(path),
    },
    {
      id: "tab.closeOthers",
      title: vt.contextMenu.closeOthers,
      disabled: openTabs.length <= 1,
      run: () => onCloseOthers(path),
    },
    {
      id: "tab.closeRight",
      title: vt.contextMenu.closeRight,
      disabled: index < 0 || index >= openTabs.length - 1,
      run: () => onCloseRight(path),
    },
  ];
  const navigationActions: readonly MenuEntry[] = [
    {
      id: "tab.revealInAssets",
      title: vt.contextMenu.revealInAssets,
      icon: "search",
      run: () => onRevealInAssets(path),
    },
    {
      id: "tab.openInCode",
      title: vt.contextMenu.openInCode,
      icon: "code",
      run: () => onOpenInCode(path),
    },
  ];
  return { closeActions, navigationActions };
}

type DocumentScope = "scene" | "prefab" | "data";

function classifyDocumentScope(kind: FileKind, path: string): DocumentScope {
  if (kind.files === ".scene" || documentKind(path) === "scene") return "scene";
  if (kind.files === PREFAB_ENDING || documentKind(path) === "prefab") return "prefab";
  return "data";
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface DocumentSwitcherModel {
  readonly tabs: readonly PickerTab[];
  readonly defaultTab: "browse";
  readonly first: readonly PickerItem[];
  readonly items: readonly PickerItem[];
  readonly labelsByPath: ReadonlyMap<string, string>;
  readonly fullLabelsByPath: ReadonlyMap<string, string>;
  readonly iconsByPath: ReadonlyMap<string, IconSource>;
}

/**
 * Builds `DocumentMenu` picker tabs, folder-grouped sections, short leaf names, `Entry` badge,
 * fixed spatial order, and cross-tab searchable items.
 */
export function buildDocumentSwitcherModel({
  files,
  fileKinds,
  canOpen,
  matchesKind,
  startScene,
  unsaved,
  recentFiles,
}: {
  readonly files: readonly string[];
  readonly fileKinds: readonly FileKind[];
  readonly canOpen: (path: string) => boolean;
  readonly matchesKind: (kind: FileKind, path: string) => boolean;
  readonly startScene: string;
  readonly unsaved: ReadonlySet<string>;
  readonly recentFiles: readonly string[];
}): DocumentSwitcherModel {
  const labelsByPath = new Map<string, string>();
  const fullLabelsByPath = new Map<string, string>();
  const iconsByPath = new Map<string, IconSource>();

  interface Entry {
    readonly item: PickerItem;
    readonly scope: DocumentScope;
    readonly group: string;
    readonly leaf: string;
    readonly path: string;
  }

  const seen = new Set<string>();
  const entries: Entry[] = [];

  for (const path of [...files].sort(compareText)) {
    if (seen.has(path) || !canOpen(path)) continue;
    const kind = fileKinds.find((candidate) => matchesKind(candidate, path));
    if (!kind) continue;
    seen.add(path);

    const fullLabel = withoutEnding(kind, path);
    const slash = fullLabel.lastIndexOf("/");
    const folder = slash >= 0 ? fullLabel.slice(0, slash) : "";
    const leaf = slash >= 0 ? fullLabel.slice(slash + 1) : fullLabel;
    const group = folder !== "" ? folder : kind.title;
    const scope = classifyDocumentScope(kind, path);
    const isStart = startScene !== "" && path === startScene;
    const isDirty = unsaved.has(path);
    const hint =
      isStart && isDirty
        ? `${vt.entryBadge} · ${t.app.unsaved}`
        : isStart
          ? vt.entryBadge
          : isDirty
            ? t.app.unsaved
            : undefined;

    labelsByPath.set(path, leaf);
    fullLabelsByPath.set(path, fullLabel);
    iconsByPath.set(path, kind.icon);

    entries.push({
      scope,
      group,
      leaf,
      path,
      item: {
        id: path,
        title: leaf,
        keywords: `${path} ${kind.title}${isStart ? ` ${vt.entryBadge} startScene` : ""}`,
        icon: kind.icon,
        fileIconPath: path,
        group,
        tag: kind.title,
        ...(hint !== undefined && { hint }),
      },
    });
  }

  entries.sort(
    (a, b) =>
      compareText(a.group, b.group) || compareText(a.leaf, b.leaf) || compareText(a.path, b.path),
  );

  const canonical = entries.map((entry) => entry.item);
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));

  const browseItems = entries.map((entry) => ({ ...entry.item, tab: "browse" }));
  const sceneItems = entries
    .filter((entry) => entry.scope === "scene")
    .map((entry) => ({ ...entry.item, tab: "scene" }));
  const prefabItems = entries
    .filter((entry) => entry.scope === "prefab")
    .map((entry) => ({ ...entry.item, tab: "prefab" }));
  const dataItems = entries
    .filter((entry) => entry.scope === "data")
    .map((entry) => ({ ...entry.item, tab: "data" }));

  const recentItems: PickerItem[] = [];
  const seenRecent = new Set<string>();
  for (const path of recentFiles) {
    if (seenRecent.has(path)) continue;
    const found = byPath.get(path);
    if (!found) continue;
    seenRecent.add(path);
    recentItems.push({
      ...found.item,
      group: vt.switcher.recentGroup,
      tab: "recent",
    });
  }

  return {
    tabs: [
      { id: "browse", label: vt.switcher.all, count: browseItems.length },
      { id: "scene", label: vt.switcher.scenes, count: sceneItems.length },
      { id: "prefab", label: vt.switcher.prefabs, count: prefabItems.length },
      { id: "data", label: vt.switcher.data, count: dataItems.length },
      { id: "recent", label: vt.switcher.recent, count: recentItems.length },
    ],
    defaultTab: "browse",
    first: [...browseItems, ...sceneItems, ...prefabItems, ...dataItems, ...recentItems],
    items: canonical,
    labelsByPath,
    fullLabelsByPath,
    iconsByPath,
  };
}

const styles = stylex.create({
  strip: {
    flexShrink: 0,
    display: "flex",
    alignItems: "stretch",
    height: size.tab,
    minWidth: 0,
    overflowX: "auto",
    overflowY: "hidden",
    scrollbarWidth: "none",
    backgroundColor: color.frame,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    borderStartStartRadius: radius.panel,
    borderStartEndRadius: radius.panel,
    userSelect: "none",
  },
  tab: {
    position: "relative",
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
    maxWidth: 200,
    paddingInline: space.l,
    borderRightWidth: 1,
    borderRightStyle: "solid",
    borderRightColor: color.line,
    backgroundColor: { default: "transparent", ":hover": color.hover },
    color: { default: color.muted, ":hover": color.ink },
    cursor: "default",
    userSelect: "none",
    fontSize: size.small,
    whiteSpace: "nowrap",
    transitionProperty: "color, background-color",
    transitionDuration: motion.fast,
  },
  tabActive: {
    backgroundColor: { default: color.panel, ":hover": color.panel },
    color: color.ink,
    fontWeight: font.strong,
    boxShadow: `inset 0 2px 0 ${color.accent}`,
  },
  tabDragging: {
    opacity: 0.48,
  },
  dropBefore: {
    boxShadow: `inset 2px 0 0 ${color.accent}`,
  },
  dropAfter: {
    boxShadow: `inset -2px 0 0 ${color.accent}`,
  },
  label: {
    minWidth: 0,
  },
  entryBadge: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    height: 15,
    paddingInline: space.xs,
    borderRadius: radius.sm,
    backgroundColor: color.accentSoft,
    color: color.accent,
    fontSize: "10px",
    fontWeight: font.strong,
    lineHeight: 1,
  },
  dirtyDot: {
    flexShrink: 0,
    width: 6,
    height: 6,
    borderRadius: "50%",
    backgroundColor: color.accent,
  },
  closeBtn: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 16,
    height: 16,
    borderRadius: radius.sm,
    color: color.muted,
    cursor: "default",
    ":hover": {
      backgroundColor: color.pressed,
      color: color.ink,
    },
  },
  dialogBody: {
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    padding: space.xl,
  },
  dialogMessage: {
    margin: 0,
    color: color.ink,
    lineHeight: 1.5,
  },
  dialogActions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: space.s,
  },
});

/** Horizontal 30px multi-document tab strip mounted above the visual viewport. */
export function VisualDocTabs() {
  const editor = useEditor();
  const openTabs = useUi((state) => state.openTabs);
  const activeFile = useUi((state) => state.file);
  const fileKinds = useExtensions((state) => state.fileKinds);
  const sessionStartScene = useSession((state) => state.startScene);
  const unsaved = useUnsaved();
  const startScene = sessionStartScene || editor.project.startScene;

  const listRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const dragPathRef = useRef<string | null>(null);
  const [draggingPath, setDraggingPath] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{
    readonly index: number;
    readonly side: "before" | "after";
  } | null>(null);
  const [confirmCloseFile, setConfirmCloseFile] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const confirmCloseFileRef = useRef<string | null>(null);
  const confirmBusyRef = useRef(false);
  const requestCloseTabRef = useRef<(path: string) => boolean>(() => false);

  const requestCloseTab = useCallback(
    (path: string) => {
      if (!editor.ui.state.openTabs.includes(path)) return false;
      if (!isVisualDocUnsaved(editor, path)) {
        editor.closeTab(path);
        return true;
      }
      if (confirmCloseFileRef.current !== null || confirmBusyRef.current) return true;
      confirmCloseFileRef.current = path;
      setConfirmCloseFile(path);
      return true;
    },
    [editor],
  );
  requestCloseTabRef.current = requestCloseTab;

  useEffect(() => {
    const handler = (file: string): boolean => requestCloseTabRef.current(file);
    closeVisualTabHandlers.set(editor, handler);
    return () => {
      if (closeVisualTabHandlers.get(editor) === handler) {
        closeVisualTabHandlers.delete(editor);
      }
    };
  }, [editor]);

  useEffect(() => {
    if (
      confirmCloseFile !== null &&
      !confirmBusyRef.current &&
      !openTabs.includes(confirmCloseFile)
    ) {
      confirmCloseFileRef.current = null;
      setConfirmCloseFile(null);
    }
  }, [confirmCloseFile, openTabs]);

  useEffect(() => attachTabListWheel(listRef.current), [openTabs.length]);

  const tabOrderKey = openTabs.join("\0");
  useEffect(() => {
    scrollActiveTabIntoView(listRef.current);
  }, [activeFile, tabOrderKey]);

  const labels = useMemo(
    () => disambiguateTabLabels(openTabs, fileKinds, editor),
    [openTabs, fileKinds, editor],
  );

  if (openTabs.length === 0) return null;

  const hasActiveInTabs = activeFile !== null && openTabs.includes(activeFile);

  const focusAndActivateTab = (targetIndex: number) => {
    const targetPath = openTabs[targetIndex];
    if (targetPath === undefined) return;
    tabRefs.current.get(targetPath)?.focus();
    if (targetPath !== activeFile) editor.open(targetPath);
  };

  const cancelConfirmClose = () => {
    if (confirmBusyRef.current) return;
    confirmCloseFileRef.current = null;
    setConfirmCloseFile(null);
  };

  const closeAndSave = async () => {
    const target = confirmCloseFileRef.current;
    if (target === null || confirmBusyRef.current) return;
    confirmBusyRef.current = true;
    setConfirmBusy(true);
    try {
      const ok = await editor.attempt(performSaveAll(editor, null));
      if (ok && !isVisualDocUnsaved(editor, target)) {
        confirmCloseFileRef.current = null;
        setConfirmCloseFile(null);
        editor.closeTab(target);
      }
    } finally {
      confirmBusyRef.current = false;
      setConfirmBusy(false);
    }
  };

  const closeWithoutSave = () => {
    const target = confirmCloseFileRef.current;
    if (target === null || confirmBusyRef.current) return;
    confirmCloseFileRef.current = null;
    setConfirmCloseFile(null);
    editor.closeTab(target);
  };

  return (
    <>
      <div
        ref={listRef}
        role="tablist"
        aria-label={vt.stripLabel}
        data-visual-tabs=""
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDropIndicator(null);
          }
        }}
        {...stylex.props(styles.strip)}
      >
        {openTabs.map((path, index) => {
          const isActive = path === activeFile;
          const isStart = startScene !== "" && path === startScene;
          const isDirty = unsaved.has(path);
          const kind = fileKinds.find((candidate) => isOfKind(candidate, path, editor));
          const label = labels.get(path) ?? stripVisualSuffix(path, kind);
          const tooltip = isStart ? `${path} (${vt.entryTooltip})` : path;
          const { closeActions, navigationActions } = buildVisualTabMenuItems({
            path,
            index,
            openTabs,
            onClose: (target) => requestCloseTab(target),
            onCloseOthers: (target) => editor.closeOtherTabs(target),
            onCloseRight: (target) => editor.closeTabsToRight(target),
            onRevealInAssets: (target) => editor.focusAsset(target),
            onOpenInCode: (target) => openCodeLocation(editor, { file: target }),
          });
          const isDropBefore = dropIndicator?.index === index && dropIndicator.side === "before";
          const isDropAfter = dropIndicator?.index === index && dropIndicator.side === "after";
          const rovingTabIndex = isActive || (!hasActiveInTabs && index === 0) ? 0 : -1;

          return (
            <ContextMenu
              key={path}
              trigger={
                <div
                  ref={(node) => {
                    if (node) tabRefs.current.set(path, node);
                    else tabRefs.current.delete(path);
                  }}
                  role="tab"
                  tabIndex={rovingTabIndex}
                  aria-selected={isActive}
                  data-visual-tab={path}
                  data-active={isActive || undefined}
                  title={tooltip}
                  draggable
                  onClick={() => {
                    if (path !== activeFile) editor.open(path);
                  }}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "ArrowRight") {
                      event.preventDefault();
                      focusAndActivateTab((index + 1) % openTabs.length);
                    } else if (event.key === "ArrowLeft") {
                      event.preventDefault();
                      focusAndActivateTab((index - 1 + openTabs.length) % openTabs.length);
                    } else if (event.key === "Home") {
                      event.preventDefault();
                      focusAndActivateTab(0);
                    } else if (event.key === "End") {
                      event.preventDefault();
                      focusAndActivateTab(openTabs.length - 1);
                    } else if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      if (path !== activeFile) editor.open(path);
                    }
                  }}
                  onMouseDown={(event) => {
                    if (event.button === 1) event.preventDefault();
                  }}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault();
                      event.stopPropagation();
                      requestCloseTab(path);
                    }
                  }}
                  onDragStart={(event) => {
                    dragPathRef.current = path;
                    setDraggingPath(path);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData(TAB_DRAG_MIME, path);
                  }}
                  onDragOver={(event) => {
                    const dragPath = dragPathRef.current;
                    const hasTabDrag =
                      dragPath !== null || event.dataTransfer.types.includes(TAB_DRAG_MIME);
                    if (!hasTabDrag) return;
                    const rect = event.currentTarget.getBoundingClientRect();
                    const side: "before" | "after" =
                      event.clientX - rect.left < rect.width / 2 ? "before" : "after";
                    const nextIndicator = resolveVisualTabDropIndicator(
                      openTabs,
                      dragPath,
                      index,
                      side,
                    );
                    if (nextIndicator === null) {
                      setDropIndicator((prev) => (prev === null ? null : null));
                      return;
                    }
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    setDropIndicator((prev) =>
                      prev?.index === nextIndicator.index && prev.side === nextIndicator.side
                        ? prev
                        : nextIndicator,
                    );
                  }}
                  onDrop={(event) => {
                    const dragPath =
                      dragPathRef.current ?? (event.dataTransfer.getData(TAB_DRAG_MIME) || null);
                    const side = dropIndicator?.index === index ? dropIndicator.side : "before";
                    dragPathRef.current = null;
                    setDraggingPath(null);
                    setDropIndicator(null);
                    if (dragPath === null) return;
                    const fromIndex = openTabs.indexOf(dragPath);
                    if (fromIndex < 0) return;
                    event.preventDefault();
                    const toIndex = computeTabDropIndex(fromIndex, index, side);
                    editor.reorderTab(fromIndex, toIndex);
                  }}
                  onDragEnd={() => {
                    dragPathRef.current = null;
                    setDraggingPath(null);
                    setDropIndicator(null);
                  }}
                  {...stylex.props(
                    styles.tab,
                    shared.focus,
                    isActive && styles.tabActive,
                    draggingPath === path && styles.tabDragging,
                    isDropBefore && styles.dropBefore,
                    isDropAfter && styles.dropAfter,
                  )}
                >
                  <FileIcon path={path} fallbackIcon={kind?.icon} size={13} />
                  <span {...stylex.props(shared.ellipsis, styles.label)}>{label}</span>
                  {isStart && (
                    <span data-entry-badge="" {...stylex.props(styles.entryBadge)}>
                      {vt.entryBadge}
                    </span>
                  )}
                  {isDirty && (
                    <span
                      role="img"
                      aria-label={t.app.unsaved}
                      data-dirty-dot=""
                      {...stylex.props(styles.dirtyDot)}
                    />
                  )}
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={vt.closeTab(label)}
                    onMouseDown={(event) => event.stopPropagation()}
                    onAuxClick={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      requestCloseTab(path);
                    }}
                    {...stylex.props(styles.closeBtn, shared.focus)}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              }
            >
              <MenuItems items={closeActions} />
              <MenuSeparator />
              <MenuItems items={navigationActions} />
            </ContextMenu>
          );
        })}
      </div>

      <Dialog
        label={vt.closeUnsavedDialog.title}
        titled
        open={confirmCloseFile !== null}
        onClose={cancelConfirmClose}
      >
        {confirmCloseFile !== null && (
          <div {...stylex.props(styles.dialogBody)}>
            <p {...stylex.props(styles.dialogMessage)}>
              {vt.closeUnsavedDialog.message(confirmCloseFile)}
            </p>
            <div {...stylex.props(styles.dialogActions)}>
              <Button
                look="quiet"
                type="button"
                disabled={confirmBusy}
                onClick={cancelConfirmClose}
              >
                {vt.closeUnsavedDialog.cancel}
              </Button>
              <Button look="plain" type="button" disabled={confirmBusy} onClick={closeWithoutSave}>
                {vt.closeUnsavedDialog.closeOnly}
              </Button>
              <Button
                look="primary"
                type="button"
                disabled={confirmBusy}
                onClick={() => void closeAndSave()}
              >
                {vt.closeUnsavedDialog.saveAndClose}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </>
  );
}
