import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import { affine3D, type Affine3D, type Vec3 } from "@takten/math";
import { Collider3D, Joint3D, type Physics3DApi, type PhysicsDebug3D } from "@takten/physics3d";
import type { PixiRender } from "@takten/render-pixi";
import { ChildOf, Transform3D } from "@takten/transform";
import { Vector3, type Scene } from "three";
import { ink, PhysicsShapes } from "../viewport/physicsShapes";
import type { RunEdits } from "./edits";

type Preview = RunEdits["physicsPreview"];
const unit = { scaleX: 1, scaleY: 1, scaleZ: 1 };

function changes(preview: Preview, id: EntityId, name: string) {
  const fields = preview.filter(({ target, edit }) => target === id && edit.component === name);
  return fields.length
    ? Object.fromEntries(fields.map(({ edit }) => [edit.field, edit.value]))
    : undefined;
}

/** Compose the candidate without writing even temporary transforms to the running World. */
function previewFrame(world: World, id: EntityId, preview: Preview) {
  let changed = false;
  const frame = affine3D.identity();
  for (let parent = id; parent !== NULL_ENTITY; parent = world.getTarget(parent, ChildOf)) {
    if (!world.has(parent, Transform3D)) continue;
    const fields = changes(preview, parent, Transform3D.name);
    if (fields) changed = true;
    const local = affine3D.fromTRS(affine3D.identity(), {
      ...world.get(parent, Transform3D),
      ...fields,
    });
    affine3D.multiply(frame, local, frame);
  }
  return { frame, changed };
}

function point(matrix: Affine3D, local: Vec3) {
  return affine3D.transformPoint({ x: 0, y: 0, z: 0 }, matrix, local);
}

function drawPreview(shapes: PhysicsShapes, world: World, data: PhysicsDebug3D, preview: Preview) {
  for (const { entity, geometry } of data.colliders) {
    if (!world.isAlive(entity) || !world.has(entity, Collider3D)) continue;
    const fields = changes(preview, entity, Collider3D.name);
    const { changed, frame } = previewFrame(world, entity, preview);
    if (!changed && !fields) continue;
    const collider = { ...world.get(entity, Collider3D), ...fields };
    const local = affine3D.fromTRS(affine3D.identity(), { ...collider, ...unit });
    const pose = affine3D.decompose(affine3D.multiply(frame, frame, local));
    shapes.shape(entity, pose, collider, ink.preview, geometry);
  }
  for (const { entity, bodyA, bodyB } of data.joints) {
    if (
      !world.isAlive(entity) ||
      !world.has(entity, Joint3D) ||
      !world.isAlive(bodyA) ||
      !world.isAlive(bodyB)
    )
      continue;
    const fields = changes(preview, entity, Joint3D.name);
    const a = previewFrame(world, bodyA, preview),
      b = previewFrame(world, bodyB, preview);
    if (!a.changed && !b.changed && !fields) continue;
    const j = { ...world.get(entity, Joint3D), ...fields };
    shapes.joint(
      point(a.frame, { x: j.ax, y: j.ay, z: j.az }),
      point(b.frame, { x: j.bx, y: j.by, z: j.bz }),
      ink.preview,
    );
  }
}

export class PhysicsInspector {
  private display: { restored: number; data: PhysicsDebug3D } | undefined;
  private readonly committed = new PhysicsShapes();
  private readonly candidate = new PhysicsShapes();
  private detach: (() => void) | undefined;
  constructor(
    private readonly render: Pick<PixiRender, "addSpatialOverlay">,
    private readonly world: World,
    private readonly physics: Physics3DApi,
    private readonly edits: RunEdits,
  ) {}
  get enabled() {
    return !!this.detach;
  }
  set enabled(on: boolean) {
    if (on === this.enabled) return;
    if (on) this.detach = this.render.addSpatialOverlay(this.draw);
    else this.dispose();
  }
  private drawCommitted(data: PhysicsDebug3D) {
    const centers = new Map<EntityId, Vec3>();
    for (const { entity, collider, pose, sleeping, geometry } of data.colliders) {
      centers.set(entity, pose);
      this.committed.shape(
        entity,
        pose,
        collider,
        collider.sensor ? ink.sensor : sleeping ? ink.asleep : ink.solid,
        geometry,
      );
    }
    for (const { anchorA, anchorB } of data.joints)
      this.committed.joint(anchorA, anchorB, ink.joint);
    for (const { sensor, a, b, point, normal } of data.pairs) {
      if (sensor) {
        const left = centers.get(a),
          right = centers.get(b);
        if (left && right) this.committed.line(left, right, ink.sensor);
      } else if (point) {
        this.committed.mark(point, ink.contact);
        if (normal)
          this.committed.line(
            point,
            new Vector3().copy(point).addScaledVector(normal, 0.45),
            ink.contact,
          );
      }
    }
    this.committed.finish();
  }
  private readonly draw = (scene: Scene) => {
    if (this.world.restoreStatus !== "ready") return;
    const step = this.physics.stepIndex;
    if (step === undefined) {
      if (this.display) this.clear();
      return;
    }
    // One committed image can serve every screen camera, including repeated paused frames.
    const restored = this.world.restoreCount;
    if (
      !this.display ||
      this.display.restored !== restored ||
      this.display.data.stepIndex !== step
    ) {
      const data = this.physics.debug();
      this.drawCommitted(data);
      this.display = { restored, data };
    }
    const { data } = this.display;
    const preview = this.edits.physicsPreview;
    if (preview.length) drawPreview(this.candidate, this.world, data, preview);
    this.candidate.finish();
    scene.add(this.committed.group, this.candidate.group);
    return () => scene.remove(this.committed.group, this.candidate.group);
  };
  dispose() {
    this.detach?.();
    this.detach = undefined;
    this.clear();
  }
  private clear() {
    this.display = undefined;
    this.committed.dispose();
    this.candidate.dispose();
  }
}
