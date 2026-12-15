import { CommandError } from "@takten/commands";
import { RequestError } from "@takten/session/client";
import * as stylex from "@stylexjs/stylex";
import { useForm } from "@tanstack/react-form";
import { Schema } from "effect";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import type { CodeTreeEntry } from "../../codeRoutes";
import type { GitFileStatus } from "../../git";
import {
  Button,
  ContextMenu,
  Dialog,
  FileIcon,
  FormError,
  Icon,
  IconButton,
  isComposing,
  isProjectPath,
  issueText,
  Menu,
  MenuItems,
  SearchInput,
  shared,
  TextInput,
  useScrollFade,
  type MenuEntry,
} from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { useOptionalDesktopBridge } from "../app";
import { desktopChannel } from "../codeChannel";
import { openCodeLocation } from "../codeIntel";
import { useEditor, useUi, useUnsaved } from "../hooks";
import { t } from "../messages";
import { useStore } from "../store";
import { useWindowChrome } from "../windowChrome";
import { useCodeBridge } from "./context";
import { isNoiseTreePath } from "./quickOpenModel";

export interface FilesEntryMenuContext {
  readonly entry: CodeTreeEntry;
  readonly isDesktop: boolean;
  readonly platform: "darwin" | "win32" | "linux" | null;
  readonly canOpenVisual: boolean;
  readonly onOpenSource: () => void;
  readonly onOpenVisual: () => void;
  readonly onOpenExternal: () => void;
  readonly onReveal: () => void;
  readonly onNewFile: () => void;
  readonly onNewDir: () => void;
  readonly onRename: () => void;
  readonly onDelete: () => void;
}

export function buildFilesEntryMenuItems(ctx: FilesEntryMenuContext): MenuEntry[] {
  const { entry } = ctx;
  const isDir = entry.kind === "dir";
  const items: MenuEntry[] = [];
  if (!isDir) {
    items.push({
      id: "open-source",
      title: "Open source",
      icon: "code",
      run: ctx.onOpenSource,
    });
  }
  if (!isDir && entry.managed && ctx.canOpenVisual) {
    items.push({
      id: "open-visual",
      title: "Open in visual editor",
      icon: "scene",
      run: ctx.onOpenVisual,
    });
  }
  if (!isDir) {
    items.push({
      id: "open-external",
      title: "Open in external editor",
      icon: "open",
      run: ctx.onOpenExternal,
    });
  }
  if (ctx.isDesktop) {
    items.push({
      id: "reveal-in-os",
      title: revealActionLabel(ctx.platform),
      icon: "open",
      run: ctx.onReveal,
    });
  }
  if (isDir && !entry.readOnly) {
    items.push({
      id: "new-file",
      title: "New file here",
      icon: "plus",
      run: ctx.onNewFile,
    });
    items.push({
      id: "new-dir",
      title: "New folder here",
      icon: "group",
      run: ctx.onNewDir,
    });
  }
  if (!entry.readOnly) {
    items.push({
      id: "rename",
      title: "Rename",
      icon: "edit",
      run: ctx.onRename,
    });
    items.push({
      id: "delete",
      title: "Delete",
      icon: "trash",
      run: ctx.onDelete,
    });
  }
  return items;
}

