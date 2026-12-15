import { Effect, Layer } from "effect";

import { definePlugin, EditorServiceKey, t } from "../../client/api";
import { AnchorControl } from "./control";
import { ANCHOR_ICON, anchorTool } from "./tool";

const TOOL_ID = "anchor";
const ANCHOR_COMPONENTS = new Set(["Sprite", "Text2D"]);

/** Nine-place anchor picker for Sprite and Text2D, and a canvas anchor tool for Sprite. */
export const anchorPlugin = definePlugin({
  name: "editor-anchor",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const owner = "editor-anchor";
        yield* editor.fieldControl(
          {
            fits: (component, fields) =>
              ANCHOR_COMPONENTS.has(component) &&
              fields.length === 2 &&
              fields[0] === "anchorX" &&
              fields[1] === "anchorY",
            render: AnchorControl,
          },
          owner,
        );
        yield* editor.viewportTool(
          {
            id: TOOL_ID,
            title: t.anchor.title,
            icon: ANCHOR_ICON,
            shortcut: "A",
            when: "Sprite",
            create: anchorTool,
          },
          owner,
        );
        yield* editor.action(
          {
            id: "anchor.done",
            title: t.anchor.done,
            shortcut: "Escape",
            tool: TOOL_ID,
            hidden: true,
            run() {
              if (!editor.view.state.current?.cancelGesture()) {
                editor.viewport.set({ tool: "select" });
              }
            },
          },
          owner,
        );
      }),
    ),
});
