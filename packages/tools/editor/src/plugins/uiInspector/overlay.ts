import { FRAME_ORDER, type Plugin } from "@takten/core";
import { Debug } from "@takten/debug";
import { Render } from "@takten/render";
import { nodeAt, UiApi, type Ui, type UiNode } from "@takten/ui";
import { createUiDebug, type UiDebugController, type UiDebugOverlay } from "@takten/ui/debug";

import { Store } from "../../client/store";

export interface UiPickState {
  readonly active: boolean;
  readonly hoveredId: number | null;
  readonly selectedId: number | null;
  readonly pickSeq?: number;
}

export const UI_DEBUG_OVERLAY_ITEMS: readonly {
  readonly key: UiDebugOverlay;
  readonly label: string;
}[] = [
  { key: "boxModel", label: "Box Model" },
  { key: "flexGrid", label: "Flex / Grid" },
  { key: "focusGraph", label: "Focus Graph" },
  { key: "safeArea", label: "Safe Area" },
  { key: "perfWarnings", label: "Perf Warnings" },
];

export function createUiPickStore(): Store<UiPickState> {
  return new Store<UiPickState>({
    active: false,
    hoveredId: null,
    selectedId: null,
  });
}

/** Finds a live `UiNode` in `root` by its numeric `id`, returning undefined when absent or disposed. */
export function findUiNodeById(root: UiNode, id: number): UiNode | undefined {
  if (root.disposed) return undefined;
  if (root.id === id) return root;
  for (let i = 0; i < root.children.length; i++) {
    const found = findUiNodeById(root.children[i]!, id);
    if (found) return found;
  }
  return undefined;
}

/** Picks the frontmost `UiNode` at viewport CSS coordinates `(offsetX, offsetY)` in `ui`. */
export function pickUiNodeAt(ui: Ui, offsetX: number, offsetY: number): UiNode | undefined {
  const scale = ui.viewport.peek().scale;
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return nodeAt(ui.root, offsetX / safeScale, offsetY / safeScale);
}

/** Synchronizes hovered/selected `UiNode` targets onto the active `UiDebugController`. */
export function syncUiDebugTargets(ui: Ui, controller: UiDebugController, pick: UiPickState): void {
  const selected = pick.selectedId !== null ? findUiNodeById(ui.root, pick.selectedId) : undefined;
  const hovered = pick.hoveredId !== null ? findUiNodeById(ui.root, pick.hoveredId) : undefined;
  controller.setTarget(selected, hovered);
}

/**
 * Presentation-only plugin that keeps `uiDebug` target refs synced at 60 FPS and draws
 * pick-mode box-model highlights even when the full `"ui"` debug layer is toggled off.
 */
export function uiPickOverlayPlugin(
  uiDebug: UiDebugController,
  uiPick: Store<UiPickState>,
): Plugin {
  // Box-model canvas colors are owned internally by @takten/ui/debug; UiDebugOptions exposes no palette hook yet.
  const pickOnlyDebug = createUiDebug({
    boxModel: true,
    flexGrid: false,
    focusGraph: false,
    safeArea: false,
    perfWarnings: false,
  });

  return {
    name: "editor.uiPickOverlay",
    build(b) {
      b.presentationFrame(
        "editor.uiPickOverlay",
        (app) => {
          const ui = app.tryGet(UiApi);
          const render = app.tryGet(Render);
          if (!ui || !render) return () => {};
          return () => {
            const pick = uiPick.state;
            syncUiDebugTargets(ui, uiDebug, pick);
            if (!pick.active) return;
            const debug = app.tryGet(Debug);
            const uiLayer = debug?.layers.find((layer) => layer.name === "ui");
            if (uiLayer?.enabled && uiDebug.overlays.boxModel) return;
            pickOnlyDebug.setTarget(uiDebug.selected, uiDebug.hovered);
            pickOnlyDebug.draw(ui, render.debug);
          };
        },
        FRAME_ORDER.views + 2,
      );
    },
  };
}