export function revealActionLabel(platform: "darwin" | "win32" | "linux" | null): string {
  if (platform === "darwin") return "Reveal in Finder";
  if (platform === "win32") return "Reveal in Explorer";
  if (platform === "linux") return "Reveal in File Manager";
  const navPlatform = globalThis.navigator?.platform ?? "";
  if (/Mac/i.test(navPlatform)) return "Reveal in Finder";
  if (/Win/i.test(navPlatform)) return "Reveal in Explorer";
  return "Reveal in File Manager";
}

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
  },
  list: {
    flex: "1 1 0",
    minHeight: 0,
    overflowY: "auto",
    paddingBlock: space.xs,
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    height: size.row,
    paddingRight: space.s,
    cursor: "pointer",
    userSelect: "none",
    fontSize: size.small,
    color: color.ink,
    ":hover": {
      backgroundColor: color.hover,
    },
  },
  rowActive: {
    backgroundColor: color.accentSoft,
    fontWeight: font.strong,
  },
  rowCursor: {
    backgroundColor: color.hover,
    outlineWidth: 1,
    outlineStyle: "solid",
    outlineColor: color.accent,
    outlineOffset: -1,
  },
  rowMuted: {
    color: color.muted,
  },
  chevron: {
    flexShrink: 0,
    display: "inline-flex",
    width: 14,
    justifyContent: "center",
    color: color.muted,
  },
  chevronOpen: {
    transform: "rotate(90deg)",
  },
  dirtyDot: {
    flexShrink: 0,
    width: 6,
    height: 6,
    borderRadius: "50%",
    backgroundColor: color.accent,
  },
  tag: {
    flexShrink: 0,
    paddingInline: space.xs,
    borderRadius: radius.control,
    backgroundColor: color.field,
    color: color.muted,
    fontSize: "10px",
  },
  gitBadge: {
    flexShrink: 0,
    fontFamily: font.code,
    fontSize: size.small,
    fontWeight: font.strong,
  },
  gitAdded: { color: color.success },
  gitModified: { color: color.warning },
  gitDeleted: { color: color.error },
  rowMenuBtn: {
    display: {
      default: "none",
      "[aria-expanded=true]": "inline-flex",
      [stylex.when.ancestor(":hover")]: "inline-flex",
      [stylex.when.ancestor(":focus-within")]: "inline-flex",
    },
  },
  empty: {
    padding: space.l,
    color: color.muted,
    fontSize: size.small,
  },
  dialogForm: {
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    padding: space.xl,
  },
  dialogMessage: {
    margin: 0,
    color: color.ink,
    fontSize: size.text,
    overflowWrap: "anywhere",
  },
  dialogActions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: space.s,
    paddingTop: space.xs,
  },
});

interface FileTreeNode {
  readonly entry: CodeTreeEntry;
  readonly depth: number;
  readonly children: FileTreeNode[];
}

type FilesDialogState =
  | { readonly kind: "create"; readonly entryKind: "file" | "dir"; readonly initialPath: string }
  | { readonly kind: "rename"; readonly entry: CodeTreeEntry }
  | { readonly kind: "delete"; readonly entry: CodeTreeEntry };

const MAX_PROJECT_PATH_LENGTH = 1024;

function normalizeEntryPath(raw: string): string {
  return raw.trim().replace(/\/+$/g, "");
}

function formatDialogError(error: unknown): string {
  if (error instanceof RequestError || error instanceof CommandError) {
    const mapped = (t.error as Readonly<Record<string, string>>)[error.code];
    return mapped ?? error.message;
  }
  if (error instanceof Error) {
    const stripped = error.message.replace(/^\/_editor\/[^:]+:\s*/, "").trim();
    if (stripped.startsWith("{")) {
      try {
        const parsed = JSON.parse(stripped) as {
          readonly error?: unknown;
          readonly code?: unknown;
        };
        if (typeof parsed.error === "string" && parsed.error !== "") {
          const mapped =
            typeof parsed.code === "string"
              ? (t.error as Readonly<Record<string, string>>)[parsed.code]
              : undefined;
          return mapped ? `${mapped}: ${parsed.error}` : parsed.error;
        }
      } catch {
        // Fall through to plain message.
      }
    }
    return stripped || error.message;
  }
  return String(error);
}

const codeEntryPathSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.String.check(
      Schema.makeFilter((value) => {
        const trimmed = value.trim();
        if (trimmed === "") return t.validation.emptyName;
        if (trimmed.startsWith("/")) return t.validation.invalidPath;
        if (trimmed.length > MAX_PROJECT_PATH_LENGTH) return t.validation.invalidPath;
        if (/[\\\0:]/.test(trimmed)) return t.validation.invalidPath;
        if (trimmed.endsWith("/")) return t.validation.emptyName;
        const clean = normalizeEntryPath(trimmed);
        if (clean === "") return t.validation.emptyName;
        if (!isProjectPath(clean)) return t.validation.invalidPath;
        return true;
      }),
    ),
  }),
);

function sortNodes(nodes: FileTreeNode[]): void {
  nodes.sort((a, b) => (a.entry.muted ? 1 : 0) - (b.entry.muted ? 1 : 0));
  for (const node of nodes) {
    if (node.children.length > 0) sortNodes(node.children);
  }
}

