import type { EntityId, World } from "@takten/ecs";
import type { SpatialRender, View3D } from "@takten/render";

import type { EditorService } from "../editor";

/** A handle, a planar click or a newer read also supersedes a pending GPU read. */
export class SpatialSelection {
  private intent = 0;

  cancel(): void {
    this.intent++;
  }

  constructor(private readonly editor: EditorService) {}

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
  ) {
    const request = ++this.intent;
    if (spatial.kind !== "rendered") return;
    const { selection, file } = this.editor.ui.state;
    const { documents } = this.editor.connection.state;
    const restored = world.restoreCount;
    const hit = await spatial.pick(view, x, y);
    if (
      request !== this.intent ||
      file !== this.editor.ui.state.file ||
      selection !== this.editor.ui.state.selection ||
      documents !== this.editor.connection.state.documents ||
      restored !== world.restoreCount
    )
      return;
    if (hit.kind === "unavailable") throw new Error(hit.reason);
    if (hit.kind === "miss") this.select(undefined, add);
    if (hit.kind !== "hit" || hit.world !== world || !world.isAlive(hit.entity)) return;
    const id = resolve(hit.entity);
    if (id !== undefined) this.select(id, add);
  }
}
