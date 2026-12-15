import type { InspectedNode } from "@takten/ui";
import * as stylex from "@stylexjs/stylex";
import { memo, useCallback, useEffect, useMemo, useRef, type MouseEvent } from "react";

import { Empty, Icon, shared } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";

const styles = stylex.create({
  scroll: {
    flex: "1 1 0",
    minHeight: 0,
    overflowY: "auto",
    overflowX: "hidden",
    padding: space.s,
    userSelect: "none",
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    height: size.row,
    paddingInlineEnd: space.m,
    borderRadius: radius.control,
    cursor: "default",
    userSelect: "none",
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
    },
  },
  selected: {
    backgroundColor: {
      default: color.accentSoft,
      ":hover": color.accentSoft,
    },
  },
  hovered: {
    backgroundColor: {
      default: color.hover,
      ":hover": color.hover,
    },
  },
  disclosure: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 16,
    height: 16,
    borderWidth: 0,
    borderRadius: radius.sm,
    backgroundColor: {
      default: "transparent",
      ":hover": color.pressed,
    },
    color: color.muted,
    cursor: "default",
  },
  disclosureHidden: {
    visibility: "hidden",
    pointerEvents: "none",
  },
  chevron: {
    transform: "rotate(0deg)",
  },
  chevronOpen: {
    transform: "rotate(90deg)",
  },
  name: {
    fontWeight: font.strong,
    color: color.ink,
    flexShrink: 0,
  },
  nodeId: {
    color: color.muted,
    fontSize: size.small,
    fontFamily: font.code,
    flexShrink: 0,
  },
  preview: {
    minWidth: 0,
    color: color.muted,
    fontSize: size.small,
  },
  warnTag: {
    marginInlineStart: "auto",
    flexShrink: 0,
    fontSize: size.small,
    fontFamily: font.code,
    color: color.warning,
  },
});

export interface UiTreeRow {
  readonly node: InspectedNode;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  readonly matched: boolean;
}

export function matchesUiTreeQuery(node: InspectedNode, normalizedQuery: string): boolean {
  if (normalizedQuery === "") return true;
  if (node.name.toLowerCase().includes(normalizedQuery)) return true;
  if (`#${node.id}`.includes(normalizedQuery)) return true;
  if (node.text?.toLowerCase().includes(normalizedQuery)) return true;
  if (node.label?.toLowerCase().includes(normalizedQuery)) return true;
  if (node.role?.toLowerCase().includes(normalizedQuery)) return true;
  if (node.debugSource?.file.toLowerCase().includes(normalizedQuery)) return true;
  return false;
}

/**
 * Flattens an `InspectedNode` hierarchy into visible rows while preserving expanded branches
 * and auto-expanding ancestors of search matches without mutating `expandedIds`.
 */
export function buildUiTreeRows(
  root: InspectedNode | null,
  expandedIds: ReadonlySet<number>,
  query: string,
): readonly UiTreeRow[] {
  if (!root) return [];
  const normalizedQuery = query.trim().toLowerCase();
  const filtering = normalizedQuery !== "";
  const rows: UiTreeRow[] = [];

  const hasSubtreeMatch = new Map<number, boolean>();
  const computeMatches = (node: InspectedNode): boolean => {
    let any = matchesUiTreeQuery(node, normalizedQuery);
    for (let i = 0; i < node.children.length; i++) {
      if (computeMatches(node.children[i]!)) any = true;
    }
    hasSubtreeMatch.set(node.id, any);
    return any;
  };
  if (filtering) computeMatches(root);

  const visit = (node: InspectedNode, depth: number) => {
    const matched = matchesUiTreeQuery(node, normalizedQuery);
    const hasMatchInChildren = node.children.some((child) => hasSubtreeMatch.get(child.id));
    if (filtering && !matched && !hasMatchInChildren) return;

    const visibleChildren = filtering
      ? node.children.filter((child) => hasSubtreeMatch.get(child.id))
      : node.children;
    const hasChildren = visibleChildren.length > 0;
    const expanded = filtering ? hasMatchInChildren : expandedIds.has(node.id);

    rows.push({
      node,
      depth,
      hasChildren,
      expanded,
      matched,
    });
    if (hasChildren && expanded) {
      for (let i = 0; i < visibleChildren.length; i++) {
        visit(visibleChildren[i]!, depth + 1);
      }
    }
  };

  visit(root, 0);
  return rows;
}

export function collectAllNodeIds(root: InspectedNode | null): Set<number> {
  const ids = new Set<number>();
  if (!root) return ids;
  const walk = (node: InspectedNode) => {
    ids.add(node.id);
    for (let i = 0; i < node.children.length; i++) walk(node.children[i]!);
  };
  walk(root);
  return ids;
}

/** Collects ancestor node IDs from `root` down to the parent of `targetId` (or `[]` if not found). */
export function collectAncestorIds(root: InspectedNode | null, targetId: number | null): number[] {
  if (!root || targetId === null) return [];
  const path: number[] = [];
  const walk = (node: InspectedNode): boolean => {
    if (node.id === targetId) return true;
    for (let i = 0; i < node.children.length; i++) {
      if (walk(node.children[i]!)) {
        path.push(node.id);
        return true;
      }
    }
    return false;
  };
  walk(root);
  return path;
}