function buildFileTree(entries: readonly CodeTreeEntry[]): FileTreeNode[] {
  const byPath = new Map<string, FileTreeNode>();
  const roots: FileTreeNode[] = [];
  for (const entry of entries) {
    if (isNoiseTreePath(entry.path)) continue;
    const parts = entry.path.split("/");
    const node: FileTreeNode = { entry, depth: parts.length - 1, children: [] };
    byPath.set(entry.path, node);
    if (parts.length === 1) {
      roots.push(node);
    } else {
      const parentPath = parts.slice(0, -1).join("/");
      const parent = byPath.get(parentPath);
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
  }
  sortNodes(roots);
  return roots;
}

function computeVisibleFileRows(
  entries: readonly CodeTreeEntry[],
  expanded: ReadonlySet<string>,
  filterText: string,
): FileTreeNode[] {
  const roots = buildFileTree(entries);
  const needle = filterText.trim().toLowerCase();
  const flat: FileTreeNode[] = [];

  if (needle === "") {
    const visit = (nodes: readonly FileTreeNode[]) => {
      for (const node of nodes) {
        flat.push(node);
        if (
          node.entry.kind === "dir" &&
          node.entry.expandChildren !== false &&
          expanded.has(node.entry.path)
        ) {
          visit(node.children);
        }
      }
    };
    visit(roots);
    return flat;
  }

  const filterNodes = (nodes: readonly FileTreeNode[]): FileTreeNode[] => {
    const kept: FileTreeNode[] = [];
    for (const node of nodes) {
      const children = filterNodes(node.children);
      const selfMatch =
        node.entry.path.toLowerCase().includes(needle) ||
        node.entry.name.toLowerCase().includes(needle);
      if (selfMatch || children.length > 0) {
        kept.push({ entry: node.entry, depth: node.depth, children });
      }
    }
    return kept;
  };

  const visitFiltered = (nodes: readonly FileTreeNode[]) => {
    for (const node of nodes) {
      flat.push(node);
      if (node.children.length > 0) {
        visitFiltered(node.children);
      }
    }
  };

  visitFiltered(filterNodes(roots));
  return flat;
}

function ancestorDirsOf(path: string): string[] {
  const parts = path.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    out.push(parts.slice(0, i).join("/"));
  }
  return out;
}

type FileTreeNavAction =
  | { readonly kind: "cursor"; readonly path: string }
  | { readonly kind: "toggle"; readonly path: string; readonly expand: boolean }
  | { readonly kind: "open"; readonly entry: CodeTreeEntry }
  | { readonly kind: "rename"; readonly entry: CodeTreeEntry }
  | { readonly kind: "delete"; readonly entry: CodeTreeEntry }
  | { readonly kind: "noop" };

function resolveFileTreeKeyAction(
  rows: readonly FileTreeNode[],
  currentPath: string | null,
  event: {
    readonly key: string;
    readonly metaKey?: boolean;
    readonly ctrlKey?: boolean;
    readonly altKey?: boolean;
  },
  options: {
    readonly expanded: ReadonlySet<string>;
    readonly isFiltering: boolean;
  },
): FileTreeNavAction | null {
  if (event.altKey) return null;
  const mod = Boolean(event.metaKey || event.ctrlKey);
  if (mod && event.key !== "Backspace") return null;

  const at = currentPath === null ? -1 : rows.findIndex((row) => row.entry.path === currentPath);
  const row = at >= 0 ? rows[at] : undefined;

  if (event.key === "ArrowDown") {
    const target = rows[at + 1] ?? row ?? rows[0];
    return target ? { kind: "cursor", path: target.entry.path } : { kind: "noop" };
  }
  if (event.key === "ArrowUp") {
    const target = rows[at - 1] ?? row ?? rows.at(-1);
    return target ? { kind: "cursor", path: target.entry.path } : { kind: "noop" };
  }
  if (event.key === "Home") {
    const target = rows[0];
    return target ? { kind: "cursor", path: target.entry.path } : { kind: "noop" };
  }
  if (event.key === "End") {
    const target = rows.at(-1);
    return target ? { kind: "cursor", path: target.entry.path } : { kind: "noop" };
  }
  if (event.key === "Backspace") {
    if (mod && row && !row.entry.readOnly) {
      return { kind: "delete", entry: row.entry };
    }
    return { kind: "noop" };
  }
  if (event.key === "Delete") {
    return row && !row.entry.readOnly ? { kind: "delete", entry: row.entry } : { kind: "noop" };
  }
  if (event.key === "F2") {
    return row && !row.entry.readOnly ? { kind: "rename", entry: row.entry } : { kind: "noop" };
  }
  if (!row) {
    return event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Enter"
      ? { kind: "noop" }
      : null;
  }

  if (event.key === "ArrowRight") {
    if (row.entry.kind === "dir" && row.entry.expandChildren !== false) {
      const isOpen = options.isFiltering || options.expanded.has(row.entry.path);
      if (!isOpen) return { kind: "toggle", path: row.entry.path, expand: true };
      const child = rows[at + 1];
      if (child && child.depth > row.depth) return { kind: "cursor", path: child.entry.path };
    }
    return { kind: "noop" };
  }
  if (event.key === "ArrowLeft") {
    if (
      row.entry.kind === "dir" &&
      row.entry.expandChildren !== false &&
      !options.isFiltering &&
      options.expanded.has(row.entry.path)
    ) {
      return { kind: "toggle", path: row.entry.path, expand: false };
    }
    const parent = rows.slice(0, at).findLast((other) => other.depth < row.depth);
    return parent ? { kind: "cursor", path: parent.entry.path } : { kind: "noop" };
  }
  if (event.key === "Enter") {
    return { kind: "open", entry: row.entry };
  }
  return null;
}

