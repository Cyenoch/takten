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
import { onSceneLeave } from "@takten/scene/runtime";
import { Transform3D } from "@takten/transform";
import type { Models } from "./models";
import type { CanSee } from "./sight";
import { entrants, sight } from "./state";

// At 6 m/s a half stride takes 13.5 ticks. Include a full extra step per
// combatant so a synchronized footfall cannot evict still-readable prints.
const lifetime = 12 * 60;
const capacity = entrants * (Math.ceil(lifetime / 13.5) + 1);
const SLOT_MASK = 0x1f;
const RIGHT_BIT = 0x20;
const SLIDE_BIT = 0x40;
// Half-angle outward toe splay (~6.3 deg full yaw) keeps positive scale determinants
// so masked prints remain GPU-instanced without flipping face winding.
const TOE_SPLAY = 0.055;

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
  slide = false,
) {
  const index = trail.next;
  trail.time.set(index, tick);
  trail.slot.set(index, (slot & SLOT_MASK) | (side > 0 ? RIGHT_BIT : 0) | (slide ? SLIDE_BIT : 0));
  trail.x.set(index, at.x - dx * 0.28 + dz * side);
  trail.z.set(index, at.z - dz * 0.28 - dx * side);
  trail.angle.set(index, detAtan2(-dx, -dz) / 2);
  trail.next = (index + 1) % capacity;
  trail.count = Math.min(capacity, trail.count + 1);
}

const enemy = [0x233c5d, 0x355073, 0x486384, 0x577291, 0x738daa, 0x88a6c3];
const local = [0x536f92, 0x6882a2, 0x7995b1, 0x8daaca, 0x9bb7d5, 0xa7c3de];
const MAX_VISIBLE_TRACKS = 128;

export function snowTracks(app: App, { world, node, assets }: Models) {
  const trail = app.world.resource(Tracks);
  const boot = assets.texture("boot.png");
  const slots: EntityId[] = [];
  const slotIndex = new Int32Array(MAX_VISIBLE_TRACKS).fill(-1);
  const slotTime = new Uint32Array(MAX_VISIBLE_TRACKS);
  const slotDepth = new Int8Array(MAX_VISIBLE_TRACKS).fill(-1);
  const cellCache = new Map<number, boolean>();
  let last = -10;
  let shown = 0;

  const detachSeek = app.onTimelineSeek((delta) => {
    if (delta === 1 && app.executionPhase === "stepping_once") return;
    last = -10;
    slotIndex.fill(-1);
    slotDepth.fill(-1);
  });
  if (app.plugins.includes("scenes")) {
    const detachLeave = onSceneLeave(app, () => {
      detachSeek();
      detachLeave();
    });
  }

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
    cellCache.clear();
    let used = 0;
    for (let i = 0; i < trail.count && used < MAX_VISIBLE_TRACKS; i++) {
      const index = (trail.next - 1 - i + capacity) % capacity;
      const stamp = trail.time.get(index);
      const age = tick - stamp;
      if (age >= lifetime) break;
      const px = trail.x.get(index);
      if (Math.abs(x - px) > sight) continue;
      const pz = trail.z.get(index);
      if (Math.abs(z - pz) > sight) continue;
      // Quantize visibility raycasts to 0.75 m cells so adjacent prints share one Rapier query.
      const gx = Math.round(px * 1.3333333);
      const gz = Math.round(pz * 1.3333333);
      const cellKey = (gx + 1024) * 2048 + (gz + 1024);
      let visible = cellCache.get(cellKey);
      if (visible === undefined) {
        visible = canSee(px, pz, 0.025);
        cellCache.set(cellKey, visible);
      }
      if (!visible) continue;

      const id = slots[used] ?? create();
      if (used >= shown) world.setField(id, Primitive3D, "visible", true);
      const meta = trail.slot.get(index);
      const isEnemy = (meta & SLOT_MASK) !== 0;
      const isRight = (meta & RIGHT_BIT) !== 0;
      const isSlide = (meta & SLIDE_BIT) !== 0;
      const depth = Math.min(enemy.length - 1, Math.floor((age / lifetime) ** 2 * enemy.length));
      const samePrint = slotIndex[used] === index && slotTime[used] === stamp;
      if (!samePrint) {
        const half = trail.angle.get(index) + (isSlide ? 0 : isRight ? -TOE_SPLAY : TOE_SPLAY);
        const c = detCos(half) * Math.SQRT1_2;
        const s = detSin(half) * Math.SQRT1_2;
        world.set(id, Transform3D, {
          x: px,
          z: pz,
          qx: -c,
          qy: s,
          qz: s,
          qw: c,
          scaleX: isSlide ? 0.48 : 0.36,
          scaleY: isSlide ? 1.04 : 0.52,
        });
        slotIndex[used] = index;
        slotTime[used] = stamp;
        slotDepth[used] = -1;
      }
      if (slotDepth[used] !== depth) {
        const color = isEnemy ? enemy : local;
        world.set(id, Surface3D, {
          color: color[depth]!,
          alphaCutoff: isSlide ? 0.1 + depth * 0.15 : 0.16 + depth * 0.16,
        });
        slotDepth[used] = depth;
      }
      used++;
    }
    for (let i = used; i < shown; i++) {
      world.setField(slots[i]!, Primitive3D, "visible", false);
      slotIndex[i] = -1;
      slotDepth[i] = -1;
    }
    shown = used;
  };
}
