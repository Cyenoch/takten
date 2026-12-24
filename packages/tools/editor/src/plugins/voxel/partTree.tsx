import * as stylex from "@stylexjs/stylex";
import type { VoxelDocument } from "@takten/voxel";
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { partWords } from "../../client/messages/voxel";
import { Icon, IconButton, shared, TextInput, isComposing } from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { words } from "./controls";

const layout = stylex.create({
  tree: {
    minWidth: 0,
    maxHeight: { default: "40vh", "@container (max-width: 560px)": "clamp(84px, 18vh, 220px)" },
    overflow: "auto",
    padding: space.xs,
    backgroundColor: color.rail,
    borderRadius: radius.control,
    outline: "none",
    "--part-focus": { default: "none", ":focus-visible": "solid" },
  },
  viewport: { containerType: "inline-size" },
  // Wide names scroll within the tree. Short rows stay put, including their controls.
  rows: { width: "max-content", minWidth: "100%" },
  row: (indent: number) => ({
    display: "flex",
    alignItems: "center",
    minHeight: size.row,
    position: "sticky",
    insetInlineStart: 0,
    width: "max-content",
    minWidth: "100cqi",
    paddingInlineEnd: space.xs,
    paddingInlineStart: indent,
    borderRadius: radius.sm,
    userSelect: "none",
    cursor: "default",
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
      "[aria-selected=true]": color.accentSoft,
    },
    color: { default: color.ink, "[aria-selected=true]": color.accent },
  }),
  active: {
    outlineColor: color.accent,
    outlineStyle: "var(--part-focus)",
    outlineWidth: 2,
    outlineOffset: -2,
  },
  glyph: { width: 20, height: size.row, display: "grid", placeItems: "center", flexShrink: 0 },
  label: {
    paddingInline: space.s,
    whiteSpace: "nowrap",
    flexGrow: 1,
    scrollMarginBlock: space.m,
    scrollMarginInline: 20,
  },
  local: (indent: number) => ({
    textAlign: "left",
    maxWidth: `max(54px, 100cqi - ${indent + 62}px)`,
  }),
  lock: { position: "sticky", insetInlineEnd: 0, backgroundColor: color.rail },
  selectedLock: { backgroundColor: color.accentSoft },
  edit: { minWidth: 96, flex: "1 1 96px" },
  reveal: {
    opacity: {
      default: 0,
      [stylex.when.ancestor(":hover")]: 1,
      [stylex.when.ancestor(":focus-within")]: 1,
    },
  },
});

function hierarchy(doc: VoxelDocument, folded: ReadonlySet<string>) {
  // Evaluation order may interleave siblings from different branches.
  const children = new Map<string | undefined, string[]>();
  for (const id of doc.order) {
    const parent = doc.parts[id]!.parent;
    const siblings = children.get(parent);
    if (siblings) siblings.push(id);
    else children.set(parent, [id]);
  }
  const rows: {
    id: string;
    level: number;
    expanded: boolean | undefined;
    position: number;
    count: number;
  }[] = [];
  function append(parent: string | undefined, level: number) {
    const siblings = children.get(parent)!;
    siblings.forEach((id, index) => {
      const expanded = children.has(id) ? !folded.has(id) : undefined;
      rows.push({ id, level, expanded, position: index + 1, count: siblings.length });
      if (expanded) append(id, level + 1);
    });
  }
  if (children.has(undefined)) append(undefined, 1);
  return rows;
}

