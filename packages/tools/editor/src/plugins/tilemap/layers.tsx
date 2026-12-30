import type { ResolvedEntity } from "@takten/scene";
import { inspectLayerDelete, type LayerEntityUse } from "@takten/tilemap/editing";
import * as stylex from "@stylexjs/stylex";
import { useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";

import {
  t,
  useDocument,
  useEditor,
  useSession,
  useStore,
  type EditorService,
} from "../../client/api";
import {
  Button,
  ContextMenu,
  Dialog,
  Icon,
  IconButton,
  Menu,
  MenuItems,
  MenuSeparator,
  RowButton,
  ScrollFade,
  shared,
  type MenuEntry,
} from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { NewLayer } from "./create";
import type { TilemapDrafts } from "./createModel";
import { dropIndex, mapLayerCount, targetOf, tileLayers, type LayerTarget } from "./model";
import type { ToolStore } from "./state";

const words = t.tilemap;
const LAYER_DRAG = "application/x-engine-tile-layer";
const UP_ICON = { path: "M4 10l4-4 4 4" };
const DIM_ICON = { path: "M8 2.5 14 6 8 9.5 2 6zM2 10l6 3.5 6-3.5" };

const styles = stylex.create({
  layers: { flexShrink: 0, display: "flex", flexDirection: "column", width: 184 },
  tools: { flexShrink: 0, display: "flex", gap: space.xs, padding: size.inset },
  toEnd: { marginInlineStart: "auto" },
  list: {
    flexGrow: 1,
    minHeight: 0,
    paddingInline: space.s,
    paddingBottom: space.m,
    overflow: "auto",
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    borderRadius: radius.control,
  },
  rowButton: {
    flexGrow: 1,
    minWidth: 0,
    width: "auto",
  },
  dragging: { opacity: 0.45 },
  dropBefore: { boxShadow: `inset 0 2px 0 0 ${color.accent}` },
  dropAfter: { boxShadow: `inset 0 -2px 0 0 ${color.accent}` },
  dialogBody: {
    display: "flex",
    flexDirection: "column",
    gap: space.l,
    padding: space.xl,
  },
  notice: {
    display: "flex",
    alignItems: "flex-start",
    gap: space.m,
    margin: 0,
  },
  error: { color: color.error },
  usesBox: {
    display: "flex",
    flexDirection: "column",
    maxHeight: "36vh",
    overflow: "hidden",
    borderRadius: radius.control,
    backgroundColor: color.field,
  },
  uses: {
    flex: "1 1 auto",
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    gap: space.s,
    margin: 0,
    padding: space.m,
    overflow: "auto",
    listStyle: "none",
  },
  useItem: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    paddingBlock: space.xs,
    paddingInline: space.s,
  },
  useHead: {
    display: "flex",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: space.l,
  },
  useName: { fontWeight: font.strong, overflowWrap: "anywhere" },
  useFile: { color: color.muted, fontSize: size.small, overflowWrap: "anywhere" },
  useReason: { color: color.error, fontSize: size.small },
  footer: {
    display: "flex",
    justifyContent: "flex-end",
    gap: space.m,
    paddingTop: space.s,
  },
});

interface DraggedLayer {
  readonly file: string;
  readonly index: number;
  readonly entity: string;
}

interface DropTarget {
  readonly entity: string;
  readonly place: "before" | "after";
}

interface DeletingLayer {
  readonly file: string;
  readonly path: string;
  readonly index: number;
  readonly name: string;
}

function componentLabel(editor: EditorService, name: string): string {
  const title = editor.registry.get(name)?.title;
  if (!title) return name;
  return typeof title === "string" ? title : (title.en ?? title["zh-CN"] ?? name);
}

function blockerText(editor: EditorService, use: LayerEntityUse): string {
  const parts: string[] = [];
  if (use.children.length > 0) parts.push(words.reasonChildren(use.children.join(", ")));
  if (use.otherComponents.length > 0) {
    parts.push(
      words.reasonComponents(use.otherComponents.map((c) => componentLabel(editor, c)).join(", ")),
    );
  }
  if (use.isPrefabRoot) parts.push(words.reasonPrefabRoot);
  if (use.overriddenToOtherLayer) parts.push(words.reasonOverridden);
  return parts.join("; ");
}

function focusRow(list: HTMLElement | null, entity: string): void {
  const doc = list?.ownerDocument;
  if (!list || !doc) return;
  doc.defaultView?.requestAnimationFrame(() => {
    const row = [...list.querySelectorAll<HTMLElement>("[data-layer-entity]")].find(
      (el) => el.dataset["layerEntity"] === entity,
    );
    row?.querySelector<HTMLButtonElement>("button")?.focus();
  });
}

