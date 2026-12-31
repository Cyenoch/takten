import type { App } from "@takten/core";
import { currentSceneContext, presentationPartId } from "@takten/scene/runtime";
import type { EntityId, World } from "@takten/ecs";
import type { SpatialRender, View3D } from "@takten/render";

import type { EditorService } from "../editor";
import { flagsForFile } from "../tree";

/** A handle, a planar click or a newer read also supersedes a pending GPU read. */
export class SpatialSelection {
  private intent = 0;

  cancel(): void {
    this.intent++;
  }

  constructor(
    private readonly editor: EditorService,
    private readonly eligible?: (id: string) => boolean,
  ) {}

  select(id: string | undefined, add: boolean) {
    this.cancel();
    const { selection } = this.editor.ui.state;
    if (!add) this.editor.select(id === undefined ? [] : [id]);
    else if (id !== undefined)
      this.editor.select(
        selection.includes(id) ? selection.filter((other) => other !== id) : [...selection, id],
      );
  }

  async pick(
    spatial: SpatialRender,
    view: View3D,
    world: World,
    x: number,
    y: number,
    add: boolean,
    resolve: (entity: EntityId) => string | undefined,
    app?: App,
  ) {
    const request = ++this.intent;
    if (spatial.kind !== "rendered") return;
    const { selection, file } = this.editor.ui.state;
    const flags = flagsForFile(file);
    const { documents } = this.editor.connection.state;
    const restored = world.restoreCount;
    const visit = app && currentSceneContext(app)?.instance;
    const hit = await spatial.pick(view, x, y);
    if (
      request !== this.intent ||
      file !== this.editor.ui.state.file ||
      flags !== flagsForFile(file) ||
      selection !== this.editor.ui.state.selection ||
      documents !== this.editor.connection.state.documents ||
      restored !== world.restoreCount
    )
      return;
    if (hit.kind === "unavailable") throw new Error(hit.reason);
    if (hit.kind === "miss") this.select(undefined, add);
    if (hit.kind !== "hit" || hit.world.disposed || !hit.world.isActive(hit.entity)) return;
    if (app?.hasPresentation && hit.world === app.presentation) {
      if (!visit || currentSceneContext(app)?.instance !== visit) return;
      const id = presentationPartId(app, visit, hit.entity);
      if (id !== undefined && (!this.eligible || this.eligible(id))) this.select(id, add);
      return;
    }
    if (hit.world !== world) return;
    const id = resolve(hit.entity);
    if (id !== undefined) this.select(id, add);
  }
}
