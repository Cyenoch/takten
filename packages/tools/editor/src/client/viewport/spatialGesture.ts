import type { EntityId } from "@takten/ecs";
import { affine3D } from "@takten/math";
import type { View3D } from "@takten/render";
import { Collider3D, Joint3D } from "@takten/physics3d";
import {
  addTransform3D,
  applyPreviewOffset3D,
  GlobalTransform3D,
  sampleTransform3D,
  Transform3D,
} from "@takten/transform";
import { Object3D, Quaternion } from "three";
import {
  TransformControlsPlane,
  type TransformControls,
} from "three/addons/controls/TransformControls.js";

import type { EditView } from "./editView";
import { bindPhysics, physicsHandle } from "./physicsGesture";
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
  const { world } = view.app;
  const settings = view.spatial!.settings.state;
  const handle =
    view.editor.registry.get(Collider3D.name) &&
    physicsHandle(world, entity, control.mode, settings.anchor, settings.editShape);
  if (handle === null) return;
  if (handle) {
    if (control.mode === "scale") control.setSpace("local");
    return bindPhysics(proxy, handle, control.mode, control.space);
  }
  if (!world.has(entity, Transform3D)) return;
  const local = world.get(entity, Transform3D);
  const { matrix, rotation } = parentSpace(view, id);
  // Inverting this same frame on drag removes the display translation before writeback.
  applyPreviewOffset3D(world, entity, matrix);
  const start = placeProxy(proxy, local, matrix, control.space, rotation);
  return { start, def: Transform3D, update: () => poseFromProxy(start, proxy, control.mode) };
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
  const { offsets3D } = editor.extensions.state;
  const { restoreCount } = world;
  const pose = editor.activePose;
  const bound = bind(view, id, entity, control, proxy);
  if (!bound) return;
  const { def, start } = bound;
  const before = new Map(
    Object.entries(
      def === Collider3D
        ? world.get(entity, Collider3D)
        : def === Joint3D
          ? world.get(entity, Joint3D)
          : start.local,
    ),
  );
  const apply = (fields: Record<string, number>) => {
    if (def === Collider3D) world.set(entity, Collider3D, fields);
    else if (def === Joint3D) world.set(entity, Joint3D, fields);
    else addTransform3D(world, entity, fields);
  };
  const valid = () =>
    editor.view.state.current === view &&
    editor.ui.state.file === file &&
    editor.ui.state.selection === selection &&
    editor.connection.state.documents === documents &&
    editor.connection.state.status.revision === status.revision &&
    editor.extensions.state.offsets3D === offsets3D &&
    world.restoreCount === restoreCount &&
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
  let preview: Record<string, number> | undefined;
  const original: Record<string, number> = {};
  // TransformControls projects pointer moves onto this plane. Keep the press plane fixed
  // while the displayed handle follows the slope, or the next move feeds back its height.
  const plane =
    offsets3D && def === Transform3D
      ? control.getHelper().children.find((child) => child instanceof TransformControlsPlane)
      : undefined;
  if (plane) plane.matrixWorldAutoUpdate = false;
  function restore() {
    if (plane) plane.matrixWorldAutoUpdate = true;
    if (
      preview &&
      world.restoreCount === restoreCount &&
      view.entity(id) === entity &&
      world.isAlive(entity)
    )
      apply(original);
  }
  return {
    valid,
    restore,
    sync() {
      if (!plane) return;
      const display = sampleTransform3D(world, entity, 1);
      proxy.position.set(display.m03, display.m13, display.m23);
    },
    update(camera: View3D, snap: boolean, radius: number) {
      if (snap) snapProxy(camera, start, proxy, control.mode, control.axis ?? "", radius);
      const next: Record<string, number> = {};
      for (const [field, value] of Object.entries(bound.update(control.axis ?? ""))) {
        if (typeof value !== "number") continue;
        next[field] = value;
        const previous = before.get(field);
        if (typeof previous !== "number") throw new Error(`Invalid ${def.name}.${field}`);
        original[field] = previous;
        if (Math.abs(previous - value) <= 1e-10) continue;
        const lock = editor.lockOf(id, def.name, field);
        if (lock) throw new Error(lock);
      }
      apply(next);
      preview = next;
    },
    async commit() {
      restore();
      if (!preview || file === null) return;
      const fields = Object.fromEntries(
        Object.entries(preview).filter(([k, v]) => Math.abs(original[k]! - v) > 1e-10),
      );
      if (!Object.keys(fields).length) return;
      const expected = await revision;
      if (!expected || !valid()) return;
      const commands = [
        { name: "component.set", input: { file, entity: id, component: def.name, fields } },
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

  cancelInvalid() {
    if (this.active && !this.active.valid()) this.cancel();
  }

  attach(id: string | undefined) {
    const { control, view } = this;
    const tool = view.editor.viewport.state.tool;
    const mode = tool === "move" ? "translate" : tool;
    if (this.active) return this.active.sync();
    this.id = id;
    const entity = id === undefined ? undefined : view.entity(id);
    if (
      !id ||
      entity === undefined ||
      !view.shapes.isEligible(id) ||
      (mode !== "translate" && mode !== "rotate" && mode !== "scale")
    ) {
      if (control.object) control.detach();
      return;
    }
    control.setMode(mode);
    if (!bind(view, id, entity, control, this.proxy)) {
      if (control.object) control.detach();
      return;
    }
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
          `${this.id} spatial edit: ${error instanceof Error ? error.message : String(error)}`,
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
