import type { App } from "@takten/core";
import {
  defineBinaryResource,
  f32,
  fixedArray,
  u8,
  u16,
  u32,
  type Cursor,
  type EntityId,
} from "@takten/ecs";
import { Primitive3D, Surface3D } from "@takten/graphics3d";
import { detAtan2, detCos, detSin, type Vec3 } from "@takten/math";
import { Transform3D } from "@takten/transform";
import type { Models } from "./models";
import type { CanSee } from "./sight";
import { entrants, sight } from "./state";

// At 6 m/s a half stride takes 13.5 ticks. Include a full extra step per
// combatant so a synchronized footfall cannot evict still-readable prints.
const lifetime = 12 * 60;
const capacity = entrants * (Math.ceil(lifetime / 13.5) + 1);
export const Tracks = defineBinaryResource("Tracks", {
  next: u16(),
  count: u16(),
  time: fixedArray(u32(), capacity),
  x: fixedArray(f32(), capacity),
  z: fixedArray(f32(), capacity),
  angle: fixedArray(f32(), capacity),
  slot: fixedArray(u8(), capacity),
});

export function footfall(
  trail: Cursor<typeof Tracks.schema>,
  tick: number,
  slot: number,
  at: Vec3,
  dx: number,
  dz: number,
  side: number,
) {
  const index = trail.next;
  trail.time.set(index, tick);
  trail.slot.set(index, slot);
  trail.x.set(index, at.x - dx * 0.28 + dz * side);
  trail.z.set(index, at.z - dz * 0.28 - dx * side);
  trail.angle.set(index, detAtan2(-dx, -dz) / 2);
  trail.next = (index + 1) % capacity;
  trail.count = Math.min(capacity, trail.count + 1);
}

const enemy = [0x233c5d, 0x355073, 0x486384, 0x577291, 0x738daa, 0x88a6c3];
const local = [0x536f92, 0x6882a2, 0x7995b1, 0x8daaca, 0x9bb7d5, 0xa7c3de];

export function snowTracks(app: App, { world, node, assets }: Models) {
  const trail = app.world.resource(Tracks);
  const boot = assets.texture("boot.png");
  const slots: EntityId[] = [];
  let last = -10;
  let shown = 0;
  function create() {
    const id = node({ y: 0.014, scaleX: 0.36, scaleY: 0.52 });
    world.add(id, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(id, Surface3D, { texture: boot, alphaMode: "mask", roughness: 1 });
    slots.push(id);
    return id;
  }

  // Query the ground in view at 12 Hz. Prints share one masked texture
  // and a few snow depths, so the renderer can instance each group.
  return (tick: number, x: number, z: number, canSee: CanSee) => {
    if (tick >= last && tick - last < 5) return;
    last = tick;
    let used = 0;
    for (let i = 0; i < trail.count && used < 128; i++) {
      const index = (trail.next - 1 - i + capacity) % capacity;
      const age = tick - trail.time.get(index);
      if (age >= lifetime) break;
      const px = trail.x.get(index);
      if (Math.abs(x - px) > sight) continue;
      const pz = trail.z.get(index);
      if (Math.abs(z - pz) > sight || !canSee(px, pz, 0.025)) continue;
      const id = slots[used] ?? create();
      if (used >= shown) world.setField(id, Primitive3D, "visible", true);
      const half = trail.angle.get(index);
      const c = detCos(half) * Math.SQRT1_2;
      const s = detSin(half) * Math.SQRT1_2;
      world.set(id, Transform3D, { x: px, z: pz, qx: -c, qy: s, qz: s, qw: c });
      const depth = Math.floor((age / lifetime) ** 2 * enemy.length);
      const color = trail.slot.get(index) ? enemy : local;
      world.set(id, Surface3D, { color: color[depth]!, alphaCutoff: 0.16 + depth * 0.16 });
      used++;
    }
    for (let i = used; i < shown; i++) world.setField(slots[i]!, Primitive3D, "visible", false);
    shown = used;
  };
}
