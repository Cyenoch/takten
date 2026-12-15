import type { Vec2 } from "@takten/math";
import { documentKind, prefabFile } from "@takten/scene";
import {
  cloneElement,
  isValidElement,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from "react";

import { ContextMenu, MenuAt, MenuChoice, MenuItems, MenuSeparator, type MenuEntry } from "../ui";
import { createEntities, type NewEntity, type Place } from "./createEntity";
import type { EditorService } from "./editor";
import { useDocument, useEditor, useExtensions, useUi } from "./hooks";
import { actionTitle, t, titleText } from "./messages";
import { shortcutLabel } from "./shortcuts";
import { useStore } from "./store";
import { entityName, instanceRoots } from "./tree";
import { parseEntityClipboard, pasteEntitiesAt } from "./viewport/select";

const lastPart = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const prefabOf = (file: string) => file.slice(0, -prefabFile("").length);

export interface CreateTargetState {
  readonly screen: Vec2;
  readonly place: Place;
}

/** Builds blank, preset, and prefab creation entries targeting `place` (world coordinates or parent). */
export function buildCreateEntityEntries(
  editor: EditorService,
  place: Place,
): {
  readonly blank: MenuEntry;
  readonly presets: readonly MenuEntry[];
  readonly prefabs: readonly MenuEntry[];
} {
  const open = editor.document;
  const runNew = (what: NewEntity) => () => {
    void createEntities(editor, [what], place);
  };
  const blank: MenuEntry = {
    id: "create.blank",
    title: t.entities.blank,
    icon: "entity",
    run: runNew({}),
  };
  const presets = editor.registry.presets().map((preset): MenuEntry => ({
    id: `create.preset.${preset.id}`,
    title: titleText(preset.title, lastPart(preset.id)),
    icon: editor.iconOf(preset.components),
    run: runNew({ preset: preset.id }),
  }));
  const prefabs =
    open.kind === "ok"
      ? [...editor.connection.state.documents.keys()]
          .filter((path) => documentKind(path) === "prefab" && path !== open.file)
          .map((path): MenuEntry => ({
            id: `create.prefab.${path}`,
            title: prefabOf(path),
            icon: "prefab",
            run: runNew({ prefab: prefabOf(path) }),
          }))
      : [];
  return { blank, presets, prefabs };
}

function CreateAtMenu({
  target,
  onClose,
}: {
  readonly target: CreateTargetState | null;
  onClose(): void;
}) {
  const editor = useEditor();
  if (!target) return null;
  const { blank, presets, prefabs } = buildCreateEntityEntries(editor, target.place);
  return (
    <MenuAt at={target.screen} onClose={onClose}>
      <MenuItems items={[blank]} />
      {presets.length > 0 && (
        <>
          <MenuSeparator />
          <MenuItems items={presets} />
        </>
      )}
      {prefabs.length > 0 && (
        <>
          <MenuSeparator />
          <MenuItems items={prefabs} />
        </>
      )}
    </MenuAt>
  );
}

/** Builds menu items for right-clicking empty viewport canvas at snapped world point `at`. */
export function buildCanvasMenuEntries(
  editor: EditorService,
  at: Vec2,
  options: {
    readonly onOpenCreate: () => void;
    readonly readClipboard?: () => Promise<string>;
  },
): {
  readonly createAndPaste: readonly MenuEntry[];
  readonly viewActions: readonly MenuEntry[];
  readonly toggles: readonly MenuEntry[];
} {
  const open = editor.document;
  const editable = open.kind === "ok" && !open.live;
  const actions = editor.extensions.state.actions;
  const findAction = (id: string) => actions.find((a) => a.id === id);
  const actionEntry = (id: string, titleOverride?: string): MenuEntry | null => {
    const action = findAction(id);
    if (!action || editor.blocked(action) !== null) return null;
    const icon = typeof action.icon === "string" ? action.icon : undefined;
    return {
      id: action.id,
      title: titleOverride ?? actionTitle(action),
      ...(icon !== undefined ? { icon } : {}),
      ...(action.shortcut !== undefined ? { hint: shortcutLabel(action.shortcut) } : {}),
      run: () => editor.perform(action),
    };
  };

  const readClipboard = options.readClipboard ?? (() => navigator.clipboard.readText());
  const createAndPaste: MenuEntry[] = [
    {
      id: "canvas.create",
      title: "Create entity here ▸",
      icon: "plus",
      disabled: !editable,
      run: options.onOpenCreate,
    },
    {
      id: "canvas.paste",
      title: "Paste here",
      icon: "paste",
      hint: shortcutLabel("Mod+V"),
      disabled: !editable,
      run: () => {
        void editor.attempt(
          (async () => {
            const clipboard = parseEntityClipboard(await readClipboard());
            await pasteEntitiesAt(editor, clipboard, { at });
          })(),
        );
      },
    },
  ];

  const viewActions = [
    actionEntry("selectAll"),
    actionEntry("viewport.frameAll", "Frame all"),
    actionEntry("viewport.resetZoom", "Reset zoom (100%)"),
  ].filter((entry): entry is MenuEntry => entry !== null);

  const settings = editor.viewport.state;
  const toggles: MenuEntry[] = [
    {
      id: "canvas.grid",
      title: t.viewport.grid,
      ...(settings.grid ? { icon: "check" as const } : {}),
      hint: shortcutLabel("G"),
      run: () => editor.viewport.set({ grid: !editor.viewport.state.grid }),
    },
    {
      id: "canvas.snap",
      title: "Snap to grid",
      ...(settings.snap ? { icon: "check" as const } : {}),
      hint: shortcutLabel("S"),
      run: () => editor.viewport.set({ snap: !editor.viewport.state.snap }),
    },
  ];

  return { createAndPaste, viewActions, toggles };
}

function CanvasMenuItems({ at, onOpenCreate }: { readonly at: Vec2; onOpenCreate(): void }) {
  const editor = useEditor();
  useDocument();
  useExtensions((state) => state.actions);
  useStore(editor.viewport, (state) => state);
  const { createAndPaste, viewActions, toggles } = buildCanvasMenuEntries(editor, at, {
    onOpenCreate,
  });
  return (
    <>
      <MenuItems items={createAndPaste} />
      {viewActions.length > 0 && (
        <>
          <MenuSeparator />
          <MenuItems items={viewActions} />
        </>
      )}
      <MenuSeparator />
      <MenuItems items={toggles} />
    </>
  );
}

/** Only rendered while the menu is open, so it asks for what can be done then. */
function EntityItems({
  onOpenCreateChild,
}: {
  readonly onOpenCreateChild?: (parent: string) => void;
}) {
  const editor = useEditor();
  const open = useDocument();
  const selection = useUi((state) => state.selection);
  const actions = useExtensions((state) => state.actions);

  const singleEditableParent = (() => {
    if (!onOpenCreateChild || open.kind !== "ok" || open.live || selection.length !== 1)
      return null;
    const [id] = selection;
    if (id === undefined || !open.resolved.entities.has(id)) return null;
    return instanceRoots(open.resolved).get(id) ?? id;
  })();

  const actionItems = actions
    .filter((action) => action.menu === "entity" && editor.blocked(action) === null)
    .map((action): MenuEntry => {
      const icon = typeof action.icon === "string" ? action.icon : undefined;
      return {
        id: action.id,
        title: actionTitle(action),
        ...(icon !== undefined ? { icon } : {}),
        ...(action.shortcut !== undefined ? { hint: shortcutLabel(action.shortcut) } : {}),
        run: () => editor.perform(action),
      };
    });

  const frameAction = actions.find((action) => action.id === "viewport.frame");
  const frameItem: MenuEntry | null =
    frameAction && selection.length > 0 && editor.blocked(frameAction) === null
      ? {
          id: frameAction.id,
          title: t.viewport.frame,
          icon: "frame",
          ...(frameAction.shortcut !== undefined
            ? { hint: shortcutLabel(frameAction.shortcut) }
            : {}),
          run: () => editor.perform(frameAction),
        }
      : null;

  const viewSourceIndex = actionItems.findIndex((item) => item.id === "entity.viewSource");
  const items = [...actionItems];
  if (frameItem) {
    items.splice(viewSourceIndex >= 0 ? viewSourceIndex : items.length, 0, frameItem);
  }

  return (
    <>
      {singleEditableParent !== null && onOpenCreateChild && (
        <>
          <MenuItems
            items={[
              {
                id: "entity.createChild",
                title: "Create child entity ▸",
                icon: "plus",
                run: () => onOpenCreateChild(singleEditableParent),
              },
            ]}
          />
          <MenuSeparator />
        </>
      )}
      <MenuItems items={items} />
    </>
  );
}

/** Which of several entities on top of each other is meant. */
function Under({ ids }: { readonly ids: readonly string[] }) {
  const editor = useEditor();
  const open = useDocument();
  const selected = useUi((state) => state.selection[0]);
  if (open.kind !== "ok") return null;
  return (
    <>
      <MenuChoice
        title={t.viewport.under}
        value={selected ?? ""}
        items={ids.map((id) => ({ value: id, title: entityName(open.resolved, id) }))}
        closes
        onChange={(id) => editor.select([id])}
      />
      <MenuSeparator />
    </>
  );
}

function attachContextPoint(trigger: ReactElement, onPoint: (point: Vec2) => void): ReactElement {
  if (!isValidElement<{ readonly onContextMenu?: (event: ReactMouseEvent) => void }>(trigger)) {
    return trigger;
  }
  const prev = trigger.props.onContextMenu;
  return cloneElement(trigger, {
    onContextMenu: (event: ReactMouseEvent) => {
      onPoint({ x: event.clientX, y: event.clientY });
      prev?.(event);
    },
  });
}

/** The actions for the selected entities. */
export function EntityMenu({
  trigger,
  under = [],
}: {
  readonly trigger: ReactElement;
  /** Entities on top of each other, to choose from. */
  readonly under?: readonly string[];
}) {
  const [screenAt, setScreenAt] = useState<Vec2>({ x: 0, y: 0 });
  const [createTarget, setCreateTarget] = useState<CreateTargetState | null>(null);
  return (
    <>
      <ContextMenu trigger={attachContextPoint(trigger, setScreenAt)}>
        {under.length > 1 && <Under ids={under} />}
        <EntityItems
          onOpenCreateChild={(parent) => setCreateTarget({ screen: screenAt, place: { parent } })}
        />
      </ContextMenu>
      <CreateAtMenu target={createTarget} onClose={() => setCreateTarget(null)} />
    </>
  );
}

export type ViewportMenuTarget =
  | { readonly kind: "entity"; readonly under: readonly string[]; readonly screen: Vec2 }
  | { readonly kind: "canvas"; readonly world: Vec2; readonly screen: Vec2 };

/** Context-aware viewport menu: opens `EntityMenu` on entity hits or `CanvasMenu` on empty space. */
export function ViewportContextMenu({
  trigger,
  target,
}: {
  readonly trigger: ReactElement;
  readonly target: ViewportMenuTarget | null;
}) {
  const [createTarget, setCreateTarget] = useState<CreateTargetState | null>(null);
  return (
    <>
      <ContextMenu trigger={trigger}>
        {target?.kind === "canvas" ? (
          <CanvasMenuItems
            at={target.world}
            onOpenCreate={() =>
              setCreateTarget({ screen: target.screen, place: { at: target.world } })
            }
          />
        ) : (
          <>
            {target && target.under.length > 1 && <Under ids={target.under} />}
            <EntityItems
              onOpenCreateChild={(parent) =>
                setCreateTarget({
                  screen: target?.screen ?? { x: 0, y: 0 },
                  place: { parent },
                })
              }
            />
          </>
        )}
      </ContextMenu>
      <CreateAtMenu target={createTarget} onClose={() => setCreateTarget(null)} />
    </>
  );
}
