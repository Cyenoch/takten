import {
  Animations,
  modelPoseOf,
  presentationAnimation,
  type ModelContactResult,
  type SpatialShot,
} from "@takten/animation";
import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { Model3D, modelPoseTargets3D, sampleDrawable3D } from "@takten/graphics3d";
import { affine3D, type Affine3D, type Vec2, type Vec3 } from "@takten/math";
import { project3D, Render, showsLayer, type View3D } from "@takten/render";

export interface SequenceContact extends ModelContactResult {
  readonly world: "game" | "presentation";
  readonly entity: EntityId;
  readonly source: string;
  readonly screen?: Vec2;
}

export interface SequencePicture {
  readonly step: number;
  readonly shot: SpatialShot;
  readonly contacts: readonly SequenceContact[];
}

/** A plane transforms differently from the vector to a locked anchor under scale or shear. */
export function worldContact(
  transform: Readonly<Affine3D>,
  contact: ModelContactResult,
): ModelContactResult {
  const toWorld = (local: Vec3) => affine3D.transformPoint({ x: 0, y: 0, z: 0 }, transform, local);
  const position = toWorld(contact.position);
  const target = toWorld(contact.target);
  const dx = target.x - position.x;
  const dy = target.y - position.y;
  const dz = target.z - position.z;
  const inverse = contact.normal && affine3D.tryInvert(affine3D.identity(), transform);
  const normal =
    inverse && contact.normal
      ? affine3D.transformNormal({ x: 0, y: 0, z: 0 }, inverse, contact.normal)
      : undefined;
  const penetration = normal ? Math.max(0, normal.x * dx + normal.y * dy + normal.z * dz) : 0;
  if (contact.kind === "clearance" && normal) {
    target.x = position.x + normal.x * penetration;
    target.y = position.y + normal.y * penetration;
    target.z = position.z + normal.z * penetration;
  }
  const residual = contact.kind === "clearance" ? penetration : Math.hypot(dx, dy, dz);
  return { ...contact, position, target, normal, penetration, residual };
}

/** Pose storage belongs to the renderer. Keep only the points and scalar measurements for this picture. */
function inspectContacts(app: App) {
  const render = app.get(Render);
  const targets: (App | ReturnType<typeof presentationAnimation>)[] = [];
  if (app.components.has(Model3D.name)) targets.push(app);
  if (app.hasPresentation && app.presentationComponents.has(Model3D.name)) {
    targets.push(presentationAnimation(app));
  }
  return (view: View3D) => {
    const contacts: SequenceContact[] = [];
    for (const actor of targets) {
      const { world } = actor;
      // Only animation drivers can provide solved contacts. Static scenery shares Model3D.
      for (const entity of modelPoseTargets3D(world) ?? []) {
        if (!world.has(entity, Model3D)) continue;
        const model = world.get(entity, Model3D);
        if (!model.visible || !showsLayer(view, model.layer)) continue;
        const pose = modelPoseOf(actor, entity, 1);
        if (!pose?.contacts.length) continue;
        const transform = sampleDrawable3D(world, entity, 1);
        if (!transform) continue;
        for (const contact of pose.contacts) {
          const measured = worldContact(transform, contact);
          const pixel = project3D(view, measured.position);
          contacts.push({
            ...measured,
            world: world === app.world ? "game" : "presentation",
            source: pose.source,
            entity,
            ...(pixel.kind === "visible" && {
              screen: { x: pixel.x / render.size.width, y: pixel.y / render.size.height },
            }),
          });
        }
      }
    }
    return contacts;
  };
}

export function observePicture(
  app: App,
  path: string,
  publish: (picture: SequencePicture) => void,
) {
  const inspect = inspectContacts(app);
  const animations = app.get(Animations);
  const render = app.get(Render);
  return () => {
    const view = render.views.find((candidate) => candidate.kind === "3d");
    if (!view) return;
    const shot = animations.spatialSequenceOf(animations.timeline(path)).shotAt(app.stepIndex);
    const candidate = { step: app.stepIndex, shot, contacts: inspect(view) };
    render.onPresented(view, () => publish(candidate));
  };
}
