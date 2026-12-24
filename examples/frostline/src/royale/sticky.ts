import type { Cursor } from "@takten/ecs";
import { detHypot, rayCapsuleDistance3D, v2, type Vec3 } from "@takten/math";
import type { CapsulePose, LagCompensation, ViewTime } from "@takten/net";
import { hitZones, retention, type Aim } from "./control";

export type AimState = Cursor<typeof Aim.schema>;
export interface PointerRay {
  origin: Vec3;
  direction: Vec3;
  metres: number;
  x: number;
  y: number;
  edge: number;
}

export function release(aim: AimState) {
  aim.target = aim.life = aim.segment = aim.contactStep = 0;
  aim.offsetX = aim.offsetY = aim.offsetZ = aim.contactX = aim.contactY = aim.travel = 0;
  aim.zone = "head";
}

/** Borrowed historical poses are only valid inside sample. Save offsets in upright part axes. */
export function trackPart(
  aim: AimState,
  step: number,
  ray: PointerRay,
  history: LagCompensation,
  view: ViewTime,
  rawSurface: () => Vec3 | undefined,
  depth: number,
  ground: boolean,
  eligible: (pose: CapsulePose) => boolean,
  visible: (actor: number, point: Vec3) => boolean,
) {
  const { origin, direction } = ray;
  const travel = detHypot(aim.pointerX - ray.x, aim.pointerY - ray.y) / ray.edge;
  aim.pointerX = ray.x;
  aim.pointerY = ray.y;
  aim.travel += travel;
  const elapsed = step - aim.contactStep;
  const keep =
    ground &&
    aim.life !== 0 &&
    elapsed >= 0 &&
    elapsed < retention.steps &&
    aim.travel < Math.fround(retention.travel);
  let nearest = depth;
  let direct: Vec3 | undefined;
  let retained: Vec3 | undefined;
  history.sample(view.tick, view.fraction, (pose) => {
    const { center, id, shapeKey } = pose;
    const distance = rayCapsuleDistance3D(
      origin,
      direction,
      nearest,
      center,
      pose.radius,
      pose.halfHeight,
    );
    if (distance !== undefined && distance < nearest && eligible(pose)) {
      const point = {
        x: origin.x + direction.x * distance,
        y: origin.y + direction.y * distance,
        z: origin.z + direction.z * distance,
      };
      if (!visible(id, point)) return;
      nearest = distance;
      direct = point;
      aim.target = id;
      aim.life = pose.life;
      aim.segment = pose.jump;
      aim.zone = hitZones[shapeKey!]!;
      aim.offsetX = point.x - center.x;
      aim.offsetY = point.y - center.y;
      aim.offsetZ = point.z - center.z;
      aim.contactStep = step;
      aim.contactX = ray.x;
      aim.contactY = ray.y;
      aim.travel = 0;
      return;
    }
    if (
      direct ||
      !keep ||
      id !== aim.target ||
      pose.life !== aim.life ||
      pose.jump !== aim.segment ||
      hitZones[shapeKey!] !== aim.zone ||
      !eligible(pose)
    )
      return;
    const point = {
      x: center.x + aim.offsetX,
      y: center.y + aim.offsetY,
      z: center.z + aim.offsetZ,
    };
    const x = point.x - origin.x,
      y = point.y - origin.y,
      z = point.z - origin.z;
    const along = x * direction.x + y * direction.y + z * direction.z;
    if (along < 0 || along >= depth) return;
    const dx = x - along * direction.x,
      dy = y - along * direction.y,
      dz = z - along * direction.z;
    if (
      dx * dx + dy * dy + dz * dz > retention.distance * retention.distance ||
      !visible(id, point)
    )
      return;
    retained = point;
  });
  if (direct) return direct;
  const surface = rawSurface();
  if (!retained || !surface) {
    release(aim);
    return surface;
  }
  const decay = 1 - elapsed / retention.steps;
  const weight = decay * decay;
  return {
    x: v2.lerpScalar(surface.x, retained.x, weight),
    y: v2.lerpScalar(surface.y, retained.y, weight),
    z: v2.lerpScalar(surface.z, retained.z, weight),
  };
}
