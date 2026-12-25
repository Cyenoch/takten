import type { EntityId } from "@takten/ecs";
import { Primitive3D, Surface3D } from "@takten/graphics3d";
import { detAtan2, detCos, detSin, type Affine3D } from "@takten/math";
import { Transform3D } from "@takten/transform";
import { springStep } from "@takten/tween";
import { saturate, type Models } from "./models";

const cloth = { frequency: 4.1, damping: 0.64 };
export function scarf({ world, node }: Models, torso: EntityId) {
  const folds = Array.from({ length: 6 }, (_, i) => {
    const part = node({ scaleX: i === 5 ? 0.086 : 0.143, scaleY: 0.048, scaleZ: 0.204 }, torso);
    world.add(part, Primitive3D, { castShadow: true });
    world.add(part, Surface3D, {
      color: i % 2 === 1 ? 0x343f4e : 0xc84b1c,
      roughness: 0.72,
      metalness: 0.05,
      emissive: i % 2 === 1 ? 0x10141b : 0x381205,
      emissiveIntensity: 0.12,
    });
    return { part, sway: { value: 0, velocity: 0 }, lift: { value: 0, velocity: 0 } };
  });
  let previous = 0;
  let initialized = false;
  function animate(
    knot: Readonly<Affine3D>,
    time: number,
    dt: number,
    angle: number,
    forward: number,
    sideways: number,
  ) {
    if (!dt) return;
    const step = Math.min(dt, 0.05);
    const turn = initialized ? detAtan2(detSin(angle - previous), detCos(angle - previous)) : 0;
    initialized = true;
    previous = angle;
    // Scale turn delta to a 60 Hz-normalized angular velocity so scarf whip is frame-rate independent.
    const swivel = Math.max(-1.6, Math.min(1.6, (turn / Math.max(step, 1 / 240)) * (1 / 60)));
    const speed = saturate((Math.abs(forward) + Math.abs(sideways)) / 5);
    let x = knot.m03,
      y = knot.m13,
      z = knot.m23;
    let heading = 0.33 - 0.19 * sideways - 0.62 * swivel + 0.72 * saturate(-forward / 5);
    let height = -0.72 + speed * 0.94;
    for (const [i, { part, sway, lift }] of folds.entries()) {
      const phase = time * (6 + speed * 3) - i * 1.23;
      springStep(sway, heading + 0.12 * detCos(phase), cloth, step);
      springStep(lift, height + (0.1 + speed * 0.17) * detSin(phase), cloth, step);
      heading = Math.max(-1.4, Math.min(1.4, sway.value));
      height = Math.max(-1.27, Math.min(0.76, lift.value));
      const dx = detSin(heading) * detCos(height) * 0.176;
      const dy = detSin(height) * 0.176;
      const dz = detCos(heading) * detCos(height) * 0.176;
      world.set(part, Transform3D, {
        x: x + dx * 0.5,
        y: y + dy * 0.5,
        z: z + dz * 0.5,
        qx: -detCos(heading * 0.5) * detSin(height * 0.5),
        qy: detSin(heading * 0.5) * detCos(height * 0.5),
        qz: detSin(heading * 0.5) * detSin(height * 0.5),
        qw: detCos(heading * 0.5) * detCos(height * 0.5),
      });
      x += dx;
      y += dy;
      z += dz;
      heading -= swivel * (0.5 + i * 0.1);
      height += 0.09 * speed;
    }
  }
  function show(visible: boolean) {
    if (!visible) initialized = false;
    for (const { part } of folds) world.setField(part, Primitive3D, "visible", visible);
  }
  return { animate, show };
}
