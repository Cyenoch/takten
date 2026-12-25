import type { EntityId } from "@takten/ecs";
import type { PointerReader } from "@takten/input";
import {
  detCos,
  detHypot,
  detSin,
  rectContains,
  type Rect,
  type Vec2,
  type Vec3,
} from "@takten/math";
import { firstCapsuleHit, type ViewEvidence, type CapsulePose } from "@takten/net";
import { Collider3D } from "@takten/physics3d";
import { project3D, type View3D } from "@takten/render";
import { Transform3D } from "@takten/transform";
import { Aim, hitZones, Motion } from "./control";
import { shotView, type Targets } from "./hitboxes";
import { Life, Member } from "./match";
import { release, trackPart, type PointerRay } from "./sticky";

interface Sight {
  range: number;
  reach: number;
  cone: number;
  spread: number;
  recoilX: number;
  recoilY: number;
  /** Recipient's floor, interest and visibility permission. */
  visible: (actor: number) => boolean;
  /** Only the camera ray can omit cutaway solids. */
  cutaway?: readonly EntityId[];
}

type Sample = PointerRay | { direction: Vec3 } | undefined;

export function firingHeight(centerY: number, halfHeight: number, radius: number) {
  const eye = centerY + halfHeight + radius - 0.15;
  return { eye, muzzle: eye - 0.3 };
}

export function along(origin: Vec3, direction: Vec3, metres: number) {
  return {
    x: origin.x + metres * direction.x,
    y: origin.y + metres * direction.y,
    z: origin.z + metres * direction.z,
  };
}

function unit(x: number, y: number, z: number) {
  const length = Math.sqrt(x * x + y * y + z * z);
  if (!(length > 0 && Number.isFinite(length))) return;
  return { x: x / length, y: y / length, z: z / length };
}

/** Read only the recorded, UI-routed v5 sample. Directional seats supply a world direction instead. */
export function recordedAim(
  pointer: PointerReader,
  viewport: Rect,
  ownership: "play" | "captured" | "closing" = "play",
): Sample {
  const { x, y } = pointer;
  if (ownership !== "play" || !rectContains(viewport, x, y)) return;
  const sample = pointer.worldPointer3D();
  if (sample.kind !== "ray") return;
  const { origin, direction, near, far } = sample.ray;
  const axis = unit(direction.x, direction.y, direction.z);
  if (!axis) return;
  return {
    origin: along(origin, axis, near),
    direction: axis,
    metres: far - near,
    x,
    y,
    edge: Math.min(viewport.width, viewport.height),
  };
}

/** Resolve a down-positive stick through the displayed orthographic or OTS perspective view. */
export function stickAim({ pose }: View3D, stick: Vec2) {
  if (!pose.m12) {
    const direction = unit(
      stick.x * pose.m00 - stick.y * -pose.m02,
      0,
      stick.x * pose.m20 - stick.y * -pose.m22,
    );
    return direction ? { direction } : undefined;
  }
  const depth = (stick.y * pose.m11 - stick.x * pose.m10) / pose.m12;
  const direction = unit(
    stick.x * pose.m00 - stick.y * pose.m01 + depth * pose.m02,
    0,
    stick.x * pose.m20 - stick.y * pose.m21 + depth * pose.m22,
  );
  return direction ? { direction } : undefined;
}

/** Pitch and lateral displacement are in degrees in the weapon catalog. */
export function deflect(direction: Vec3, horizontal: number, vertical: number) {
  if (!horizontal && !vertical) return direction;
  // Resolve the angular offset in the muzzle's tangent plane. At either pole use +X as right.
  const { x, y, z } = direction;
  const planar = detHypot(x, z);
  const rightX = planar ? -z / planar : 1;
  const rightZ = planar ? x / planar : 0;
  const degrees = detHypot(horizontal, vertical);
  const angle = (degrees * Math.PI) / 180;
  const forward = detCos(angle);
  const scale = detSin(angle) / degrees;
  const right = horizontal * scale;
  const up = vertical * scale;
  return {
    x: forward * x + right * rightX - up * rightZ * y,
    y: forward * y + up * planar,
    z: forward * z + right * rightZ + up * rightX * y,
  };
}

export type AimSolution = NonNullable<ReturnType<typeof resolveAim>>;

interface MuzzleRay {
  actor: number;
  muzzle: Vec3;
  range: number;
  view: ReturnType<typeof shotView>;
  filter: { layers: number; exclude: EntityId };
  eligible: (pose: CapsulePose) => boolean;
}

/** Both preview and damage use one physical blocker query. Consume the borrowed hit immediately. */
export function castMuzzle(targets: Targets, ray: MuzzleRay, direction: Vec3) {
  const { physics, history, cover } = targets;
  const { actor, muzzle, range, filter, view, eligible } = ray;
  const blocked = physics.rayFirst(muzzle, direction, range, cover, filter);
  const coverDistance = blocked ? cover.distance : undefined;
  const hit = firstCapsuleHit(history, view, {
    origin: muzzle,
    direction,
    metres: range,
    shooter: actor,
    coverDistance,
    eligible,
  });
  return { hit, distance: hit?.distance ?? coverDistance ?? range, coverDistance };
}

