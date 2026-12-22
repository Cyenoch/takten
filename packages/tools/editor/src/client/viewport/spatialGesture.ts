import type { EntityId } from "@takten/ecs";
import { affine3D, type Pose3D } from "@takten/math";
import type { View3D } from "@takten/render";
import { addTransform3D, GlobalTransform3D, Transform3D } from "@takten/transform";
import { Object3D, Quaternion } from "three";
import type { TransformControls } from "three/addons/controls/TransformControls.js";

import type { EditView } from "./editView";
import { placeProxy, poseFromProxy, rotationOf, snapProxy } from "./spatialTransform";

function parentSpace(view: EditView, id: string) {
  const { world } = view.app;
  const doc = view.editor.document;
  const rotation = new Quaternion();
  let matrix;
  if (doc.kind === "ok") {
    let parent = doc.resolved.entities.get(id)?.parent;
    while (parent) {
      const entity = view.entity(parent);
      if (entity !== undefined && world.has(entity, Transform3D)) {
        matrix ??= world.get(entity, GlobalTransform3D);
        rotation.premultiply(rotationOf(world.get(entity, Transform3D)));
      }
      parent = doc.resolved.entities.get(parent)?.parent;
    }
  }
  return { matrix: matrix ?? affine3D.identity(), rotation };
}

function bind(
  view: EditView,
  id: string,
  entity: EntityId,
  control: TransformControls,
  proxy: Object3D,
) {
  const local = view.app.world.get(entity, Transform3D);
  const { matrix, rotation } = parentSpace(view, id);
  return placeProxy(proxy, local, matrix, control.space, rotation);
}

function changedFields(before: Pose3D, after: Pose3D) {
  const fields: Partial<Pose3D> = {};
  for (const field of Object.keys(before) as (keyof Pose3D)[]) {
    if (Math.abs(before[field] - after[field]) > 1e-10) fields[field] = after[field];
  }
  return fields;
}

/** Temporary pose in the edit World. Only release can write to the session. */
function begin(
  view: EditView,
  id: string,
  entity: EntityId,
  control: TransformControls,
  proxy: Object3D,
) {
  const { editor, app } = view;
  const { world } = app;
  const { file, selection } = editor.ui.state;
  const { tool } = editor.viewport.state;
  const { documents, status } = editor.connection.state;
  const pose = editor.activePose;
  const start = bind(view, id, entity, control, proxy);
  const valid = () =>
    editor.view.state.current === view &&
    editor.ui.state.file === file &&
    editor.ui.state.selection === selection &&
    editor.connection.state.documents === documents &&
    editor.connection.state.status.revision === status.revision &&
    editor.activePose === pose &&
    editor.running.state.resolved === null &&
    editor.viewport.state.tool === tool &&
    view.entity(id) === entity &&
    view.shapes.isEligible(id);
  const revision = editor.connection.request({ type: "list" }).then(
    (info) => info.revision,
    (error: unknown) => {
      editor.report(error);
      return undefined;
    },
  );
  let preview: Pose3D | undefined;
  function restore() {
    if (preview && view.entity(id) === entity && world.isAlive(entity))
      addTransform3D(world, entity, start.local);
  }
  return {
    valid,
    restore,
    update(camera: View3D, snap: boolean, radius: number) {
      if (snap) snapProxy(camera, start, proxy, control.mode, control.axis ?? "", radius);
      const next = poseFromProxy(start, proxy, control.mode);
      for (const field of Object.keys(changedFields(start.local, next))) {
        const lock = editor.lockOf(id, Transform3D.name, field);
        if (lock) throw new Error(lock);
      }
      addTransform3D(world, entity, next);
      preview = next;
    },
    async commit() {
      restore();
      if (!preview || file === null) return;
      const fields = changedFields(start.local, preview);
      if (!Object.keys(fields).length) return;
      const expected = await revision;
      if (!expected || !valid()) return;
      const commands = [
        { name: "component.set", input: { file, entity: id, component: "Transform3D", fields } },
      ];
      await editor.sendAll("component.set", pose?.rewrite(commands) ?? commands, expected);
    },
  };
}

export class SpatialGesture {
  readonly proxy = new Object3D();
  private active: ReturnType<typeof begin> | undefined;
  private id: string | undefined;

  constructor(
    private readonly view: EditView,
    private readonly control: TransformControls,
  ) {}

  get dragging() {
    return !!this.active;
  }

  attach(id: string | undefined) {
    const { control, view } = this;
    const tool = view.editor.viewport.state.tool;
    const mode = tool === "move" ? "translate" : tool;
    if (this.active && !this.active.valid()) this.cancel();
    if (this.active) return;
    this.id = id;
    const entity = id === undefined ? undefined : view.entity(id);
    if (
      !id ||
      entity === undefined ||
      !view.shapes.isEligible(id) ||
      !view.app.world.has(entity, Transform3D) ||
      (mode !== "translate" && mode !== "rotate" && mode !== "scale")
    ) {
      if (control.object) control.detach();
      return;
    }
    control.setMode(mode);
    bind(view, id, entity, control, this.proxy);
    if (control.object !== this.proxy) control.attach(this.proxy);
  }

  start() {
    const { view, id, control } = this;
    if (!id || !view.shapes.isEligible(id)) return;
    const entity = view.entity(id);
    if (entity !== undefined) this.active = begin(view, id, entity, control, this.proxy);
  }

  move(camera: View3D, snap: boolean, radius: number) {
    if (!this.active?.valid()) {
      this.cancel();
      return;
    }
    try {
      this.active.update(camera, snap, radius);
    } catch (error) {
      this.cancel();
      this.view.editor.report(
        new Error(
          `${this.id} Transform3D: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        ),
      );
    }
  }

  cancel(): boolean {
    const active = this.active;
    this.active = undefined;
    active?.restore();
    if (this.control.dragging) this.control.pointerUp(null);
    return !!active;
  }

  end() {
    const active = this.active;
    this.active = undefined;
    if (active) void this.view.editor.attempt(active.commit());
  }
}