function PathDialogForm({
  initialPath,
  mode,
  entryKind,
  onCancel,
  onSubmittingChange,
  onSubmitPath,
}: {
  readonly initialPath: string;
  readonly mode: "create" | "rename";
  readonly entryKind: "file" | "dir";
  onCancel(): void;
  onSubmittingChange(submitting: boolean): void;
  onSubmitPath(cleanPath: string): Promise<void>;
}) {
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const form = useForm({
    defaultValues: { path: initialPath },
    validators: {
      onChange: codeEntryPathSchema,
      onSubmit: codeEntryPathSchema,
    },
    onSubmit: async ({ value }) => {
      if (submittingRef.current) return;
      const clean = normalizeEntryPath(value.path);
      if (mode === "rename" && clean === initialPath) {
        onCancel();
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      onSubmittingChange(true);
      setServerError(null);
      try {
        await onSubmitPath(clean);
      } catch (error) {
        setServerError(formatDialogError(error));
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
        onSubmittingChange(false);
      }
    },
  });

  const fieldLabel =
    mode === "rename"
      ? "Rename path"
      : entryKind === "file"
        ? "New file path (relative to project root)"
        : "New folder path (relative to project root)";
  const placeholder = entryKind === "file" ? "src/example.ts" : "src/utils";

  return (
    <form
      onKeyDown={(event) => {
        if (submittingRef.current && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (!isComposing(event)) return;
        if (event.key === "Escape") event.stopPropagation();
        else if (event.key === "Enter") event.preventDefault();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (submittingRef.current) return;
        void form.handleSubmit();
      }}
      {...stylex.props(styles.dialogForm)}
    >
      <form.Field name="path">
        {(field) => {
          const error =
            field.state.meta.isTouched || form.state.submissionAttempts > 0
              ? issueText(field.state.meta.errors)
              : null;
          const visibleError = error ?? serverError;
          return (
            <>
              <TextInput
                autoFocus
                disabled={submitting}
                label={fieldLabel}
                placeholder={placeholder}
                value={field.state.value}
                invalid={visibleError !== null}
                onBlur={() => {
                  field.handleBlur();
                  void field.validate("change");
                }}
                onChange={(next) => {
                  if (serverError !== null) setServerError(null);
                  field.handleChange(next);
                }}
                onFocus={(event) => {
                  const val = event.currentTarget.value;
                  if (mode === "rename") {
                    const slash = val.lastIndexOf("/");
                    const start = slash + 1;
                    const dot = entryKind === "file" ? val.indexOf(".", start) : -1;
                    const end = dot > start ? dot : val.length;
                    event.currentTarget.setSelectionRange(start, end);
                  } else {
                    event.currentTarget.setSelectionRange(val.length, val.length);
                  }
                }}
              />
              <FormError message={visibleError} />
            </>
          );
        }}
      </form.Field>
      <div {...stylex.props(styles.dialogActions)}>
        <Button
          look="quiet"
          type="button"
          disabled={submitting}
          onClick={() => {
            if (!submittingRef.current) onCancel();
          }}
        >
          Cancel
        </Button>
        <form.Subscribe
          selector={(state) => {
            const raw = state.values.path;
            const clean = normalizeEntryPath(raw);
            return {
              disabled:
                !state.canSubmit ||
                clean === "" ||
                raw.trim().endsWith("/") ||
                (mode === "rename" && clean === initialPath),
            };
          }}
        >
          {({ disabled }) => (
            <Button look="primary" type="submit" disabled={disabled || submitting}>
              {mode === "create" ? "Create" : "Rename"}
            </Button>
          )}
        </form.Subscribe>
      </div>
    </form>
  );
}

function DeleteConfirmBody({
  entry,
  onCancel,
  onSubmittingChange,
  onConfirm,
}: {
  readonly entry: CodeTreeEntry;
  onCancel(): void;
  onSubmittingChange(submitting: boolean): void;
  onConfirm(): Promise<void>;
}) {
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const handleConfirm = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    onSubmittingChange(true);
    setServerError(null);
    try {
      await onConfirm();
    } catch (error) {
      setServerError(formatDialogError(error));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
      onSubmittingChange(false);
    }
  };

  return (
    <div {...stylex.props(styles.dialogForm)}>
      <p {...stylex.props(styles.dialogMessage)}>
        {entry.kind === "dir"
          ? `Delete folder ${entry.path} and all of its contents?`
          : `Delete ${entry.path}?`}
      </p>
      <FormError message={serverError} />
      <div {...stylex.props(styles.dialogActions)}>
        <Button
          look="quiet"
          type="button"
          disabled={submitting}
          onClick={() => {
            if (!submittingRef.current) onCancel();
          }}
        >
          Cancel
        </Button>
        <Button
          look="danger"
          type="button"
          disabled={submitting}
          onClick={() => void handleConfirm()}
        >
          Delete
        </Button>
      </div>
    </div>
  );
}

export function FilesPanel() {
  const editor = useEditor();
  const bridge = useCodeBridge();
  const chrome = useWindowChrome();
  const codeDesktop = useStore(desktopChannel, (s) => s.isDesktop);
  const desktopBridge = useOptionalDesktopBridge();
  const isDesktop = desktopBridge ? desktopBridge.isDesktop : chrome.desktop || codeDesktop;
  const { tree, treeLoaded, treeLoading, tabs, activeFile, mode, gitStatus, pendingFilesReveal } =
    useStore(bridge.store, (s) => s);
  const visualFile = useUi((state) => state.file);
  const visualUnsaved = useUnsaved();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(["src", "scenes"]));
  const [filterText, setFilterText] = useState("");
  const [cursorPath, setCursorPath] = useState<string | null>(null);
  const [dialog, setDialog] = useState<FilesDialogState | null>(null);
  const [dialogSubmitting, setDialogSubmittingState] = useState(false);
  const dialogSubmittingRef = useRef(false);
  const [handledRevealSeq, setHandledRevealSeq] = useState(0);
  const lastHandledRevealSeqRef = useRef(0);
  const pendingScrollToRowRef = useRef<string | null>(null);
  const treeEl = useRef<HTMLDivElement>(null);
  const treeRef = useScrollFade(treeEl, "y");
  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (!treeLoaded && !treeLoading) {
      void bridge.refreshTree();
    }
  }, [bridge, treeLoaded, treeLoading]);

  const activeFilePath = mode === "code" ? activeFile : visualFile;

  useEffect(() => {
    if (activeFilePath === null) return;
    setCursorPath(activeFilePath);
    const parents = ancestorDirsOf(activeFilePath);
    if (parents.length === 0) return;
    setExpanded((prev) => {
      if (parents.every((dir) => prev.has(dir))) return prev;
      const next = new Set(prev);
      for (const dir of parents) next.add(dir);
      return next;
    });
  }, [activeFilePath]);

  const dirtyCodeFiles = useMemo(
    () => new Set(tabs.filter((tab) => tab.dirty).map((tab) => tab.file)),
    [tabs],
  );

  const gitStatusByFile = useMemo(() => {
    const map = new Map<string, GitFileStatus>();
    const gitState =
      gitStatus.kind === "ready"
        ? gitStatus.repo
        : gitStatus.kind === "loading" || gitStatus.kind === "error"
          ? gitStatus.previous
          : undefined;
    if (gitState?.kind !== "ready") return map;
    for (const e of gitState.staged) map.set(e.path, e.status);
    for (const e of gitState.unstaged) map.set(e.path, e.status);
    for (const e of gitState.untracked) map.set(e.path, e.status);
    return map;
  }, [gitStatus]);

  const isFiltering = filterText.trim() !== "";
  const visibleRows = useMemo(
    () => computeVisibleFileRows(tree, expanded, filterText),
    [tree, expanded, filterText],
  );

  useEffect(() => {
    if (!pendingFilesReveal || pendingFilesReveal.seq === lastHandledRevealSeqRef.current) return;
    if (!treeLoaded) return;
    const seq = pendingFilesReveal.seq;
    lastHandledRevealSeqRef.current = seq;
    setHandledRevealSeq(seq);
    const targetPath = pendingFilesReveal.path;
    const targetEntry = tree.find((entry) => entry.path === targetPath);
    if (!targetEntry || isNoiseTreePath(targetPath)) {
      editor.notices.add({
        title: "Cannot reveal file",
        description: `${targetPath} was not found in the Files tree.`,
      });
      bridge.store.acknowledgeFilesReveal(seq);
      return;
    }
    const needle = filterText.trim().toLowerCase();
    if (
      needle !== "" &&
      !targetEntry.path.toLowerCase().includes(needle) &&
      !targetEntry.name.toLowerCase().includes(needle)
    ) {
      setFilterText("");
    }
    const parents = ancestorDirsOf(targetPath);
    if (parents.length > 0) {
      setExpanded((prev) => {
        if (parents.every((dir) => prev.has(dir))) return prev;
        const next = new Set(prev);
        for (const dir of parents) next.add(dir);
        return next;
      });
    }
    setCursorPath(targetPath);
    pendingScrollToRowRef.current = targetPath;
    bridge.store.acknowledgeFilesReveal(seq);
  }, [pendingFilesReveal, treeLoaded, tree, filterText, editor.notices, bridge.store]);

  useEffect(() => {
    const targetPath = pendingScrollToRowRef.current;
    if (targetPath === null) return;
    const row = rowRefs.current.get(targetPath);
    if (!row) return;
    pendingScrollToRowRef.current = null;
    row.scrollIntoView?.({ block: "nearest" });
    treeEl.current?.focus();
  }, [visibleRows, cursorPath, handledRevealSeq]);

  const selectedPath = useMemo(() => {
    if (cursorPath !== null && visibleRows.some((row) => row.entry.path === cursorPath)) {
      return cursorPath;
    }
    if (activeFilePath !== null && visibleRows.some((row) => row.entry.path === activeFilePath)) {
      return activeFilePath;
    }
    return null;
  }, [cursorPath, activeFilePath, visibleRows]);

  const setDirExpanded = (path: string, expand?: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      const shouldOpen = expand ?? !next.has(path);
      if (shouldOpen) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  const openEntry = (entry: CodeTreeEntry, asSource = false) => {
    if (entry.kind === "dir") {
      if (entry.expandChildren !== false && !isFiltering) setDirExpanded(entry.path);
      return;
    }
    if (entry.managed && !asSource && mode === "visual" && editor.canOpen(entry.path)) {
      editor.open(entry.path);
      return;
    }
    void editor.attempt(bridge.openFile(entry.path));
  };

  const handleTreeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isComposing(event)) return;
    if (
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement ||
      (event.target instanceof Element && event.target.closest("[role=menu]") !== null)
    ) {
      return;
    }
    const isButtonActivation =
      (event.key === "Enter" || event.key === " ") &&
      !event.metaKey &&
      !event.ctrlKey &&
      event.target instanceof Element &&
      event.target.closest("button, [role=button]") !== null;
    if (isButtonActivation) return;

    const action = resolveFileTreeKeyAction(visibleRows, selectedPath, event, {
      expanded,
      isFiltering,
    });
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    switch (action.kind) {
      case "cursor":
        setCursorPath(action.path);
        rowRefs.current.get(action.path)?.scrollIntoView?.({ block: "nearest" });
        break;
      case "toggle":
        setDirExpanded(action.path, action.expand);
        break;
      case "open":
        setCursorPath(action.entry.path);
        openEntry(action.entry, false);
        break;
      case "rename":
        setDialog({ kind: "rename", entry: action.entry });
        break;
      case "delete":
        setDialog({ kind: "delete", entry: action.entry });
        break;
      case "noop":
        break;
    }
  };

  const setDialogSubmitting = (busy: boolean) => {
    dialogSubmittingRef.current = busy;
    setDialogSubmittingState(busy);
  };
  const requestCloseDialog = () => {
    if (dialogSubmittingRef.current) return;
    setDialog(null);
  };
  const forceCloseDialog = () => {
    dialogSubmittingRef.current = false;
    setDialogSubmittingState(false);
    setDialog(null);
  };
  const dialogLabel =
    dialog === null
      ? ""
      : dialog.kind === "create"
        ? dialog.entryKind === "file"
          ? "New file"
          : "New folder"
        : dialog.kind === "rename"
          ? "Rename"
          : dialog.entry.kind === "dir"
            ? "Delete folder"
            : "Delete file";

  return (
    <div {...stylex.props(styles.root)}>
      <div {...stylex.props(shared.panelBar, shared.panelBarDivider)}>
        <SearchInput
          id="files-search"
          label="Filter files"
          placeholder="Filter files"
          clearLabel={t.app.clearSearch}
          value={filterText}
          onChange={setFilterText}
          onKeyDown={(ev) => {
            if (isComposing(ev)) return;
            if (ev.key === "Escape" && filterText !== "") {
              ev.preventDefault();
              ev.stopPropagation();
              setFilterText("");
              return;
            }
            if (ev.key === "ArrowDown") {
              ev.preventDefault();
              ev.stopPropagation();
              const first = visibleRows[0];
              if (first) setCursorPath(first.entry.path);
              treeEl.current?.focus();
              return;
            }
            if (ev.key === "Enter") {
              const first = visibleRows.find((r) => r.entry.kind === "file") ?? visibleRows[0];
              if (!first) return;
              ev.preventDefault();
              ev.stopPropagation();
              setCursorPath(first.entry.path);
              openEntry(first.entry, false);
            }
          }}
        />
        <IconButton
          icon="plus"
          label="New file"
          onClick={() => setDialog({ kind: "create", entryKind: "file", initialPath: "src/" })}
        />
        <IconButton
          icon="group"
          label="New folder"
          onClick={() => setDialog({ kind: "create", entryKind: "dir", initialPath: "src/" })}
        />
        <IconButton
          icon="reset"
          label="Refresh file tree"
          onClick={() => void bridge.refreshTree()}
        />
      </div>

      <div
        ref={treeRef}
        role="tree"
        aria-label="Project files"
        tabIndex={0}
        onKeyDown={handleTreeKeyDown}
        {...stylex.props(styles.list, shared.focus)}
      >
        {visibleRows.length === 0 ? (
          <div {...stylex.props(styles.empty)}>
            {treeLoading ? "Loading..." : isFiltering ? "No matching files" : "No files"}
          </div>
        ) : (
          visibleRows.map(({ entry, depth }) => {
            const isDir = entry.kind === "dir";
            const isOpen =
              isDir && entry.expandChildren !== false && (isFiltering || expanded.has(entry.path));
            const isDirty = dirtyCodeFiles.has(entry.path) || visualUnsaved.has(entry.path);
            const isActive = activeFilePath === entry.path;
            const isSelected = selectedPath === entry.path;
            const gitStatus = isDir ? undefined : gitStatusByFile.get(entry.path);
            const gitChar =
              gitStatus === "added"
                ? "A"
                : gitStatus === "untracked"
                  ? "U"
                  : gitStatus === "deleted"
                    ? "D"
                    : gitStatus === "renamed"
                      ? "R"
                      : gitStatus === "copied"
                        ? "C"
                        : gitStatus === "conflicted"
                          ? "!"
                          : gitStatus === "modified"
                            ? "M"
                            : null;
            const rowMenuItems = buildFilesEntryMenuItems({
              entry,
              isDesktop,
              platform: chrome.platform,
              canOpenVisual: editor.canOpen(entry.path),
              onOpenSource: () => openEntry(entry, true),
              onOpenVisual: () => {
                bridge.store.setMode("visual");
                editor.open(entry.path);
              },
              onOpenExternal: () =>
                openCodeLocation(editor, { file: entry.path }, { external: true }),
              onReveal: () =>
                void editor.attempt(
                  desktopBridge
                    ? desktopBridge.reveal(entry.path)
                    : editor.service.post("/_editor/desktop/action", {
                        _tag: "Reveal",
                        path: entry.path,
                      }),
                ),
              onNewFile: () =>
                setDialog({
                  kind: "create",
                  entryKind: "file",
                  initialPath: `${entry.path}/`,
                }),
              onNewDir: () =>
                setDialog({
                  kind: "create",
                  entryKind: "dir",
                  initialPath: `${entry.path}/`,
                }),
              onRename: () => setDialog({ kind: "rename", entry }),
              onDelete: () => setDialog({ kind: "delete", entry }),
            });
            return (
              <ContextMenu
                key={entry.path}
                trigger={
                  <div
                    ref={(el) => {
                      if (el) rowRefs.current.set(entry.path, el);
                      else rowRefs.current.delete(entry.path);
                    }}
                    role="treeitem"
                    aria-level={depth + 1}
                    aria-expanded={isDir ? isOpen : undefined}
                    aria-selected={isSelected}
                    title={entry.path}
                    onClick={() => {
                      setCursorPath(entry.path);
                      openEntry(entry, false);
                    }}
                    onContextMenu={() => {
                      setCursorPath(entry.path);
                    }}
                    style={{ paddingLeft: `${8 + depth * 12}px` }}
                    {...stylex.props(
                      stylex.defaultMarker(),
                      styles.row,
                      entry.muted && styles.rowMuted,
                      isActive && styles.rowActive,
                      isSelected && !isActive && styles.rowCursor,
                    )}
                  >
                    <span {...stylex.props(styles.chevron, isOpen && styles.chevronOpen)}>
                      {isDir && entry.expandChildren !== false && <Icon name="chevron" size={11} />}
                    </span>
                    <FileIcon path={entry.path} isDir={isDir} open={isOpen} size={14} />
                    <span {...stylex.props(shared.ellipsis)} style={{ flex: "1 1 0" }}>
                      {entry.name}
                    </span>
                    {isDirty && <span aria-label="Unsaved" {...stylex.props(styles.dirtyDot)} />}
                    {gitChar !== null && (
                      <span
                        {...stylex.props(
                          styles.gitBadge,
                          gitStatus === "added" || gitStatus === "untracked"
                            ? styles.gitAdded
                            : gitStatus === "deleted" || gitStatus === "conflicted"
                              ? styles.gitDeleted
                              : styles.gitModified,
                        )}
                      >
                        {gitChar}
                      </span>
                    )}
                    {entry.readOnly && <span {...stylex.props(styles.tag)}>Read-only</span>}
                    {/* Stop React synthetic events from Portal menu items bubbling up to the treeitem row. */}
                    <div
                      style={{ display: "contents" }}
                      onClick={(ev) => ev.stopPropagation()}
                      onDoubleClick={(ev) => ev.stopPropagation()}
                      onKeyDown={(ev) => {
                        if (
                          ev.target instanceof Element &&
                          ev.target.closest("[role=menu]") !== null
                        ) {
                          ev.stopPropagation();
                        }
                      }}
                    >
                      <Menu
                        trigger={
                          <IconButton
                            small
                            icon="more"
                            label={`${entry.name} actions`}
                            style={styles.rowMenuBtn}
                          />
                        }
                      >
                        <MenuItems items={rowMenuItems} />
                      </Menu>
                    </div>
                  </div>
                }
              >
                <MenuItems items={rowMenuItems} />
              </ContextMenu>
            );
          })
        )}
      </div>

      <Dialog
        label={dialogLabel}
        titled
        closeDisabled={dialogSubmitting}
        open={dialog !== null}
        onClose={requestCloseDialog}
      >
        {dialog?.kind === "create" && (
          <PathDialogForm
            key={`create:${dialog.entryKind}:${dialog.initialPath}`}
            initialPath={dialog.initialPath}
            mode="create"
            entryKind={dialog.entryKind}
            onCancel={requestCloseDialog}
            onSubmittingChange={setDialogSubmitting}
            onSubmitPath={async (clean) => {
              await bridge.createEntry(clean, dialog.entryKind);
              forceCloseDialog();
            }}
          />
        )}
        {dialog?.kind === "rename" && (
          <PathDialogForm
            key={`rename:${dialog.entry.path}`}
            initialPath={dialog.entry.path}
            mode="rename"
            entryKind={dialog.entry.kind}
            onCancel={requestCloseDialog}
            onSubmittingChange={setDialogSubmitting}
            onSubmitPath={async (clean) => {
              await bridge.renameEntry(dialog.entry.path, clean);
              forceCloseDialog();
            }}
          />
        )}
        {dialog?.kind === "delete" && (
          <DeleteConfirmBody
            key={`delete:${dialog.entry.path}`}
            entry={dialog.entry}
            onCancel={requestCloseDialog}
            onSubmittingChange={setDialogSubmitting}
            onConfirm={async () => {
              await bridge.deleteEntry(dialog.entry.path);
              forceCloseDialog();
            }}
          />
        )}
      </Dialog>
    </div>
  );
}