export function Layers({
  state,
  drafts,
  target,
  settings,
}: {
  readonly state: ToolStore;
  readonly drafts: TilemapDrafts;
  readonly target: LayerTarget | null;
  readonly settings: ReactNode;
}) {
  const editor = useEditor();
  const open = useDocument();
  const dim = useStore(state, (s) => s.dim);
  const layers = tileLayers(editor);
  const editable = open.kind === "ok" && !open.live;
  const listRef = useRef<HTMLDivElement>(null);
  const [dragged, setDragged] = useState<DraggedLayer | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);
  const [deleting, setDeleting] = useState<DeletingLayer | null>(null);

  if (layers.length === 0) return null;

  const moveLayer = async (
    file: string,
    from: number,
    to: number,
    refocusEntity?: string,
  ): Promise<void> => {
    if (from === to) return;
    const ok = await editor.run("tilemap.moveLayer", { file, from, to });
    if (ok && refocusEntity) focusRow(listRef.current, refocusEntity);
  };

  return (
    <div {...stylex.props(styles.layers)}>
      <div {...stylex.props(styles.tools)}>
        <IconButton
          icon={DIM_ICON}
          label={words.dim}
          pressed={dim}
          onClick={() => state.set({ dim: !dim })}
        />
        <span {...stylex.props(styles.toEnd)} />
        {target && settings}
        {target && !target.imported && editor.hasCommand("tilemap.addLayer") && (
          <NewLayer target={target} slot={drafts.layer} />
        )}
      </div>
      <ScrollFade ref={listRef} style={styles.list} role="group" aria-label={words.layers}>
        {layers.map((entity, position) => (
          <LayerRow
            key={entity.id}
            entity={entity}
            selected={editor.selected.some((selected) => selected.id === entity.id)}
            editable={editable}
            dragged={dragged}
            drop={drop?.entity === entity.id ? drop.place : null}
            onStartDrag={setDragged}
            onDropTarget={setDrop}
            onEndDrag={() => {
              setDragged(null);
              setDrop(null);
            }}
            onMove={(file, from, to, refocus) => void moveLayer(file, from, to, refocus)}
            onDelete={setDeleting}
            onFocusNeighbour={(delta) => {
              const next = layers[position + delta];
              if (next) focusRow(listRef.current, next.id);
            }}
          />
        ))}
      </ScrollFade>
      {deleting && <DeleteLayerDialog layer={deleting} onClose={() => setDeleting(null)} />}
    </div>
  );
}

function LayerRow({
  entity,
  selected,
  editable,
  dragged,
  drop,
  onStartDrag,
  onDropTarget,
  onEndDrag,
  onMove,
  onDelete,
  onFocusNeighbour,
}: {
  readonly entity: ResolvedEntity;
  readonly selected: boolean;
  readonly editable: boolean;
  readonly dragged: DraggedLayer | null;
  readonly drop: "before" | "after" | null;
  onStartDrag(item: DraggedLayer): void;
  onDropTarget(target: DropTarget | null): void;
  onEndDrag(): void;
  onMove(file: string, from: number, to: number, refocusEntity?: string): void;
  onDelete(layer: DeletingLayer): void;
  onFocusNeighbour(delta: -1 | 1): void;
}) {
  const editor = useEditor();
  const target = editable ? targetOf(editor, entity) : null;
  const info = target?.imported ? null : target;
  const count = info ? mapLayerCount(editor, info.file) : 0;
  const canMoveCommand = editor.hasCommand("tilemap.moveLayer");
  const canDeleteCommand = editor.hasCommand("tilemap.deleteLayer");
  const canReorder = info !== null && count > 1 && canMoveCommand;
  const canMoveUp = info !== null && info.index > 0 && canMoveCommand;
  const canMoveDown = info !== null && info.index < count - 1 && canMoveCommand;
  const canDelete = info !== null && count > 1 && canDeleteCommand;

  const requestDelete = () => {
    if (!info) return;
    onDelete({ file: info.file, path: info.path, index: info.index, name: info.layer.name });
  };

  const menuMoveItems: MenuEntry[] = info
    ? [
        {
          id: "move-up",
          title: words.moveUp,
          icon: UP_ICON,
          hint: "Alt+↑",
          disabled: !canMoveUp,
          run: () => onMove(info.file, info.index, info.index - 1, entity.id),
        },
        {
          id: "move-down",
          title: words.moveDown,
          icon: "down",
          hint: "Alt+↓",
          disabled: !canMoveDown,
          run: () => onMove(info.file, info.index, info.index + 1, entity.id),
        },
      ]
    : [];
  const menuDeleteItems: MenuEntry[] = info
    ? [
        {
          id: "delete",
          title: words.deleteLayer,
          icon: "trash",
          hint: canDelete ? undefined : words.deleteLastLayer,
          disabled: !canDelete,
          run: requestDelete,
        },
      ]
    : [];

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      if (event.key === "ArrowUp") {
        event.preventDefault();
        if (info && canMoveUp) onMove(info.file, info.index, info.index - 1, entity.id);
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        if (info && canMoveDown) onMove(info.file, info.index, info.index + 1, entity.id);
      }
      return;
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      onFocusNeighbour(-1);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      onFocusNeighbour(1);
    } else if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      if (info && canDeleteCommand) requestDelete();
    }
  };

  const canTakeDrop = (event: DragEvent<HTMLDivElement>): boolean =>
    info !== null &&
    dragged !== null &&
    dragged.file === info.file &&
    dragged.index !== info.index &&
    event.dataTransfer.types.includes(LAYER_DRAG);

  const placeFor = (event: DragEvent<HTMLDivElement>): "before" | "after" => {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
  };

  const row = (
    <div
      data-layer-entity={entity.id}
      draggable={canReorder}
      onKeyDown={handleKeyDown}
      onDragStart={(event) => {
        if (!info || !canReorder) return;
        event.dataTransfer.setData(LAYER_DRAG, String(info.index));
        event.dataTransfer.effectAllowed = "move";
        onStartDrag({ file: info.file, index: info.index, entity: entity.id });
      }}
      onDragOver={(event) => {
        if (!canTakeDrop(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        onDropTarget({ entity: entity.id, place: placeFor(event) });
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onDropTarget(null);
        }
      }}
      onDrop={(event) => {
        if (!info || !dragged || !canTakeDrop(event)) return;
        event.preventDefault();
        const to = dropIndex(dragged.index, info.index, placeFor(event), count);
        onEndDrag();
        onMove(info.file, dragged.index, to, dragged.entity);
      }}
      onDragEnd={onEndDrag}
      {...stylex.props(
        styles.row,
        dragged?.entity === entity.id && styles.dragging,
        drop === "before" && styles.dropBefore,
        drop === "after" && styles.dropAfter,
      )}
    >
      <RowButton
        selected={selected}
        style={styles.rowButton}
        onPress={() => editor.select([entity.id])}
      >
        <span {...stylex.props(shared.ellipsis)}>{entity.id}</span>
      </RowButton>
      {info && (
        <Menu trigger={<IconButton small icon="more" label={words.layerMenu(entity.id)} />}>
          <MenuItems items={menuMoveItems} />
          <MenuSeparator />
          <MenuItems items={menuDeleteItems} />
        </Menu>
      )}
    </div>
  );

  if (!info) return row;
  return (
    <ContextMenu trigger={row}>
      <MenuItems items={menuMoveItems} />
      <MenuSeparator />
      <MenuItems items={menuDeleteItems} />
    </ContextMenu>
  );
}