/** The central preview considers only disclosed targets. Pellets also collide with unseen bodies. */
export function resolveAim(
  targets: Targets,
  shooter: EntityId,
  sight: Sight,
  sample: Sample,
  evidence: ViewEvidence,
  decision?: ReturnType<typeof shotView>,
) {
  const { world, physics, history, cover } = targets;
  return world.mutate(shooter, Aim, (aim) => {
    aim.endX = aim.endY = aim.endZ = 0;
    if (
      !sample ||
      world.getField(shooter, Life, "phase") !== "alive" ||
      !world.getField(shooter, Life, "health")
    ) {
      aim.pointerX = aim.pointerY = 0;
      release(aim);
      return;
    }
    const actor = world.getField(shooter, Member, "actor");
    const squad = world.getField(shooter, Member, "squad");
    const yaw = world.getField(shooter, Motion, "yaw");
    const half =
      physics.character(shooter)?.halfHeight ?? world.getField(shooter, Collider3D, "halfHeight");
    const { x, y, z } = world.get(shooter, Transform3D);
    const height = firingHeight(y, half, world.getField(shooter, Collider3D, "radius"));
    const eye = { x, y: height.eye, z };
    const muzzle = { x, y: height.muzzle, z };
    const filter = { layers: 1, exclude: shooter };
    const view = decision ?? shotView(targets, evidence);
    const enemy = (id: number) =>
      id !== actor && world.getField(targets.entity(id), Member, "squad") !== squad;
    const eligible = (pose: CapsulePose) => targets.eligible(pose) && enemy(pose.id);
    function visible(id: number, point: Vec3) {
      if (!sight.visible(id)) return false;
      const x = point.x - eye.x,
        y = point.y - eye.y,
        z = point.z - eye.z;
      const planar = detHypot(x, z);
      const distance = detHypot(planar, y);
      if (distance > sight.reach || detHypot(planar, point.y - muzzle.y) > sight.range)
        return false;
      if (
        planar > 3.25 &&
        -detSin(yaw) * x - detCos(yaw) * z < planar * detCos((sight.cone * Math.PI) / 360)
      )
        return false;
      return !distance || !physics.occluded(eye, { x, y, z }, distance, filter);
    }
    let point: Vec3;
    let raw: Vec2 | undefined;
    if ("origin" in sample) {
      raw = { x: sample.x, y: sample.y };
      const { origin, direction, metres } = sample;
      const camera = sight.cutaway ? { layers: 1, exclude: [shooter, ...sight.cutaway] } : filter;
      const blocked = physics.rayFirst(origin, direction, metres, cover, camera);
      const depth = blocked ? cover.distance : metres;
      // Only a miss needs the fallback. The camera can see ground hidden from the eye.
      const rawSurface = () => {
        if (!blocked) return;
        const surface = along(origin, direction, depth);
        const x = surface.x - eye.x,
          y = surface.y - eye.y,
          z = surface.z - eye.z;
        const distance = Math.sqrt(x * x + y * y + z * z);
        if (distance && physics.rayFirst(eye, { x, y, z }, distance, cover, filter)) {
          return cover.initialOverlap ? eye : { ...cover.point };
        }
        return surface;
      };
      const selection = trackPart(
        aim,
        targets.latest,
        sample,
        history,
        view,
        rawSurface,
        depth,
        blocked && cover.normal.y > 0.5,
        eligible,
        visible,
      );
      point =
        selection ??
        along(
          origin,
          direction,
          Math.min(metres, sight.range + detHypot(origin.x - muzzle.x, origin.z - muzzle.z)),
        );
    } else {
      release(aim);
      const { x, y, z } = sample.direction;
      const direction = unit(x, y, z);
      if (!direction) return;
      point = along(muzzle, direction, sight.range);
    }
    const axis = unit(point.x - muzzle.x, point.y - muzzle.y, point.z - muzzle.z);
    if (!axis) return;
    const direction = deflect(axis, sight.recoilX, sight.recoilY);
    const ray = { actor, muzzle, filter, view, range: sight.range, eligible };
    const preview = castMuzzle(
      targets,
      {
        ...ray,
        eligible: (pose) => eligible(pose) && sight.visible(pose.id),
      },
      direction,
    );
    // A part can protrude beyond a wall while its centre is still behind cover.
    let end = along(muzzle, direction, preview.distance);
    if (preview.hit && !visible(preview.hit.id, end)) {
      end = along(muzzle, direction, preview.coverDistance ?? sight.range);
    } else if (!("origin" in sample) && preview.hit) {
      aim.target = preview.hit.id;
      aim.life = preview.hit.life;
      aim.zone = hitZones[preview.hit.shapeKey!]!;
      aim.contactStep = targets.latest;
    }
    aim.endX = end.x;
    aim.endY = end.y;
    aim.endZ = end.z;
    return {
      ...ray,
      restoreCount: world.restoreCount,
      generation: world.getField(shooter, Member, "generation"),
      life: world.getField(shooter, Life, "life"),
      step: targets.latest,
      direction,
      raw,
      point,
      end,
      spread: sight.spread,
      visible,
    };
  });
}

export function reticles(view: View3D, solution: AimSolution) {
  const projected = project3D(view, solution.end);
  return {
    raw: solution.raw,
    actual:
      projected.kind === "visible" ? { x: projected.x, y: projected.y, opacity: 0.45 } : undefined,
    spread: solution.spread,
  };
}