/** Remaps stale expanded node IDs by structural child-index path when a live tree hot-swaps nodes. */
export function remapExpandedIdsByPath(
  prevRoot: InspectedNode,
  nextRoot: InspectedNode,
  prevExpanded: ReadonlySet<number>,
): Set<number> | null {
  const nextIds = collectAllNodeIds(nextRoot);
  let hasStale = false;
  for (const id of prevExpanded) {
    if (!nextIds.has(id)) {
      hasStale = true;
      break;
    }
  }
  if (!hasStale) return null;

  const paths = new Map<number, readonly number[]>();
  const indexPaths = (node: InspectedNode, path: readonly number[]) => {
    paths.set(node.id, path);
    for (let i = 0; i < node.children.length; i++) {
      indexPaths(node.children[i]!, [...path, i]);
    }
  };
  indexPaths(prevRoot, []);

  const resolveByPath = (path: readonly number[]): number | null => {
    let cur: InspectedNode | undefined = nextRoot;
    for (let i = 0; i < path.length; i++) {
      cur = cur.children[path[i]!];
      if (!cur) return null;
    }
    return cur.id;
  };

  const next = new Set<number>([nextRoot.id]);
  for (const child of nextRoot.children) next.add(child.id);
  for (const id of prevExpanded) {
    if (nextIds.has(id)) {
      next.add(id);
      continue;
    }
    const path = paths.get(id);
    const mapped = path ? resolveByPath(path) : null;
    if (mapped !== null) next.add(mapped);
  }
  return next;
}

const UiTreeRowItem = memo(function UiTreeRowItem({
  id,
  name,
  depth,
  hasChildren,
  expanded,
  isSelected,
  isHovered,
  preview,
  perfTag,
  onToggleExpand,
  onSelect,
  onHover,
  registerRow,
}: {
  readonly id: number;
  readonly name: string;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  readonly isSelected: boolean;
  readonly isHovered: boolean;
  readonly preview: string | undefined;
  readonly perfTag: string | null;
  onToggleExpand(id: number): void;
  onSelect(id: number): void;
  onHover(id: number | null): void;
  registerRow(id: number, el: HTMLDivElement | null): void;
}) {
  return (
    <div
      ref={(el) => registerRow(id, el)}
      role="treeitem"
      aria-selected={isSelected}
      aria-expanded={hasChildren ? expanded : undefined}
      data-ui-node-id={id}
      onClick={() => onSelect(id)}
      onMouseEnter={() => onHover(id)}
      style={{ paddingInlineStart: 4 + depth * 14 }}
      {...stylex.props(styles.row, isHovered && styles.hovered, isSelected && styles.selected)}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={expanded ? "Collapse node" : "Expand node"}
        onClick={(event: MouseEvent) => {
          event.stopPropagation();
          onToggleExpand(id);
        }}
        {...stylex.props(styles.disclosure, !hasChildren && styles.disclosureHidden)}
      >
        <Icon name="chevron" size={11} style={[styles.chevron, expanded && styles.chevronOpen]} />
      </button>
      <span {...stylex.props(styles.name)}>{name}</span>
      <span {...stylex.props(styles.nodeId)}>#{id}</span>
      {preview !== undefined && preview !== "" && (
        <span {...stylex.props(styles.preview, shared.ellipsis)} title={preview}>
          {preview}
        </span>
      )}
      {perfTag !== null && <span {...stylex.props(styles.warnTag)}>{perfTag}</span>}
    </div>
  );
});

export const UiTree = memo(function UiTree({
  root,
  query,
  expandedIds,
  selectedId,
  hoveredId,
  scrollToNode,
  onToggleExpand,
  onSelect,
  onHover,
}: {
  readonly root: InspectedNode | null;
  readonly query: string;
  readonly expandedIds: ReadonlySet<number>;
  readonly selectedId: number | null;
  readonly hoveredId: number | null;
  readonly scrollToNode?: { readonly id: number; readonly seq: number } | null;
  onToggleExpand(id: number): void;
  onSelect(id: number): void;
  onHover(id: number | null): void;
}) {
  const rowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const lastScrolledSeqRef = useRef<number>(0);

  const registerRow = useCallback((id: number, el: HTMLDivElement | null) => {
    if (el) rowRefs.current.set(id, el);
    else rowRefs.current.delete(id);
  }, []);

  const rows = useMemo(() => buildUiTreeRows(root, expandedIds, query), [root, expandedIds, query]);

  useEffect(() => {
    if (!scrollToNode || scrollToNode.seq === lastScrolledSeqRef.current) return;
    const rowEl = rowRefs.current.get(scrollToNode.id);
    if (!rowEl) return;
    lastScrolledSeqRef.current = scrollToNode.seq;
    rowEl.scrollIntoView?.({ block: "nearest" });
  }, [scrollToNode, rows]);

  if (!root) {
    return <Empty>No UI tree mounted</Empty>;
  }
  if (rows.length === 0) {
    return <Empty>No matching UI nodes</Empty>;
  }

  return (
    <div
      role="tree"
      aria-label="UI Node Hierarchy"
      data-ui-tree=""
      onMouseLeave={() => onHover(null)}
      {...stylex.props(styles.scroll)}
    >
      {rows.map((row) => {
        const { node } = row;
        const isSelected = node.id === selectedId;
        const isHovered = !isSelected && node.id === hoveredId;
        const preview = node.text ?? node.label ?? node.role;
        const perfTag =
          node.clipMode === "mask" && node.canvasGroup
            ? "mask+rt"
            : node.clipMode === "mask"
              ? "mask"
              : node.canvasGroup
                ? "rt"
                : null;

        return (
          <UiTreeRowItem
            key={node.id}
            id={node.id}
            name={node.name}
            depth={row.depth}
            hasChildren={row.hasChildren}
            expanded={row.expanded}
            isSelected={isSelected}
            isHovered={isHovered}
            preview={preview}
            perfTag={perfTag}
            onToggleExpand={onToggleExpand}
            onSelect={onSelect}
            onHover={onHover}
            registerRow={registerRow}
          />
        );
      })}
    </div>
  );
});
