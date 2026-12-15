import * as stylex from "@stylexjs/stylex";
import { useMemo, useState } from "react";

import { openCodeLocation } from "../../client/api";
import type { EditorService } from "../../client/editor";
import { useStore } from "../../client/store";
import {
  Empty,
  FileIcon,
  Icon,
  IconButton,
  PanelToolbar,
  RowButton,
  ScrollFade,
  SearchInput,
  shared,
} from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import type { UiPreviewFileInfo } from "../../uiRoutes";
import { selectTsxUiPreviewFile, uiPreviewFilesStore, uiPreviewTargetStore } from "./model";

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
    backgroundColor: color.panel,
    color: color.ink,
    userSelect: "none",
  },
  header: {
    height: 36,
    minHeight: 36,
    paddingBlock: 0,
    paddingInline: size.inset,
  },
  searchSlot: {
    flex: "1 1 0",
    minWidth: 0,
  },
  scroll: {
    flex: "1 1 0",
    minHeight: 0,
    overflowY: "auto",
  },
  list: {
    paddingBlock: space.s,
    paddingInline: space.s,
    display: "flex",
    flexDirection: "column",
    gap: 1,
  },
  sectionDivider: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s,
    marginTop: space.l,
    marginBottom: space.xs,
    paddingInline: space.m,
    paddingTop: space.s,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
    color: color.muted,
    fontSize: 10,
    fontWeight: font.strong,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
  },
  groupHeader: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    width: "100%",
    height: 22,
    marginTop: space.s,
    paddingInline: space.s,
    borderWidth: 0,
    borderRadius: radius.sm,
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
    },
    color: {
      default: color.muted,
      ":hover": color.ink,
    },
    fontSize: size.small,
    fontWeight: font.strong,
    textAlign: "start",
    cursor: "default",
    userSelect: "none",
  },
  groupHeaderFirst: {
    marginTop: 0,
  },
  chevron: {
    flexShrink: 0,
    transitionProperty: "transform",
    transitionDuration: "120ms",
    transform: "rotate(0deg)",
  },
  chevronOpen: {
    transform: "rotate(90deg)",
  },
  groupLabel: {
    flex: "1 1 0",
    minWidth: 0,
  },
  groupCount: {
    flexShrink: 0,
    fontSize: 10,
    fontWeight: font.regular,
    color: color.disabled,
    fontVariantNumeric: "tabular-nums",
  },
  row: {
    display: "flex",
    alignItems: "center",
    minWidth: 0,
    height: 26,
    borderRadius: radius.control,
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
    },
  },
  rowActive: {
    backgroundColor: {
      default: color.accentSoft,
      ":hover": color.accentSoft,
    },
  },
  rowMuted: {
    opacity: 0.62,
  },
  rowButton: {
    flex: "1 1 0",
    minWidth: 0,
    height: 26,
    minHeight: 26,
    paddingBlock: 0,
    paddingInline: space.m,
    gap: space.m,
    backgroundColor: {
      default: "transparent",
      ":hover": "transparent",
      ":active": "transparent",
    },
  },
  fileName: {
    fontSize: size.text,
    fontWeight: font.regular,
    color: color.inkSecondary,
  },
  fileNameActive: {
    fontWeight: font.strong,
    color: color.ink,
  },
  rowActions: {
    flexShrink: 0,
    display: {
      default: "none",
      [stylex.when.ancestor(":hover")]: "inline-flex",
      [stylex.when.ancestor(":focus-within")]: "inline-flex",
    },
    paddingInlineEnd: space.xs,
  },
});

function splitPath(path: string): { readonly name: string; readonly dir: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { name: path, dir: "" };
  return { name: path.slice(idx + 1), dir: path.slice(0, idx) };
}

function detectCommonPrefix(entries: readonly UiPreviewFileInfo[]): string {
  if (entries.length === 0) return "";
  if (entries.every((e) => e.path.startsWith("src/game/"))) return "src/game/";
  if (entries.every((e) => e.path.startsWith("src/"))) return "src/";
  return "";
}

function formatGroupLabel(dir: string, commonPrefix: string): string {
  if (commonPrefix === "src/game/") {
    if (dir === "src/game") return "game";
    if (dir.startsWith("src/game/")) return dir.slice("src/game/".length);
  }
  if (commonPrefix === "src/") {
    if (dir === "src") return "src";
    if (dir.startsWith("src/")) return dir.slice("src/".length);
  }
  return dir || "root";
}

interface DirectoryGroup {
  readonly key: string;
  readonly dir: string;
  readonly label: string;
  readonly items: readonly UiPreviewFileInfo[];
}

function groupByDirectory(
  entries: readonly UiPreviewFileInfo[],
  commonPrefix: string,
  sectionKey: string,
): readonly DirectoryGroup[] {
  const map = new Map<string, UiPreviewFileInfo[]>();
  for (const entry of entries) {
    const { dir } = splitPath(entry.path);
    let bucket = map.get(dir);
    if (!bucket) {
      bucket = [];
      map.set(dir, bucket);
    }
    bucket.push(entry);
  }
  return Array.from(map.entries()).map(([dir, items]) => ({
    key: `${sectionKey}:${dir}`,
    dir,
    label: formatGroupLabel(dir, commonPrefix),
    items,
  }));
}

