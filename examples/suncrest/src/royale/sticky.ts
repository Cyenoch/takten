import type { Cursor } from "@takten/ecs";
import { detHypot, rayCapsuleDistance3D, type Vec3 } from "@takten/math";
import type { CapsulePose, LagCompensation, ViewTime } from "@takten/net";
import { hitZones, type Aim } from "./control";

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

/**
 * Pure un-magnetized 3D ray-capsule intersection against lag-compensated hitboxes.
 * Moving off a target immediately drops lock on step 0 with zero sticky retention pull.
 */
export function trackPart(
  aim: AimState,
  step: number,
  ray: PointerRay,
  history: LagCompensation,
  view: ViewTime,
  rawSurface: () => Vec3 | undefined,
  depth: number,
  _ground: boolean,
  eligible: (pose: CapsulePose) => boolean,
  visible: (actor: number, point: Vec3) => boolean,
) {
  const { origin, direction } = ray;
  const travel = ray.edge > 0 ? detHypot(aim.pointerX - ray.x, aim.pointerY - ray.y) / ray.edge : 0;
  aim.pointerX = ray.x;
  aim.pointerY = ray.y;
  aim.travel = travel;
  let nearest = depth;
  let direct: Vec3 | undefined;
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
    }
  });
  if (direct) return direct;
  release(aim);
  return rawSurface();
}
