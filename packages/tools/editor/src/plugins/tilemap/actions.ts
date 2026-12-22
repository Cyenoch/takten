import {
  composeTransforms,
  EMPTY,
  FLIP_X,
  FLIP_Y,
  paintCells,
  ROTATE_90,
  TRANSPOSE,
} from "@takten/tilemap";
import { copyCells, paintCommand } from "@takten/tilemap/editing";
import type { DuplicateRegistrationError } from "@takten/tools-host/plugins";
import { Effect, type Scope } from "effect";

import { t, UserError, type EditorRegistrationError, type EditorService } from "../../client/api";
import type { IconSource } from "../../ui";
import { selectedTarget } from "./model";
import type { TileMode, TileToolState, ToolStore } from "./state";

export const TOOL = "tiles";

export const MODES: readonly {
  readonly id: TileMode;
  readonly shortcut: string;
  readonly icon: IconSource;
}[] = [
  {
    id: "select",
    shortcut: "S",
    icon: { path: "M3 3h3M10 3h3v3M13 10v3h-3M6 13H3v-3M3 6V3M8 3v.1M8 13v.1M3 8h.1M13 8h.1" },
  },
  { id: "pencil", shortcut: "D", icon: "brush" },
  {
    id: "line",
    shortcut: "L",
    icon: {
      path: "M3.5 12.5l9-9M2.5 12.5a1 1 0 1 0 2 0 1 1 0 0 0-2 0M11.5 3.5a1 1 0 1 0 2 0 1 1 0 0 0-2 0",
    },
  },
  { id: "rectangle", shortcut: "R", icon: { path: "M2.5 4h11v8h-11z" } },
  {
    id: "fill",
    shortcut: "B",
    icon: {
      path: "M7 2.5 12.5 8 7.5 13 2.5 8zM4 8h7.5M13.5 10.5c.8 1.2.8 2.3 0 2.5-.9-.2-.9-1.3 0-2.5",
    },
  },
  {
    id: "pick",
    shortcut: "P",
    icon: { path: "M3 13l1-3 5-5 2 2-5 5zM8 4l4 4M10 6l1.8-1.8a1.2 1.2 0 0 0-1.7-1.7L8.3 4.3" },
  },
];

/** Turns of the brush, in the order of their buttons. */
export const TURNS = [
  {
    id: "turnLeft",
    shortcut: "Z",
    by: TRANSPOSE | FLIP_Y,
    path: "M3 8a5 5 0 1 0 1.6-3.7M3 2.5v3h3",
  },
  { id: "turnRight", shortcut: "X", by: ROTATE_90, path: "M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3" },
  { id: "flipX", shortcut: "C", by: FLIP_X, path: "M8 2.5v11M6 5 2.5 11H6zM10 5l3.5 6H10z" },
  { id: "flipY", shortcut: "V", by: FLIP_Y, path: "M2.5 8h11M5 6l6-3.5V6zM5 10l6 3.5V10z" },
] as const;

export const ERASER = {
  shortcut: "E",
  path: "M6 13 2.5 9.5 9 3l4.5 4.5L8 13zM5.5 6.5 10 11M8 13h5.5",
};

/** Whoever chooses what to paint wants to paint, also if it was chosen already. */
export function choosePaint(
  editor: EditorService,
  state: ToolStore,
  paint: Partial<TileToolState>,
): void {
  const { mode } = state.state;
  state.set({ ...paint, mode: mode === "select" || mode === "pick" ? "pencil" : mode });
  editor.viewport.set({ tool: TOOL });
}

export const turnBrush = (state: ToolStore, by: number): void =>
  state.set({ transform: composeTransforms(by, state.state.transform) });

export const toggleErase = (state: ToolStore): void => state.set({ erase: !state.state.erase });

/** What can be done while the tool is active, with the keys that Godot has for it. */
export function tileActions(
  editor: EditorService,
  state: ToolStore,
  owner = "editor-tilemap",
): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
  return Effect.gen(function* () {
    const words = t.tilemap;
    const needsLayer = () => (selectedTarget(editor) ? null : words.selectEditable);
    for (const { id, shortcut, icon } of MODES) {
      yield* editor.action(
        {
          id: `tiles.${id}`,
          icon,
          title: words.mode[id],
          shortcut,
          tool: TOOL,
          blocked: needsLayer,
          run: () => state.set({ mode: id }),
        },
        owner,
      );
    }
    for (const { id, shortcut, by, path } of TURNS) {
      yield* editor.action(
        {
          id: `tiles.${id}`,
          icon: { path },
          title: words[id],
          shortcut,
          tool: TOOL,
          blocked: needsLayer,
          run: () => turnBrush(state, by),
        },
        owner,
      );
    }
    yield* editor.action(
      {
        id: "tiles.erase",
        icon: { path: ERASER.path },
        title: words.erase,
        shortcut: ERASER.shortcut,
        tool: TOOL,
        blocked: needsLayer,
        run: () => toggleErase(state),
      },
      owner,
    );

    const selected = () => {
      const target = selectedTarget(editor);
      const { selection } = state.state;
      return target && selection?.entity === target.entity
        ? { target, cells: selection.cells }
        : null;
    };
    const copy = () => {
      const now = selected();
      const clipboard = now && copyCells(now.target.layer, now.target.tileset.grid, now.cells);
      if (!clipboard) throw new UserError(words.nothingSelected);
      state.set({ clipboard });
    };
    const erase = async () => {
      const now = selected();
      if (!now) throw new UserError(words.nothingSelected);
      const { file, layer } = now.target;
      const command = paintCommand(file, layer.name, paintCells(layer, now.cells, EMPTY));
      if (command) await editor.run(command.name, command.input);
    };
    const onSelection = { tool: TOOL, blocked: () => (selected() ? null : t.blocked.tiles) };
    yield* editor.action(
      {
        id: "tiles.copy",
        icon: "copy",
        title: words.copy,
        shortcut: "Mod+C",
        ...onSelection,
        run: copy,
      },
      owner,
    );
    yield* editor.action(
      {
        id: "tiles.cut",
        icon: "cut",
        title: words.cut,
        shortcut: "Mod+X",
        ...onSelection,
        run: () => {
          copy();
          return erase();
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "tiles.paste",
        icon: "paste",
        title: words.paste,
        shortcut: "Mod+V",
        tool: TOOL,
        blocked: () => (state.state.clipboard ? needsLayer() : t.blocked.copied),
        // The pasted tiles are on the pointer, like any other brush.
        run: () =>
          state.set({
            brush: state.state.clipboard,
            transform: 0,
            paints: "tiles",
            random: false,
            erase: false,
            mode: "pencil",
          }),
      },
      owner,
    );
    for (const [id, shortcut] of [
      ["tiles.delete", "Delete"],
      ["tiles.deleteBack", "Backspace"],
    ] as const) {
      yield* editor.action(
        {
          id,
          icon: "trash",
          title: words.delete,
          shortcut,
          ...onSelection,
          hidden: shortcut !== "Delete",
          run: erase,
        },
        owner,
      );
    }
    yield* editor.action(
      {
        id: "tiles.selectNone",
        icon: "select",
        title: words.selectNone,
        shortcut: "Escape",
        tool: TOOL,
        run() {
          if (editor.view.state.current?.cancelGesture()) return;
          if (selected()) state.set({ selection: null });
          else editor.select([]);
        },
      },
      owner,
    );
  });
}