/**
 * Left sidebar browser for UI workspace mode: groups `.tsx` screens cleanly by directory
 * with quiet single-line 26px rows and hover/focus-revealed code-jump actions.
 */
export function UiFilesSidebar({ editor }: { readonly editor: EditorService }) {
  const files = useStore(uiPreviewFilesStore, (s) => s.files);
  const activeFile = useStore(uiPreviewTargetStore, (s) => s.tsxFile);
  const [query, setQuery] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());

  const commonPrefix = useMemo(() => detectCommonPrefix(files), [files]);

  const { readyGroups, otherGroups, hasBothSections } = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list =
      needle === "" ? files : files.filter((entry) => entry.path.toLowerCase().includes(needle));
    const ready: UiPreviewFileInfo[] = [];
    const other: UiPreviewFileInfo[] = [];
    for (const entry of list) {
      if (entry.hasPreview) ready.push(entry);
      else other.push(entry);
    }
    return {
      readyGroups: groupByDirectory(ready, commonPrefix, "ready"),
      otherGroups: groupByDirectory(other, commonPrefix, "other"),
      hasBothSections: ready.length > 0 && other.length > 0,
    };
  }, [files, query, commonPrefix]);

  const isFiltering = query.trim() !== "";

  const toggleGroup = (key: string) => {
    if (isFiltering) return;
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderItem = (entry: UiPreviewFileInfo) => {
    const isActive = entry.path === activeFile;
    const { name } = splitPath(entry.path);

    return (
      <div
        key={entry.path}
        data-ui-file-row={entry.path}
        data-ui-file-ready={entry.hasPreview ? "true" : "false"}
        data-ui-file-active={isActive ? "true" : "false"}
        {...stylex.props(
          stylex.defaultMarker(),
          styles.row,
          isActive && styles.rowActive,
          !entry.hasPreview && styles.rowMuted,
        )}
      >
        <RowButton
          title={entry.path}
          selected={isActive}
          style={styles.rowButton}
          onPress={() => selectTsxUiPreviewFile(entry.path)}
        >
          <FileIcon path={entry.path} size={14} />
          <span
            {...stylex.props(shared.ellipsis, styles.fileName, isActive && styles.fileNameActive)}
          >
            {name}
          </span>
        </RowButton>
        <div {...stylex.props(styles.rowActions)}>
          <IconButton
            small
            icon="code"
            label={`Open ${name} in Code`}
            data-ui-file-open-code={entry.path}
            onClick={() => openCodeLocation(editor, { file: entry.path, line: 1, column: 1 })}
          />
        </div>
      </div>
    );
  };

  const renderGroup = (group: DirectoryGroup, isFirst: boolean) => {
    const expanded = isFiltering || !collapsedGroups.has(group.key);
    return (
      <div key={group.key} data-ui-dir-group={group.label}>
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => toggleGroup(group.key)}
          {...stylex.props(styles.groupHeader, shared.focus, isFirst && styles.groupHeaderFirst)}
        >
          <Icon name="chevron" size={12} style={[styles.chevron, expanded && styles.chevronOpen]} />
          <span {...stylex.props(shared.ellipsis, styles.groupLabel)}>{group.label}</span>
          <span {...stylex.props(styles.groupCount)}>{group.items.length}</span>
        </button>
        {expanded && group.items.map(renderItem)}
      </div>
    );
  };

  return (
    <div data-ui-files-sidebar="" {...stylex.props(styles.root)}>
      <PanelToolbar style={styles.header}>
        <div {...stylex.props(styles.searchSlot)}>
          <SearchInput
            label="Filter UI files"
            clearLabel="Clear filter"
            placeholder="Filter screens…"
            value={query}
            onChange={setQuery}
          />
        </div>
      </PanelToolbar>
      <ScrollFade style={styles.scroll}>
        {files.length === 0 ? (
          <Empty hint="Create a .tsx screen component in src/ to preview it here.">
            No TSX files found
          </Empty>
        ) : readyGroups.length === 0 && otherGroups.length === 0 ? (
          <Empty hint="Try another search query.">No matching TSX files</Empty>
        ) : (
          <div {...stylex.props(styles.list)}>
            {readyGroups.map((group, idx) => renderGroup(group, idx === 0))}
            {hasBothSections && (
              <div {...stylex.props(styles.sectionDivider)} data-ui-other-section="">
                <span>Other TSX</span>
              </div>
            )}
            {otherGroups.map((group, idx) =>
              renderGroup(group, !hasBothSections && readyGroups.length === 0 && idx === 0),
            )}
          </div>
        )}
      </ScrollFade>
    </div>
  );
}
