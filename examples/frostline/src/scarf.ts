import type { EntityId } from "@takten/ecs";
import { Primitive3D, Surface3D } from "@takten/graphics3d";
import { detAtan2, detCos, detSin, type Affine3D } from "@takten/math";
import { Transform3D } from "@takten/transform";
import { springStep } from "@takten/tween";
import { rangerLayer } from "./layers";
import { saturate, type Models } from "./models";

const cloth = { frequency: 4.1, damping: 0.64 };
export function scarf({ world, node }: Models, torso: EntityId) {
  const folds = Array.from({ length: 6 }, (_, i) => {
    const part = node({ scaleX: i === 5 ? 0.086 : 0.143, scaleY: 0.048, scaleZ: 0.204 }, torso);
    world.add(part, Primitive3D, { castShadow: true, layer: rangerLayer });
    world.add(part, Surface3D, { color: i === 3 ? 0xb4e912 : 0xdcff1b, emissive: 0x435400 });
    return { part, sway: { value: 0, velocity: 0 }, lift: { value: 0, velocity: 0 } };
  });
  let previous = 0;
  function animate(
    knot: Readonly<Affine3D>,
    time: number,
    dt: number,
    angle: number,
    forward: number,
    sideways: number,
  ) {
    if (!dt) return;
    const swivel = detAtan2(detSin(angle - previous), detCos(angle - previous));
    previous = angle;
    const speed = saturate((Math.abs(forward) + Math.abs(sideways)) / 5);
    let x = knot.m03,
      y = knot.m13,
      z = knot.m23;
    let heading = 0.33 - 0.19 * sideways - 0.62 * swivel + 0.72 * saturate(-forward / 5);
    let height = -0.72 + speed * 0.94;
    for (const [i, { part, sway, lift }] of folds.entries()) {
      const phase = time * (6 + speed * 3) - i * 1.23;
      springStep(sway, heading + 0.12 * detCos(phase), cloth, dt);
      springStep(lift, height + (0.1 + speed * 0.17) * detSin(phase), cloth, dt);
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
    for (const { part } of folds) world.setField(part, Primitive3D, "visible", visible);
  }
  return { animate, show };
}