export function PartTree({
  doc,
  part,
  focus,
  lock,
  members,
  toggleMember,
  rename,
  editing,
  finish,
  cancelBatch,
}: {
  doc: VoxelDocument;
  part: string;
  focus(id: string): void;
  lock(id: string): void;
  members: readonly string[] | undefined;
  toggleMember(id: string): void;
  rename(id: string): void;
  editing: boolean;
  finish(name?: string): void;
  cancelBatch(): void;
}) {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [cursor, setCursor] = useState<string>();
  const batchMode = members !== undefined;
  const active = members && cursor && Object.hasOwn(doc.parts, cursor) ? cursor : part;
  const root = useRef<HTMLDivElement>(null);
  const selected = useRef<HTMLSpanElement>(null);
  const prefix = useId();
  const rows = useMemo(() => hierarchy(doc, folded), [doc, folded]);
  const index = rows.findIndex((row) => row.id === active);

  useLayoutEffect(() => {
    // A canvas pick, undo or new split can target a folded branch.
    if (doc.parts[active] && index < 0) {
      setFolded((prior) => {
        const next = new Set(prior);
        for (let id = doc.parts[active]?.parent; id; id = doc.parts[id]!.parent) next.delete(id);
        return next;
      });
    } else selected.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, index, doc]);

  useLayoutEffect(() => {
    if (batchMode) root.current?.focus({ preventScroll: true });
    else setCursor(undefined);
  }, [batchMode]);
  function move(id: string) {
    if (members) setCursor(id);
    else focus(id);
  }
  function fold(id: string, expanded: boolean) {
    const next = new Set(folded);
    if (expanded) {
      next.add(id);
      for (let parent = doc.parts[active]?.parent; parent; parent = doc.parts[parent]!.parent) {
        if (parent === id) move(id);
      }
    } else next.delete(id);
    setFolded(next);
  }
  function activate(id: string) {
    root.current?.focus({ preventScroll: true });
    move(id);
    if (members) toggleMember(id);
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.currentTarget !== event.target || event.altKey || event.ctrlKey || event.metaKey)
      return;
    const row = rows[index];
    if (!row) return;
    const parent = doc.parts[active]!.parent;
    switch (event.key) {
      case "Home":
        move(rows[0]!.id);
        break;
      case "End":
        move(rows[rows.length - 1]!.id);
        break;
      case "ArrowUp":
        if (index > 0) move(rows[index - 1]!.id);
        break;
      case "ArrowDown":
        if (index + 1 < rows.length) move(rows[index + 1]!.id);
        break;
      case "ArrowLeft":
        if (row.expanded) fold(active, true);
        else if (parent) move(parent);
        break;
      case "ArrowRight":
        if (row.expanded === false) fold(active, false);
        else if (row.expanded) move(rows[index + 1]!.id);
        break;
      case "Enter":
      case " ":
        activate(active);
        break;
      case "Escape":
        if (!members) return;
        cancelBatch();
        break;
      case "F2":
        if (!members && !doc.parts[active]!.locked) rename(active);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }
  return (
    <div
      role="tree"
      ref={root}
      tabIndex={0}
      aria-label={partWords.hierarchy}
      aria-activedescendant={prefix + active}
      aria-multiselectable={!!members}
      onKeyDown={onKeyDown}
      {...stylex.props(layout.tree)}
    >
      <div {...stylex.props(layout.viewport)}>
        <div {...stylex.props(layout.rows)}>
          {rows.map(({ id, level, expanded, position, count }) => {
            const item = doc.parts[id]!;
            const name = item.label ?? id;
            const chosen = members ? members.includes(id) : id === part;
            const indent = (level - 1) * 12;
            const local = !item.label && !!item.parent && id.startsWith(item.parent + ".");
            return (
              <div
                key={id}
                id={prefix + id}
                role="treeitem"
                aria-label={item.locked ? name + " · " + partWords.locked : name}
                aria-level={level}
                aria-expanded={expanded}
                aria-selected={chosen}
                aria-posinset={position}
                aria-setsize={count}
                title={
                  (item.label ? item.label + " · " : "") +
                  (item.parent ? item.parent + " / " + id : id)
                }
                {...stylex.props(
                  layout.row(indent + (expanded === undefined ? 20 : 0)),
                  active === id && layout.active,
                  stylex.defaultMarker(),
                )}
                onClick={() => activate(id)}
                onDoubleClick={() => {
                  if (!members && !item.locked) rename(id);
                }}
              >
                {expanded !== undefined && (
                  <IconButton
                    small
                    tabIndex={-1}
                    icon={expanded ? "down" : "chevron"}
                    label={(expanded ? partWords.collapse : partWords.expand) + " " + name}
                    onDoubleClick={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      root.current?.focus({ preventScroll: true });
                      fold(id, expanded);
                    }}
                  />
                )}
                <span {...stylex.props(layout.glyph, !chosen && shared.muted)}>
                  <Icon name={members && chosen ? "check" : "entity"} size={14} />
                </span>
                {editing && chosen ? (
                  <Rename
                    name={name}
                    done={(value) => {
                      finish(value);
                      root.current?.focus({ preventScroll: true });
                    }}
                    cancel={() => finish()}
                  />
                ) : (
                  <span
                    ref={active === id ? selected : undefined}
                    dir={local ? "rtl" : undefined}
                    {...stylex.props(
                      layout.label,
                      local && shared.ellipsis,
                      local && layout.local(indent),
                    )}
                  >
                    {local ? <bdi dir="ltr">{id}</bdi> : name}
                  </span>
                )}
                {members ? (
                  item.locked && <Icon name="lock" size={14} />
                ) : (
                  <IconButton
                    small
                    icon={
                      item.locked
                        ? "lock"
                        : { path: "M4 7.5h8v5.5H4zM5.5 7.5V5.2a2.5 2.5 0 0 1 5 0" }
                    }
                    label={(item.locked ? words.unlock : words.lock) + " " + name}
                    tabIndex={chosen ? 0 : -1}
                    style={[
                      layout.lock,
                      chosen && layout.selectedLock,
                      !chosen && !item.locked && layout.reveal,
                    ]}
                    onDoubleClick={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      lock(id);
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function Rename({
  name,
  done,
  cancel,
}: {
  name: string;
  done(name?: string): void;
  cancel(): void;
}) {
  const [value, setValue] = useState(name);
  return (
    <TextInput
      autoFocus
      style={layout.edit}
      label={words.rename}
      value={value}
      onChange={setValue}
      onFocus={(event) => event.currentTarget.select()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onBlur={cancel}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isComposing(event)) return;
        if (event.key === "Enter" || event.key === "Escape") {
          event.preventDefault();
          done(event.key === "Enter" && value.trim() !== name ? value.trim() : undefined);
        }
      }}
    />
  );
}