function DeleteLayerDialog({ layer, onClose }: { readonly layer: DeletingLayer; onClose(): void }) {
  const editor = useEditor();
  const documents = useSession((s) => s.documents);
  const count = mapLayerCount(editor, layer.file);
  const [busy, setBusy] = useState(false);

  const plan = inspectLayerDelete(documents, editor.registry, layer.path, layer.index);
  const isLast = count <= 1;
  const blocked = isLast || plan.blockers.length > 0;

  const confirm = async () => {
    setBusy(true);
    try {
      const ok = await editor.run("tilemap.deleteLayer", {
        file: layer.file,
        index: layer.index,
      });
      if (ok) onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open titled label={words.deleteLayerTitle(layer.name)} onClose={onClose}>
      <div {...stylex.props(styles.dialogBody)}>
        {isLast ? (
          <p {...stylex.props(styles.notice, styles.error)}>
            <Icon name="problem" />
            <span>{words.deleteLastLayer}</span>
          </p>
        ) : plan.blockers.length > 0 ? (
          <>
            <p {...stylex.props(styles.notice, styles.error)}>
              <Icon name="problem" />
              <span>{words.deleteLayerBlocked}</span>
            </p>
            <div {...stylex.props(styles.usesBox)}>
              <ScrollFade as="ul" style={styles.uses}>
                {plan.blockers.map((item) => (
                  <li key={`${item.file}:${item.entity}`} {...stylex.props(styles.useItem)}>
                    <div {...stylex.props(styles.useHead)}>
                      <span {...stylex.props(styles.useName)}>{item.entity}</span>
                      <span {...stylex.props(styles.useFile)}>{item.file}</span>
                    </div>
                    <span {...stylex.props(styles.useReason)}>{blockerText(editor, item)}</span>
                  </li>
                ))}
              </ScrollFade>
            </div>
          </>
        ) : (
          <>
            <p {...stylex.props(styles.notice)}>
              {plan.uses.length > 0 ? words.deleteLayerEntities : words.deleteLayerUnused}
            </p>
            {plan.uses.length > 0 && (
              <div {...stylex.props(styles.usesBox)}>
                <ScrollFade as="ul" style={styles.uses}>
                  {plan.uses.map((item) => (
                    <li key={`${item.file}:${item.entity}`} {...stylex.props(styles.useItem)}>
                      <div {...stylex.props(styles.useHead)}>
                        <span {...stylex.props(styles.useName)}>{item.entity}</span>
                        <span {...stylex.props(styles.useFile)}>{item.file}</span>
                      </div>
                    </li>
                  ))}
                </ScrollFade>
              </div>
            )}
          </>
        )}
        <div {...stylex.props(styles.footer)}>
          {blocked ? (
            <Button look="plain" onClick={onClose}>
              {t.app.close}
            </Button>
          ) : (
            <>
              <Button look="plain" disabled={busy} onClick={onClose}>
                {words.cancel}
              </Button>
              <Button look="danger" disabled={busy} onClick={() => void confirm()}>
                {words.confirmDelete}
              </Button>
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
