import { describe, expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createRng, detCos, detSin, gridOutlines, xxHash32Words } from "@takten/math";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import {
  BodyType,
  CharacterController2D,
  Collider2D,
  Physics2D,
  RigidBody2D,
  StaticGround2D,
  Velocity2D,
  attachColliders,
  box,
  capsule,
  chain,
  circle,
  ellipse,
  footEllipse,
  footOffset,
  moveAndSlide,
  physics2dPlugin,
  polygon,
  segment,
  type Physics2DBackend,
  type Physics2DDevice,
} from "./index";
import { Physics2DQueries } from "./queries";

const HERO_RADIUS = 12;
const HERO_Y_RATIO = 0.45;
const TILE = 32;

class QueryOnlyDevice extends Physics2DQueries implements Physics2DDevice {
  step(): void {}
}

const queryBackend: Physics2DBackend = {
  name: "queries-only",
  capabilities: { deterministic: true, rollback: true },
  staticGround: true,
  create: (app) => Effect.succeed(new QueryOnlyDevice(app)),
};

function makeScene() {
  return buildTestApp(
    createApp({ deterministic: true, rollback: true, seed: 42 })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: queryBackend, settings: { gravityY: 0 } })),
  );
}

describe("foot ellipse and top-down slide (P1-7)", () => {
  test("footEllipse(r, 1) matches circle(r) identically, and footOffset anchors the bottom edge at y + r", () => {
    expect(footOffset(12, 1)).toBe(0);
    expect(footOffset(12, 0.45)).toBeCloseTo(6.6, 12);

    const app = makeScene();
    const { world } = app;
    const physics = app.get(Physics2D);

    const wall = world.spawn();
    addTransform(world, wall, { x: 80, y: 40 });
    world.add(wall, Collider2D, box(20, 16));

    const roundFoot = footEllipse(HERO_RADIUS, 1);
    const plainCircle = circle(HERO_RADIUS);
    for (let i = 0; i < 30; i++) {
      const x = 35 + i * 3;
      const y = 10 + (i % 7) * 9;
      expect(physics.overlaps(roundFoot, x, y)).toBe(physics.overlaps(plainCircle, x, y));
      expect(physics.overlapShape(roundFoot, x, y, 0)).toEqual(
        physics.overlapShape(plainCircle, x, y, 0),
      );
      expect(physics.slide(roundFoot, x, y, 14, -9)).toEqual(
        physics.slide(plainCircle, x, y, 14, -9),
      );
    }
  });

  test("wall hugging: north wall lets head overlap in 2.5D while south, east and west keep full foot/side clearance", () => {
    const app = makeScene();
    const { world } = app;
    const physics = app.get(Physics2D);
    const foot = footEllipse(HERO_RADIUS, HERO_Y_RATIO);
    // ry = 5.4, offsetY = +6.6 => ellipse spans y + [1.2, 12] and x + [-12, 12].

    // Room inner bounds: [32, 320] x [32, 320].
    const walls = [
      { x: 176, y: 16, shape: box(176, 16) }, // north: bottom at y = 32
      { x: 176, y: 336, shape: box(176, 16) }, // south: top at y = 320
      { x: 16, y: 176, shape: box(16, 176) }, // west: right at x = 32
      { x: 336, y: 176, shape: box(16, 176) }, // east: left at x = 320
    ];
    for (const w of walls) {
      const e = world.spawn();
      addTransform(world, e, { x: w.x, y: w.y });
      world.add(e, Collider2D, w.shape);
    }

    // North wall bottom is y = 32: foot top is y + 1.2, so y = 30.8 touches (circle(12) would stop at y = 44).
    const north = physics.slide(foot, 100, 60, 0, -50);
    expect(north.hit).toBe(true);
    expect(north.y).toBeCloseTo(32 - 1.2, 2);
    expect(physics.overlaps(foot, north.x, north.y)).toBe(false);

    // South wall top is y = 320: foot bottom is y + 12, so y = 308 stops just like circle(12).
    const south = physics.slide(foot, 100, 280, 0, 60);
    expect(south.hit).toBe(true);
    expect(south.y).toBeCloseTo(320 - HERO_RADIUS, 2);
    expect(physics.overlaps(foot, south.x, south.y)).toBe(false);

    // West & east walls keep horizontal radius = 12 -> x = 44 and x = 308.
    const west = physics.slide(foot, 60, 160, -40, 0);
    expect(west.x).toBeCloseTo(32 + HERO_RADIUS, 2);
    const east = physics.slide(foot, 290, 160, 40, 0);
    expect(east.x).toBeCloseTo(320 - HERO_RADIUS, 2);

    // Diagonal push against north wall slides smoothly sideways without losing horizontal motion.
    const diag = physics.slide(foot, 100, 35, 30, -20);
    expect(diag.hit).toBe(true);
    expect(diag.x).toBeCloseTo(130, 2);
    expect(diag.y).toBeCloseTo(30.8, 2);
  });

  test("doorway & corner grazing: matches exact ellipse equation rather than circle or capsule approximations", () => {
    const app = makeScene();
    const { world } = app;
    const physics = app.get(Physics2D);
    const foot = footEllipse(HERO_RADIUS, HERO_Y_RATIO); // rx = 12, ry = 5.4, offsetY = 6.6

    // Horizontal doorway: gap in y is [100, 114] (height 14 px > 2*ry = 10.8 px, < 2*rx = 24 px).
    const topDoor = world.spawn();
    addTransform(world, topDoor, { x: 100, y: 80 });
    world.add(topDoor, Collider2D, box(20, 20)); // [80, 120] x [60, 100]
    const botDoor = world.spawn();
    addTransform(world, botDoor, { x: 100, y: 134 });
    world.add(botDoor, Collider2D, box(20, 20)); // [80, 120] x [114, 154]

    // Ellipse centered at cy = 107 => entity y = 107 - 6.6 = 100.4.
    const through = physics.slide(foot, 60, 100.4, 80, 0);
    expect(through.hit).toBe(false);
    expect(through.x).toBeCloseTo(140, 4);
    // Circle(12) at the same doorway wedges against both corners (80, 100) and (80, 114) at x = 80 - sqrt(12^2 - 7^2).
    const blockedCircle = physics.slide(circle(HERO_RADIUS), 60, 107, 80, 0);
    expect(blockedCircle.hit).toBe(true);
    expect(blockedCircle.x).toBeCloseTo(80 - Math.sqrt(HERO_RADIUS ** 2 - 7 ** 2), 2);
    expect(blockedCircle.y).toBeCloseTo(107, 2);

    // Exact corner check around topDoor's bottom-right corner (120, 100):
    // At cx = 128 (dx = 8), exact ellipse boundary requires cy - 100 = 5.4 * sqrt(1 - (8/12)^2) = 4.024922...
    // Capsule approximation (halfWidth 6.6, radius 5.4) would falsely collide up to cy - 100 = 5.215!
    const exactBoundaryCy = 100 + 5.4 * Math.sqrt(1 - (8 / 12) ** 2);
    expect(physics.overlaps(foot, 128, exactBoundaryCy + 0.08 - 6.6)).toBe(false);
    expect(physics.overlaps(foot, 128, exactBoundaryCy - 0.08 - 6.6)).toBe(true);

    // Grazing the corner while moving left -> right slides around the elliptical corner into the doorway!
    let px = 65;
    let py = 100 - 3.5 - 6.6; // cy = 96.5 (3.5 px above the corner y = 100, within ry = 5.4 -> grazes corner (80, 100) from below? Wait: y=96.5 is inside topDoor [60,100]! Let's start at cy = 103.5!)
    py = 103.5 - 6.6; // cy = 103.5: overlaps y=100 by 1.9 px vertically, so hits corner (80, 100) and slides down into gap [100, 114]!
    for (let step = 0; step < 30; step++) {
      const moved = physics.slide(foot, px, py, 3, 0);
      px = moved.x;
      py = moved.y;
      expect(physics.overlaps(foot, px, py)).toBe(false);
    }
    expect(px).toBeGreaterThan(135);
    expect(py + 6.6).toBeGreaterThanOrEqual(105.39);
  });

  test("curved room outline in StaticGround2D: smooth sliding, unstick and deterministic replay hash", () => {
    const runSession = (withRollback: boolean) => {
      const app = makeScene();
      const { world } = app;
      const physics = app.get(Physics2D);
      const ground = app.get(StaticGround2D);

      const level = world.spawn();
      addTransform(world, level);

      // Rounded octagonal / curved room outline + central circular pillar in StaticGround2D.
      const N = 24;
      const ring: number[] = [];
      for (let k = 0; k < N; k++) {
        // Counter-clockwise on screen so solid is outside the room!
        const a = (-2 * Math.PI * k) / N;
        ring.push(200 + detCos(a) * 160, 200 + detSin(a) * 140);
      }
      const walls = chain(ring, { closed: true });
      const chunks = ground.addSource({
        shapesOf: () => [
          ...walls.map((w) => ({ ...w, tag: 1 })),
          { ...circle(22), offsetX: 200, offsetY: 200, tag: 2 },
        ],
      });
      chunks.put(level, 0, 0);

      const hero = world.spawn();
      // Start slightly embedded inside the curved wall to verify unstick on frame 0!
      addTransform(world, hero, { x: 200, y: 58 });
      world.add(hero, Collider2D, { ...circle(HERO_RADIUS), layer: 2, mask: 1 });
      world.add(hero, RigidBody2D, { type: BodyType.Kinematic });
      world.add(hero, Velocity2D);
      world.add(hero, CharacterController2D, { upX: 0, upY: 0, skin: 0.01 });

      const foot = footEllipse(HERO_RADIUS, HERO_Y_RATIO);
      const trace = new Float64Array(240);

      for (let step = 0; step < 120; step++) {
        const snap = withRollback && step === 45 ? world.snapshot() : null;
        const stepOnce = (s: number) => {
          const angle = s * 0.07;
          world.set(hero, CharacterController2D, {
            vx: detCos(angle) * 210,
            vy: detSin(angle) * 190,
          });
          moveAndSlide(app, hero, { yRatio: HERO_Y_RATIO });
          app.step();
        };

        stepOnce(step);
        if (snap) {
          stepOnce(step + 1);
          stepOnce(step + 2);
          world.restore(snap);
          stepOnce(step);
        }

        const t = world.get(hero, Transform2D);
        trace[2 * step] = t.x;
        trace[2 * step + 1] = t.y;
        // Must never end inside the curved chain wall or the central circular pillar.
        expect(physics.overlaps(foot, t.x, t.y, 0, { exclude: hero })).toBe(false);
        const cy = t.y + footOffset(HERO_RADIUS, HERO_Y_RATIO);
        expect(((t.x - 200) / 160) ** 2 + ((cy - 200) / 140) ** 2).toBeLessThan(1);
      }

      // Also verify gridOutlines closed chains work with physics.slide directly.
      const cells = [1, 1, 1, 1, 1, 1, 0, 0, 0, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1, 1];
      const outlineOwner = world.spawn();
      addTransform(world, outlineOwner, { x: 600, y: 0 });
      for (const loop of gridOutlines(5, 4, (x, y) => cells[y * 5 + x] === 1)) {
        attachColliders(
          world,
          outlineOwner,
          chain(
            loop.map((v) => v * TILE),
            { closed: true },
          ),
        );
      }
      const slid = physics.slide(foot, 600 + 64, 48, 0, -40);
      expect(slid.hit).toBe(true);
      expect(slid.y).toBeCloseTo(TILE - 1.2, 2);

      return xxHash32Words(new Uint32Array(trace.buffer));
    };

    const directHash = runSession(false);
    const rollbackHash = runSession(true);
    expect(rollbackHash).toBe(directHash);
  });

  test("ellipse separation matches brute-force Euclidean distance across convex shapes and radii", () => {
    const app = makeScene();
    const { world } = app;
    const physics = app.get(Physics2D);
    const rng = createRng(0x7777);
    const range = (lo: number, hi: number) => lo + rng() * (hi - lo);

    const targets = [
      { at: { x: 0, y: 0, rotation: 0.35 }, shape: box(18, 11) },
      { at: { x: 60, y: -20, rotation: -0.5 }, shape: capsule(12, 6) },
      { at: { x: -55, y: 30, rotation: 0 }, shape: circle(14) },
      { at: { x: 10, y: 55, rotation: 0.2 }, shape: polygon([-14, -8, 16, -6, 10, 14, -12, 10]) },
      { at: { x: -40, y: -45, rotation: 0 }, shape: segment(-15, -5, 18, 9, 4) },
    ];
    for (const t of targets) {
      const e = world.spawn();
      addTransform(world, e, t.at);
      world.add(e, Collider2D, t.shape);
    }

    const eShape = ellipse(13, 5.85);
    // Independent perimeter point cloud of the ellipse for non-tautological verification.
    const SAMPLES = 720;
    const sampleDx = Float64Array.from(
      { length: SAMPLES },
      (_, k) => 13 * Math.cos((2 * Math.PI * k) / SAMPLES),
    );
    const sampleDy = Float64Array.from(
      { length: SAMPLES },
      (_, k) => 5.85 * Math.sin((2 * Math.PI * k) / SAMPLES),
    );
    for (let i = 0; i < 80; i++) {
      const x = range(-80, 90);
      const y = range(-70, 80);
      const pens = physics.penetrations(eShape, x, y, 0);
      const overlaps = physics.overlaps(eShape, x, y);
      expect(overlaps).toBe(physics.overlapShape(eShape, x, y, 0).length > 0);
      if (!overlaps) {
        // Every sampled boundary point of the ellipse (and its centre) must lie outside all colliders.
        expect(physics.overlapPoint(x, y)).toEqual([]);
        for (let k = 0; k < SAMPLES; k += 12) {
          expect(physics.overlapPoint(x + sampleDx[k]!, y + sampleDy[k]!)).toEqual([]);
        }
      }
      for (const p of pens) {
        // Pushing out by depth + 1e-4 along (nx, ny) must clear this target collider,
        // while depth - 1e-3 must still overlap it (proving depth is the exact MTV, never an overestimate).
        const cleared = physics.penetrations(
          eShape,
          x + p.nx * (p.depth + 1e-4),
          y + p.ny * (p.depth + 1e-4),
          0,
        );
        expect(cleared.some((c) => c.entity === p.entity)).toBe(false);
        if (p.depth > 2e-3) {
          const stillIn = physics.overlapShape(
            eShape,
            x + p.nx * (p.depth - 1e-3),
            y + p.ny * (p.depth - 1e-3),
            0,
          );
          expect(stillIn).toContain(p.entity);
        }
      }
    }

    expect(() => ellipse(0, 5)).toThrow("ellipse");
    expect(() => ellipse(5, -1)).toThrow("ellipse");
    expect(() => footEllipse(10, 0)).toThrow("footEllipse");
    expect(() => footEllipse(10, NaN)).toThrow("footEllipse");
    expect(() => physics.castShape(eShape, 0, 0, 0.25, 10, 0)).toThrow("axis-aligned");
  });

  test("concave/flat chain corners detect ellipse penetrations and slide(0, 0) unsticks everywhere inside the room", () => {
    const app = makeScene();
    const { world } = app;
    const physics = app.get(Physics2D);

    const rawRing = [0, 0, 0, 64, 64, 128, 128, 64, 64, 0];
    const shifted = rawRing.map((v, i) => (i % 2 === 0 ? v + 1000 : v));
    const room = world.spawn();
    addTransform(world, room);
    attachColliders(world, room, chain(shifted, { closed: true }));

    const insideRoom = (x: number, y: number): boolean => {
      const n = shifted.length / 2;
      let inside = false;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = shifted[2 * i]!;
        const yi = shifted[2 * i + 1]!;
        const xj = shifted[2 * j]!;
        const yj = shifted[2 * j + 1]!;
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
          inside = !inside;
        }
      }
      return inside;
    };

    const eShape = ellipse(12, 5.4);
    // Explicit R1 reproduction point (1001, 60).
    expect(physics.overlaps(eShape, 1001, 60)).toBe(true);
    expect(physics.penetrations(eShape, 1001, 60, 0).length).toBeGreaterThan(0);
    const unstuck = physics.slide(eShape, 1001, 60, 0, 0);
    expect(unstuck.hit).toBe(true);
    expect(physics.overlaps(eShape, unstuck.x, unstuck.y)).toBe(false);

    // Room-wide interior grid scan + fine scan near every chain vertex.
    let checkedOverlaps = 0;
    for (let y = 1; y < 128; y += 3) {
      for (let x = 1001; x < 1128; x += 3) {
        if (!insideRoom(x, y) || !physics.overlaps(eShape, x, y)) continue;
        checkedOverlaps++;
        expect(physics.penetrations(eShape, x, y, 0).length).toBeGreaterThan(0);
        const out = physics.slide(eShape, x, y, 0, 0);
        expect(physics.overlaps(eShape, out.x, out.y)).toBe(false);
      }
    }
    expect(checkedOverlaps).toBeGreaterThan(50);
  });

  test("overlapping ellipse MTV depth, normal and castShape match exhaustive angle oracle on sharp & rotated hulls", () => {
    const oracleSeparation = (
      rx: number,
      ry: number,
      cx: number,
      cy: number,
      worldVerts: readonly number[],
      rb: number,
    ) => {
      const m = worldVerts.length / 2;
      const evalAt = (ux: number, uy: number): number => {
        let minP = Infinity;
        for (let k = 0; k < m; k++) {
          const p = (worldVerts[2 * k]! - cx) * ux + (worldVerts[2 * k + 1]! - cy) * uy;
          if (p < minP) minP = p;
        }
        return minP - Math.sqrt((rx * ux) ** 2 + (ry * uy) ** 2) - rb;
      };
      let best = -Infinity;
      let bestUx = 0;
      let bestUy = -1;
      const consider = (ux: number, uy: number) => {
        const g = evalAt(ux, uy);
        if (g > best) {
          best = g;
          bestUx = ux;
          bestUy = uy;
        }
      };
      for (let k = 0; k < m; k++) {
        const k1 = (k + 1) % m;
        const ex = worldVerts[2 * k1]! - worldVerts[2 * k]!;
        const ey = worldVerts[2 * k1 + 1]! - worldVerts[2 * k + 1]!;
        const len = Math.hypot(ex, ey);
        if (len > 0) {
          consider(-ey / len, ex / len);
          consider(ey / len, -ex / len);
        }
      }
      const SAMPLES = 4096;
      const dTheta = (2 * Math.PI) / SAMPLES;
      const invPhi = (Math.sqrt(5) - 1) / 2;
      const vals = new Float64Array(SAMPLES);
      for (let s = 0; s < SAMPLES; s++) {
        const theta = s * dTheta;
        const ux = Math.cos(theta);
        const uy = Math.sin(theta);
        vals[s] = evalAt(ux, uy);
        consider(ux, uy);
      }
      for (let s = 0; s < SAMPLES; s++) {
        const prev = vals[(s + SAMPLES - 1) % SAMPLES]!;
        const next = vals[(s + 1) % SAMPLES]!;
        if (vals[s]! < best - 0.5 || vals[s]! < prev - 1e-3 || vals[s]! < next - 1e-3) continue;
        let a = (s - 1) * dTheta;
        let b = (s + 1) * dTheta;
        let c = b - (b - a) * invPhi;
        let d = a + (b - a) * invPhi;
        let fc = evalAt(Math.cos(c), Math.sin(c));
        let fd = evalAt(Math.cos(d), Math.sin(d));
        for (let it = 0; it < 48; it++) {
          if (fc > fd) {
            b = d;
            d = c;
            fd = fc;
            c = b - (b - a) * invPhi;
            fc = evalAt(Math.cos(c), Math.sin(c));
          } else {
            a = c;
            c = d;
            fc = fd;
            d = a + (b - a) * invPhi;
            fd = evalAt(Math.cos(d), Math.sin(d));
          }
        }
        const mid = 0.5 * (a + b);
        consider(Math.cos(mid), Math.sin(mid));
      }
      return { depth: -best, nx: -bestUx, ny: -bestUy };
    };

    const transformVerts = (local: readonly number[], tx: number, ty: number, rot: number) => {
      const c = detCos(rot);
      const s = detSin(rot);
      const out: number[] = [];
      for (let k = 0; k < local.length; k += 2) {
        const lx = Math.fround(local[k]!);
        const ly = Math.fround(local[k + 1]!);
        out.push(tx + c * lx - s * ly, ty + s * lx + c * ly);
      }
      return out;
    };

    // Case 1: rx=12, ry=5.4 vs rotated box(20, 20) at (-7.071, -18.163, rot=0.521), ellipse at (0, 0).
    {
      const app = makeScene();
      const physics = app.get(Physics2D);
      const e = app.world.spawn();
      addTransform(app.world, e, { x: -7.071, y: -18.163, rotation: 0.521 });
      app.world.add(e, Collider2D, box(20, 20));
      const [p] = physics.penetrations(ellipse(12, 5.4), 0, 0, 0);
      const truth = oracleSeparation(
        12,
        5.4,
        0,
        0,
        transformVerts([-20, -20, 20, -20, 20, 20, -20, 20], -7.071, -18.163, 0.521),
        0,
      );
      expect(p).toBeDefined();
      expect(Math.abs(p!.depth - truth.depth)).toBeLessThan(1e-4);
      expect(p!.nx * truth.nx + p!.ny * truth.ny).toBeGreaterThan(0.9999);
    }

    // Case 2: rx=12, ry=5.4 vs triangle [2, -7, 25, 20, -20, 20] at (0, 0), ellipse across interior/evolute grid.
    {
      const app = makeScene();
      const physics = app.get(Physics2D);
      const tri = [2, -7, 25, 20, -20, 20];
      const e = app.world.spawn();
      addTransform(app.world, e);
      app.world.add(e, Collider2D, polygon(tri));
      for (const [cx, cy] of [
        [0, 0],
        [2, 5],
        [2, 12],
        [-4, 8],
        [8, 6],
      ] as const) {
        const [p] = physics.penetrations(ellipse(12, 5.4), cx, cy, 0);
        const truth = oracleSeparation(12, 5.4, cx, cy, tri, 0);
        expect(p).toBeDefined();
        expect(Math.abs(p!.depth - truth.depth)).toBeLessThan(1e-4);
        expect(p!.nx * truth.nx + p!.ny * truth.ny).toBeGreaterThan(0.9999);
      }
    }

    // Case 3: sharp triangle [0,0, 40,2, 40,-2] at (0.894, -0.362, rot=0.892) + castShape(-8, 4) must hit!
    {
      const app = makeScene();
      const physics = app.get(Physics2D);
      const sharp = [0, 0, 40, 2, 40, -2];
      const e = app.world.spawn();
      addTransform(app.world, e, { x: 0.894, y: -0.362, rotation: 0.892 });
      app.world.add(e, Collider2D, polygon(sharp));
      const [p] = physics.penetrations(ellipse(12, 5.4), 0, 0, 0);
      const truth = oracleSeparation(12, 5.4, 0, 0, transformVerts(sharp, 0.894, -0.362, 0.892), 0);
      expect(p).toBeDefined();
      expect(Math.abs(p!.depth - truth.depth)).toBeLessThan(1e-4);
      expect(p!.nx * truth.nx + p!.ny * truth.ny).toBeGreaterThan(0.9999);

      const castHit = physics.castShape(ellipse(12, 5.4), 0, 0, 0, -8, 4);
      expect(castHit).not.toBeNull();
      expect(castHit!.fraction).toBe(0);
    }

    // Case 4: extreme aspect rx=20, ry=2 vs segment & capsule across overlapping / inside-evolute offsets.
    {
      const app = makeScene();
      const physics = app.get(Physics2D);
      const seg = app.world.spawn();
      addTransform(app.world, seg, { x: 4, y: -6, rotation: 0.4 });
      app.world.add(seg, Collider2D, segment(-24, 0, 24, 0, 3));

      const cap = app.world.spawn();
      addTransform(app.world, cap, { x: 100, y: 0, rotation: 1.1 });
      app.world.add(cap, Collider2D, capsule(18, 5));

      const segVerts = transformVerts([-24, 0, 24, 0], 4, -6, 0.4);
      const capVerts = transformVerts([0, -18, 0, 18], 100, 0, 1.1);
      const flat = ellipse(20, 2);

      for (const [cx, cy] of [
        [0, 0],
        [-12, -5],
        [8, -7],
        [3.5, 2.2],
      ] as const) {
        const truth = oracleSeparation(20, 2, cx, cy, segVerts, 3);
        if (truth.depth <= 1e-4) continue;
        const pens = physics.penetrations(flat, cx, cy, 0, { exclude: cap });
        expect(pens).toHaveLength(1);
        expect(Math.abs(pens[0]!.depth - truth.depth)).toBeLessThan(1e-4);
        expect(pens[0]!.nx * truth.nx + pens[0]!.ny * truth.ny).toBeGreaterThan(0.9999);
      }

      for (const [cx, cy] of [
        [100, 0],
        [92, 5],
        [108, -4],
        [99.5, 6.2],
      ] as const) {
        const truth = oracleSeparation(20, 2, cx, cy, capVerts, 5);
        if (truth.depth <= 1e-4) continue;
        const pens = physics.penetrations(flat, cx, cy, 0, { exclude: seg });
        expect(pens).toHaveLength(1);
        expect(Math.abs(pens[0]!.depth - truth.depth)).toBeLessThan(1e-4);
        expect(pens[0]!.nx * truth.nx + pens[0]!.ny * truth.ny).toBeGreaterThan(0.9999);
      }
    }
  });

  test("moveAndSlide with yRatio preserves symmetric layer/mask filtering identically to yRatio = 1", () => {
    const runWithRatio = (yRatio: number, wallMask: number, useStaticGround: boolean) => {
      const app = makeScene();
      const { world } = app;
      const wall = world.spawn();
      if (useStaticGround) {
        addTransform(world, wall);
        const ground = app.get(StaticGround2D);
        ground
          .addSource({
            shapesOf: () => [{ ...box(10, 80), offsetX: 40, offsetY: 0, layer: 1, mask: wallMask }],
          })
          .put(wall, 0, 0);
      } else {
        addTransform(world, wall, { x: 40, y: 0 });
        world.add(wall, Collider2D, { ...box(10, 80), layer: 1, mask: wallMask });
      }

      const hero = world.spawn();
      addTransform(world, hero, { x: 0, y: 0 });
      world.add(hero, Collider2D, { ...circle(12), layer: 2, mask: 0xffff });
      world.add(hero, RigidBody2D, { type: BodyType.Kinematic });
      world.add(hero, Velocity2D);
      world.add(hero, CharacterController2D, { upX: 0, upY: 0, vx: 600, vy: 0 });

      for (let i = 0; i < 10; i++) {
        world.set(hero, CharacterController2D, { vx: 600, vy: 0 });
        moveAndSlide(app, hero, { yRatio });
        app.step();
      }
      return world.get(hero, Transform2D).x;
    };

    for (const useStaticGround of [false, true]) {
      // wall(layer=1, mask=4) ignores hero(layer=2): both yRatio=1 and yRatio=0.45 must pass right through!
      const xCircleIgnored = runWithRatio(1, 4, useStaticGround);
      const xEllipseIgnored = runWithRatio(0.45, 4, useStaticGround);
      expect(xCircleIgnored).toBeGreaterThan(80);
      expect(xEllipseIgnored).toBeCloseTo(xCircleIgnored, 6);

      // wall(layer=1, mask=2) collides with hero(layer=2): both stop before x = 30 - 12 = 18!
      expect(runWithRatio(1, 2, useStaticGround)).toBeLessThan(18.1);
      expect(runWithRatio(0.45, 2, useStaticGround)).toBeLessThan(18.1);
    }
  });
});
