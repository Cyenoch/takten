import {
  Read,
  Write,
  defineBinaryResource,
  defineComponent,
  entitySlot,
  f64,
  u32,
  type EntityId,
  type SlotIndex,
} from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { detCos, detSin, xxHash32Words } from "@takten/math";
import {
  BodyType,
  CircleIndex2D,
  Collider2D,
  Physics2D,
  RigidBody2D,
  StaticGround2D,
  Velocity2D,
  box,
  chain,
  circle,
  footEllipse,
  physics2dPlugin,
} from "@takten/physics2d";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";

import { backendOn } from "../backend";
import type { Box2DPhysics2D } from "../device";

const MoverRadius = defineComponent("TopDownMoverRadius", { radius: f64(8) });
const QueryDigest = defineBinaryResource("TopDownQueryDigest", {
  digest: u32(0),
  hits: u32(0),
});

export interface TopDownSceneOptions {
  readonly instance: WebAssembly.Instance;
  readonly movers: number;
  readonly queries: number;
  readonly mode: "footprint" | "rigidbody";
}

export function createTopDownScene({ instance, movers, queries, mode }: TopDownSceneOptions) {
  const maxEntities = Math.max(1024, movers + 64);
  const circleIndex = new CircleIndex2D(movers + 16);
  const heroFoot = footEllipse(12, 0.45);
  const queryHits: EntityId[] = [];
  const digestWords = new Uint32Array(2);
  const queryCos = Float64Array.from({ length: queries }, (_, q) =>
    detCos(q * (q < queries >>> 1 ? 0.61803398875 : 0.38196601125) * 6.2831853),
  );
  const querySin = Float64Array.from({ length: queries }, (_, q) =>
    detSin(q * (q < queries >>> 1 ? 0.61803398875 : 0.38196601125) * 6.2831853),
  );
  let moveMs = 0;
  let queryMs = 0;

  let hero: EntityId = 0 as EntityId;
  let level: EntityId = 0 as EntityId;

  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true, seed: 0x20261206, maxEntities })
      .use(transformPlugin)
      .use(
        physics2dPlugin({
          backend: backendOn(instance, mode === "rigidbody" ? 8 * 1024 * 1024 : 512 * 1024),
          settings: { gravityY: 0, sleepTime: 0 },
        }),
      )
      .use({
        name: "top-down-bench",
        build(b) {
          b.component(MoverRadius)
            .resource(QueryDigest)
            .phase("move", { before: "physics" })
            .phase("combat", "physics");

          b.system("move", "topdown.move", (current) => {
            const { world } = current;
            const physics = current.get(Physics2D);
            const t = world.columns(Transform2D);
            const mr = world.readColumns(MoverRadius);
            const v = world.columns(Velocity2D);
            const moverQuery = world.query(Write(Transform2D), Read(MoverRadius));
            const dt = current.stepDt;

            return () => {
              const t0 = performance.now();
              const step = current.stepIndex;
              const hs = entitySlot(hero);
              const hAngle = step * 0.05;
              const hSlide = physics.slide(
                heroFoot,
                t.x[hs]!,
                t.y[hs]!,
                detCos(hAngle) * 220 * dt,
                detSin(hAngle) * 190 * dt,
              );
              world.markMutated();
              t.x[hs] = hSlide.x;
              t.y[hs] = hSlide.y;
              const hx = hSlide.x;
              const hy = hSlide.y;

              const slots = moverQuery.slots();
              if (mode === "footprint") {
                circleIndex.clear();
                for (let i = 0; i < slots.length; i++) {
                  const s = slots[i]! as SlotIndex;
                  circleIndex.set(world.entityAtSlot(s), t.x[s]!, t.y[s]!, mr.radius[s]!);
                }
                circleIndex.forEachPair((a, b) => {
                  const sa = entitySlot(a);
                  const sb = entitySlot(b);
                  const dx = t.x[sb]! - t.x[sa]!;
                  const dy = t.y[sb]! - t.y[sa]!;
                  const minDist = mr.radius[sa]! + mr.radius[sb]!;
                  const d2 = dx * dx + dy * dy;
                  if (d2 >= minDist * minDist) return;
                  if (d2 > 1e-9) {
                    const d = Math.sqrt(d2);
                    const push = (0.5 * (minDist - d)) / d;
                    t.x[sa]! -= dx * push;
                    t.y[sa]! -= dy * push;
                    t.x[sb]! += dx * push;
                    t.y[sb]! += dy * push;
                  } else {
                    t.x[sa]! -= 0.5 * minDist;
                    t.x[sb]! += 0.5 * minDist;
                  }
                });
                physics.batch(() => {
                  for (let i = 0; i < slots.length; i++) {
                    const s = slots[i]!;
                    const dx = hx - t.x[s]!;
                    const dy = hy - t.y[s]!;
                    const len = Math.sqrt(dx * dx + dy * dy) || 1;
                    const speed = 95 + (i % 5) * 12;
                    const res = physics.slide(
                      circle(mr.radius[s]!),
                      t.x[s]!,
                      t.y[s]!,
                      (dx / len) * speed * dt,
                      (dy / len) * speed * dt,
                    );
                    t.x[s] = res.x;
                    t.y[s] = res.y;
                  }
                });
              } else {
                for (let i = 0; i < slots.length; i++) {
                  const s = slots[i]!;
                  const dx = hx - t.x[s]!;
                  const dy = hy - t.y[s]!;
                  const len = Math.sqrt(dx * dx + dy * dy) || 1;
                  const speed = 95 + (i % 5) * 12;
                  v.vx[s] = (dx / len) * speed;
                  v.vy[s] = (dy / len) * speed;
                }
              }
              moveMs = performance.now() - t0;
            };
          });

          b.system("combat", "topdown.queries", (current) => {
            const { world } = current;
            const t = world.readColumns(Transform2D);
            const mr = world.readColumns(MoverRadius);
            const moverQuery = world.query(Read(Transform2D), Read(MoverRadius));
            const out = world.resource(QueryDigest);

            return () => {
              const t0 = performance.now();
              const slots = moverQuery.slots();
              circleIndex.clear();
              for (let i = 0; i < slots.length; i++) {
                const s = slots[i]! as SlotIndex;
                circleIndex.set(world.entityAtSlot(s), t.x[s]!, t.y[s]!, mr.radius[s]!);
              }
              circleIndex.rebuild();

              const step = current.stepIndex;
              const hs = entitySlot(hero);
              const hx = t.x[hs]!;
              const hy = t.y[hs]!;
              const turnCos = detCos(step * 0.13);
              const turnSin = detSin(step * 0.13);
              let rolling = out.digest;
              let hitCount = 0;
              const half = queries >>> 1;
              let hashAcc = 0;

              for (let q = 0; q < half; q++) {
                const c0 = queryCos[q]!;
                const s0 = querySin[q]!;
                const ca = c0 * turnCos - s0 * turnSin;
                const sa = s0 * turnCos + c0 * turnSin;
                const dist = 40 + ((q * 19 + step * 7) % 420);
                const qx = hx + ca * dist;
                const qy = hy + sa * dist;
                circleIndex.overlapCircle(qx, qy, 6, queryHits);
                hitCount += queryHits.length;
                for (let k = 0; k < queryHits.length; k++) {
                  hashAcc = (Math.imul(hashAcc ^ queryHits[k]!, 0x9e3779b1) + k) >>> 0;
                }
              }
              for (let q = half; q < queries; q++) {
                const c0 = queryCos[q]!;
                const s0 = querySin[q]!;
                const ca = c0 * turnCos - s0 * turnSin;
                const sa = s0 * turnCos + c0 * turnSin;
                const dist = 30 + ((q * 23 + step * 11) % 380);
                const qx = hx + ca * dist;
                const qy = hy + sa * dist;
                circleIndex.overlapSegment(qx, qy, qx + ca * 14, qy + sa * 14, 4, queryHits);
                hitCount += queryHits.length;
                for (let k = 0; k < queryHits.length; k++) {
                  hashAcc = (Math.imul(hashAcc ^ queryHits[k]!, 0x85ebca6b) + k) >>> 0;
                }
              }
              queryMs = performance.now() - t0;

              digestWords[0] = rolling;
              digestWords[1] = hashAcc;
              out.digest = xxHash32Words(digestWords);
              out.hits = (out.hits + hitCount) >>> 0;
            };
          });
        },
      }),
  );

  const { world } = app;
  const ground = app.get(StaticGround2D);
  const device = app.get(Physics2D) as Box2DPhysics2D;

  level = world.spawn();
  addTransform(world, level);

  // Curved 24-edge room outline (~1000 x 800) + interior doorway walls & pillars.
  const ring: number[] = [];
  for (let k = 0; k < 24; k++) {
    const a = (-2 * Math.PI * k) / 24;
    ring.push(detCos(a) * 520, detSin(a) * 420);
  }
  const walls = chain(ring, { closed: true });
  const obstacles = [
    // Horizontal doorway pair (gap height 14 px at y in [-7, 7]: hero footEllipse passes, circle(12) blocks).
    { ...box(28, 60), offsetX: -120, offsetY: -67, tag: 2 },
    { ...box(28, 60), offsetX: -120, offsetY: 67, tag: 2 },
    { ...box(28, 60), offsetX: 120, offsetY: -67, tag: 3 },
    { ...box(28, 60), offsetX: 120, offsetY: 67, tag: 3 },
    { ...box(24, 24), offsetX: 0, offsetY: -180, tag: 4 },
    { ...box(24, 24), offsetX: 0, offsetY: 180, tag: 5 },
  ];
  const chunks = ground.addSource({
    shapesOf: () => [...walls.map((w) => ({ ...w, tag: 1 })), ...obstacles],
  });
  chunks.put(level, 0, 0);

  hero = world.spawn();
  addTransform(world, hero, { x: -180, y: -6.6 });

  const cols = Math.ceil(Math.sqrt(movers * (520 / 420)));
  const rows = Math.ceil(movers / cols);
  for (let i = 0; i < movers; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = ((col + 0.5) / cols - 0.5) * 680;
    const y = ((row + 0.5) / rows - 0.5) * 520;
    // Skip obstacle centres when spawning.
    const safeX = Math.abs(Math.abs(x) - 120) < 42 ? x + (x < 0 ? -48 : 48) : x;
    const safeY = Math.abs(Math.abs(y) - 180) < 38 && Math.abs(safeX) < 38 ? y + 44 : y;
    const r = 6 + (i % 4) * 2;
    const e = world.spawn();
    addTransform(world, e, { x: safeX, y: safeY });
    world.add(e, MoverRadius, { radius: r });
    if (mode === "rigidbody") {
      world.add(e, Collider2D, { ...circle(r), friction: 0, restitution: 0.1 });
      world.add(e, RigidBody2D, { type: BodyType.Dynamic, fixedRotation: true, canSleep: false });
      world.add(e, Velocity2D);
    }
  }

  return {
    app,
    world,
    device,
    circleIndex,
    hero,
    heroFoot,
    step() {
      const t0 = performance.now();
      app.step();
      return {
        totalMs: performance.now() - t0,
        moveMs,
        queryMs,
      };
    },
    hash: () => world.stateHash(),
    digest: () => world.resource(QueryDigest),
    snapshot: () => world.snapshot(),
    restore: (snap: Uint8Array) => world.restore(snap),
    imageBytes: () => device.image.size,
  };
}
