import { describe, expect, test } from "bun:test";
import { defineRawResource, type EntityId } from "@takten/ecs";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { Rect } from "@takten/math";
import { ChildOf, Transform2D, addTransform, transformPlugin } from "@takten/transform";

import { CharacterController2D, Collider2D, RigidBody2D, Velocity2D } from "../components";
import { moveAndSlide } from "../character";
import { Physics2D, type Physics2DBackend } from "../contract";
import { physics2dPlugin, type Physics2DOptions } from "../plugin";
import { attachColliders, box, chain, circle, polygon } from "../shapes";
import { Scene } from "./scene";
import { StaticGround2D, type StaticChunks2D, type StaticShape2D } from "../staticGround";

const CHUNK = 512;
/** Of the cells in the state: 8 x 8 chunks, each with a number that its wall follows from. */
const cells = defineRawResource("TestCells", 64);

/** A game whose ground is in the state: cell n is a wall at n px from the left edge of its chunk, 0 nothing. */
class Digging {
  readonly app: App;
  readonly owner: EntityId;
  chunks!: StaticChunks2D;
  /** How often the source was asked. */
  asked = 0;

  constructor(
    backend: Physics2DBackend,
    settings?: Physics2DOptions["settings"],
    maxGroundChunks?: number,
  ) {
    this.app = buildTestApp(
      createApp({ maxEntities: 64, rollback: true })
        .use(transformPlugin)
        .use(physics2dPlugin({ backend, maxGroundChunks, settings: { gravityY: 0, ...settings } }))
        .use({
          name: "digging",
          build: (b) =>
            b.resource(cells).startup((app) => {
              this.chunks = app.get(StaticGround2D).addSource({
                shapesOf: (_owner, cx, cy) => {
                  this.asked++;
                  const at = app.world.readRawResource(cells)[cy * 8 + cx]!;
                  return at === 0 ? [] : [wall(cx * CHUNK + at, cy * CHUNK + CHUNK / 2)];
                },
              });
            }),
        }),
    );
    this.owner = this.app.world.spawn();
    addTransform(this.app.world, this.owner);
  }

  put(cx: number, cy: number, at: number): void {
    this.app.world.rawResource(cells)[cy * 8 + cx] = at;
    this.chunks.put(this.owner, cx, cy);
  }

  /** Where a ray through the middle of the first row of chunks ends. */
  seen(): number | undefined {
    return this.app.get(Physics2D).raycast(0, CHUNK / 2, 8 * CHUNK, CHUNK / 2)?.x;
  }
}

/** What a cache of the ground has that reads again only where `changesSince` says so. */
class Cache {
  private version = 0;
  private outlines = new Map<string, Rect>();

  constructor(private readonly game: Digging) {}

  /** The outlines, sorted. */
  read(): string[] {
    const ground = this.game.app.get(StaticGround2D);
    const { version } = ground;
    const changed: Rect[] = [];
    if (version !== this.version) {
      expect(ground.changesSince(this.version, changed)).toBe(true);
    }
    this.version = version;
    for (const box of changed) {
      for (const [key, at] of this.outlines) if (overlaps(at, box)) this.outlines.delete(key);
      ground.eachOutline(box, (points) => {
        const [x, y] = [points[0]!, points[1]!];
        this.outlines.set(points.join(), { x, y, width: points[4]! - x, height: points[5]! - y });
      });
    }
    return [...this.outlines.keys()].sort();
  }
}

const overlaps = (a: Rect, b: Rect) =>
  a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height;

function changesOf(app: App, since = 0): Rect[] {
  const out: Rect[] = [];
  expect(app.get(StaticGround2D).changesSince(since, out)).toBe(true);
  return out;
}

/** Ground that only the test changes. */
class Level extends Scene {
  readonly owner: EntityId;
  private readonly chunks: StaticChunks2D;
  private readonly shapes = new Map<string, readonly StaticShape2D[]>();

  constructor(...options: ConstructorParameters<typeof Scene>) {
    super(...options);
    this.chunks = this.ground.addSource({
      shapesOf: (_owner, cx, cy) => this.shapes.get(`${cx},${cy}`)!,
    });
    this.owner = this.app.world.spawn();
    addTransform(this.app.world, this.owner);
  }

  get ground() {
    return this.app.get(StaticGround2D);
  }

  put(cx: number, ...shapes: readonly StaticShape2D[]): void {
    this.shapes.set(`${cx},0`, shapes);
    this.chunks.put(this.owner, cx, 0);
  }

  remove(cx: number): void {
    this.chunks.remove(this.owner, cx, 0);
  }

  /** A character that falls and walks with `vx`. */
  character(x: number, y: number, collider = circle(8)): EntityId {
    const e = this.fixed({ x, y }, collider);
    this.app.world.add(e, CharacterController2D, {});
    return e;
  }

  walk(e: EntityId, steps: number, vx: number): void {
    const { world } = this.app;
    for (let i = 0; i < steps; i++) {
      world.mutate(e, CharacterController2D, (c) => {
        c.vx = vx;
        c.vy += 980 / 60;
      });
      moveAndSlide(this.app, e);
      this.app.step();
    }
  }
}

/** A box by its edges. */
const block = (
  left: number,
  top: number,
  right: number,
  bottom: number,
  more: Partial<StaticShape2D> = {},
): StaticShape2D => ({
  ...box((right - left) / 2, (bottom - top) / 2),
  offsetX: (left + right) / 2,
  offsetY: (top + bottom) / 2,
  ...more,
});

const wall = (x: number, y: number): StaticShape2D => ({ ...box(2, 200), offsetX: x, offsetY: y });

export function groundTests(makeBackend: () => Physics2DBackend): void {
  describe("static ground", () => {
    test("an edit that a snapshot holds before the physics step is seen by whoever restores it", () => {
      const a = new Digging(makeBackend());
      a.put(0, 0, 100);
      a.app.step();
      a.put(0, 0, 200);
      const snapshot = a.app.world.snapshot();

      // Other machines: one has seen other ground in the same place, one the ground from before the edit.
      const others = [50, 100].map((at) => {
        const b = new Digging(makeBackend());
        b.put(0, 0, at);
        b.app.step();
        expect(b.seen()).toBe(at - 2);
        b.app.world.restore(snapshot);
        const hash = b.app.world.stateHash();
        expect(b.seen()).toBe(198);
        expect(b.app.world.stateHash()).toBe(hash);
        return b;
      });

      a.app.step();
      for (const b of others) {
        b.app.step();
        expect(b.app.world.stateHash()).toBe(a.app.world.stateHash());
      }
      expect(a.seen()).toBe(198);
    });

    test("a cache that follows the changes always has what a machine sees that was just restored", () => {
      const warm = new Digging(makeBackend());
      const cache = new Cache(warm);
      const { world } = warm.app;
      const other = new Digging(makeBackend());
      const otherCache = new Cache(other);
      const edits: Record<string, () => void> = {
        "two chunks": () => [0, 1].forEach((cx) => warm.put(cx, 0, 100)),
        "another wall": () => warm.put(0, 0, 200),
        "no wall": () => warm.put(0, 0, 0),
        "a wall again": () => warm.put(0, 0, 50),
        "a moved owner": () => world.set(warm.owner, Transform2D, { x: 40 }),
        "a chunk less": () => warm.chunks.remove(warm.owner, 1, 0),
      };
      const snapshots = [{ snapshot: world.snapshot(), seen: cache.read() }];
      for (const [name, edit] of Object.entries(edits)) {
        edit();
        // Before the step, and after it.
        for (let step = 0; step < 2; step++) {
          const snapshot = world.snapshot();
          const fresh = new Digging(makeBackend());
          fresh.app.world.restore(snapshot);
          other.app.world.restore(snapshot);
          const seen = cache.read();
          expect({ name, step, seen: new Cache(fresh).read() }).toEqual({ name, step, seen });
          expect({ name, step, seen: otherCache.read() }).toEqual({ name, step, seen });
          snapshots.push({ snapshot, seen });
          warm.app.step();
        }
      }
      expect(new Set(snapshots.map(({ seen }) => seen.join())).size).toBe(7);
      // Going back is a change too.
      for (const { snapshot, seen } of snapshots.reverse()) {
        world.restore(snapshot);
        expect(cache.read()).toEqual(seen);
      }
    });

    test("a change covers the ground from before and after, and the same ground again is none", () => {
      const game = new Digging(makeBackend());
      game.put(0, 0, 0);
      expect(changesOf(game.app)).toEqual([]);
      game.put(0, 0, 100);
      expect(changesOf(game.app)).toEqual([{ x: 98, y: 56, width: 4, height: 400 }]);
      const { version } = game.app.get(StaticGround2D);
      game.put(0, 0, 100);
      game.app.step();
      expect(changesOf(game.app, version)).toEqual([]);
      game.put(0, 0, 200);
      expect(changesOf(game.app, version)).toEqual([{ x: 98, y: 56, width: 104, height: 400 }]);
      const far = game.app.get(StaticGround2D);
      for (let i = 0; i < 300; i++) {
        game.put(0, 0, 100 + (i % 2));
        game.app.step();
      }
      expect(far.changesSince(version, [])).toBe(false);
    });

    test("a window of maxGroundChunks chunks can move, and one more is refused", () => {
      const game = new Digging(makeBackend(), {}, 4);
      const { app, chunks, owner } = game;
      for (let cx = 0; cx < 4; cx++) game.put(cx, 0, 100);
      app.step();
      expect(() => chunks.put(owner, 4, 0)).toThrow("maxGroundChunks");
      chunks.remove(owner, 0, 0);
      chunks.remove(owner, 1, 0);
      game.put(4, 0, 100);
      game.put(5, 0, 100);
      expect(() => chunks.put(owner, 6, 0)).toThrow("maxGroundChunks");
      app.step();
      expect(game.seen()).toBe(2 * CHUNK + 98);
      // An owner that is gone needs no room, also in the step in which it went.
      app.world.destroyImmediate(owner);
      const next = app.world.spawn();
      addTransform(app.world, next);
      for (let cx = 0; cx < 4; cx++) chunks.put(next, cx, 0);
      app.step();
      expect(game.seen()).toBe(98);
    });

    test("a chunk belongs to one source until that removes it", () => {
      const game = new Digging(makeBackend());
      const { app, owner } = game;
      const other = app.get(StaticGround2D).addSource({ shapesOf: () => [wall(300, CHUNK / 2)] });
      game.put(0, 0, 100);
      expect(() => other.put(owner, 0, 0)).toThrow("belongs to another source");
      other.remove(owner, 0, 0);
      expect(game.seen()).toBe(98);
      game.chunks.remove(owner, 0, 0);
      other.put(owner, 0, 0);
      expect([game.chunks, other].map((c) => c.isLoaded(owner, 0, 0))).toEqual([false, true]);
      expect(game.seen()).toBe(298);
    });

    test("shapesOf cannot change the ground or ask about it, and the next try goes on", () => {
      const game = new Digging(makeBackend());
      const { app, owner } = game;
      let inside = () => {};
      const chunks = app.get(StaticGround2D).addSource({
        shapesOf: () => {
          inside();
          return [wall(300, CHUNK / 2)];
        },
      });
      for (const wrong of [
        () => chunks.put(owner, 1, 0),
        () => chunks.remove(owner, 0, 0),
        () => void chunks.isLoaded(owner, 1, 0),
        () => chunks.eachLoaded(owner, () => {}),
        () => void game.seen(),
      ]) {
        inside = wrong;
        chunks.put(owner, 0, 0);
        expect(() => app.step()).toThrow("shapesOf");
      }
      inside = () => {};
      app.step();
      expect(game.seen()).toBe(298);
      expect(chunks.isLoaded(owner, 1, 0)).toBe(false);
    });

    test("a fast body is stopped by a wall two chunks away if the chunks on its way are loaded", () => {
      const run = (load: (d: Digging, body: EntityId) => void) => {
        // 600 px in the first step.
        const d = new Digging(makeBackend(), { unitsPerMeter: 100 });
        const { world } = d.app;
        world.rawResource(cells)[2] = 26;
        const body = world.spawn();
        addTransform(world, body, { x: 500, y: CHUNK / 2 });
        world.add(body, Collider2D, circle(8));
        world.add(body, RigidBody2D);
        world.add(body, Velocity2D, { vx: 36_000 });
        for (let i = 0; i < 5; i++) {
          load(d, body);
          d.app.step();
        }
        return d.app.get(Physics2D).massOf(body).x;
      };
      const all = run((d) => {
        for (let cx = 0; cx < 8; cx++) d.chunks.put(d.owner, cx, 0);
      });
      // In front of the wall. At that speed it can be a few pixels deep in it for a moment.
      expect(all).toBeGreaterThan(1000);
      expect(all).toBeLessThan(1045);
      const swept = run((d, body) => {
        const { x, width } = d.app.get(Physics2D).sweptBounds(body);
        for (let cx = 0; cx < 8; cx++) {
          if (cx * CHUNK > x + width || (cx + 1) * CHUNK < x) d.chunks.remove(d.owner, cx, 0);
          else if (!d.chunks.isLoaded(d.owner, cx, 0)) d.chunks.put(d.owner, cx, 0);
        }
      });
      expect(swept).toBe(all);
      const around = run((d, body) => {
        const middle = Math.floor(d.app.get(Physics2D).massOf(body).x / CHUNK);
        for (const cx of [middle - 1, middle, middle + 1])
          if (cx >= 0) d.chunks.put(d.owner, cx, 0);
      });
      expect(around).toBeGreaterThan(1100);
    });

    test("a body on the ground has one contact per tag, also when chunks and shapes under it come and go", () => {
      const s = new Level(makeBackend());
      const row = (cx: number, tag: number, width: number) =>
        s.put(
          cx,
          ...Array.from({ length: 128 / width }, (_, i) =>
            block(cx * 128 + i * width, 0, cx * 128 + (i + 1) * width, 16, { tag }),
          ),
        );
      row(0, 0, 16);
      row(1, 0, 16);
      row(2, 7, 16);
      const e = s.body({ x: 20, y: -8.1 }, { ...circle(8), friction: 0 }, {}, { vx: 120 });
      s.app.stepN(60);
      expect(s.at(e).x).toBeCloseTo(140, 0);
      expect(s.log).toHaveLength(1);
      expect(s.log[0]).toMatchObject({ type: "begin", a: s.owner, b: e, tagA: 0, tagB: 0 });
      // The same ground in other pieces.
      row(1, 0, 32);
      s.app.stepN(30);
      expect(s.log).toHaveLength(1);
      s.app.stepN(40);
      expect(s.log.map((ev) => [ev.type, "tagA" in ev && ev.tagA])).toEqual([
        ["begin", 0],
        ["begin", 7],
        ["end", 0],
      ]);
      s.remove(2);
      s.app.stepN(2);
      expect(s.log).toHaveLength(4);
      expect(s.log[3]).toMatchObject({ type: "end", a: s.owner, b: e, tagA: 7 });
      s.app.stepN(20);
      expect(s.at(e).y).toBeGreaterThan(20);
    });

    test("what slides over the ground does not catch where shapes and chunks meet", () => {
      const loop = (left: number, right: number, top = 0) =>
        chain([left, top, right, top, right, 64, left, 64], { closed: true })[0]!;
      const floors: Record<string, readonly StaticShape2D[][]> = {
        boxes: [
          [0, 1, 2, 3].map((i) => block(i * 64, 0, i * 64 + 64, 16)),
          [4, 5, 6, 7].map((i) => block(i * 64, 0, i * 64 + 64, 64)),
        ],
        "chains that face each other": [[loop(0, 128), loop(128, 256)], [loop(256, 512)]],
        "corners that are a hair off": [
          [loop(0, 128.0001), loop(128, 256)],
          [loop(255.9999, 512, 1e-4)],
        ],
        "edges that are divided differently": [
          [block(0, 0, 256, 64)],
          [0, 1, 2, 3].map((i) => block(256, i * 16, 512, i * 16 + 16)),
        ],
        "boxes next to chains": [[block(0, 0, 128, 64), loop(128, 256)], [block(256, 0, 512, 64)]],
      };
      const oneWay = (chunk: readonly StaticShape2D[]) =>
        chunk.map((c) => ({ ...c, oneWay: true }));
      floors["one-way boxes"] = floors.boxes!.map(oneWay);
      const shapes = { box: box(8, 8), circle: circle(8), polygon: polygon([-8, 8, -5, -8, 8, 8]) };
      for (const [name, chunks] of Object.entries(floors)) {
        for (const [kind, shape] of Object.entries(shapes)) {
          const s = new Level(makeBackend());
          chunks.forEach((chunk, cx) => s.put(cx, ...chunk.map((c) => ({ ...c, friction: 0 }))));
          const e = s.body({ x: 20, y: -8.05 }, { ...shape, friction: 0 }, {}, { vx: 400 });
          let highest = 0;
          for (let i = 0; i < 60; i++) {
            s.app.step();
            highest = Math.min(highest, s.at(e).y);
          }
          const { vx, angular } = s.velocity(e);
          expect({ name, kind, vx: Math.round(vx), turns: Math.abs(angular) > 0.1 }).toEqual({
            name,
            kind,
            vx: 400,
            turns: false,
          });
          expect(highest).toBeGreaterThan(-8.6);
        }
      }
    });

    test("what lands where two one-way shapes meet is not pushed aside", () => {
      for (const x of [-3, -1, 2]) {
        const s = new Level(makeBackend());
        const ledge = { oneWay: true, friction: 0 };
        s.put(0, block(-200, 0, 0, 8, ledge));
        s.put(1, block(0, 0, 200, 8, ledge));
        const e = s.body({ x, y: -60 }, { ...circle(5), friction: 0 }, {}, { vy: 100 });
        s.app.stepN(60);
        expect(s.at(e).x).toBeCloseTo(x, 1);
        expect(s.at(e).y).toBeCloseTo(-5, 0);
      }
    });

    test("a ball that meets a corner of the ground head-on does not get into it", () => {
      type Build = (s: Level, left: StaticShape2D, right: StaticShape2D) => void;
      const builds: Record<string, Build> = {
        "one tag": (s, left, right) => s.put(0, left, right),
        "two tags": (s, left, right) => s.put(0, { ...left, tag: 1 }, { ...right, tag: 2 }),
        "two chunks": (s, left, right) => {
          s.put(0, left);
          s.put(1, right);
        },
        "ground and a collider": (s, left, right) => {
          s.put(0, left);
          s.fixed({ x: 0, y: 0 }, right);
        },
        "two colliders": (s, left, right) => {
          s.fixed({ x: 0, y: 0 }, left);
          s.fixed({ x: 0, y: 0 }, right);
        },
      };
      // The second is where a backend may divide the ground into pieces.
      const corners = [
        [40, 40],
        [64, 128],
      ] as const;
      for (const [name, build] of Object.entries(builds)) {
        for (const [cornerX, cornerY] of corners) {
          for (const side of ["above", "left"]) {
            for (const aside of [-0.3, 0, 0.3]) {
              /** From `along` the way of the ball and `across` it. */
              const at = (along: number, across: number) =>
                side === "above"
                  ? ([cornerX - across, cornerY + along] as const)
                  : ([cornerX + along, cornerY + across] as const);
              const s = new Level(makeBackend(), { gravityY: 0 });
              build(
                s,
                polygon([...at(0, 0), ...at(16, 0), ...at(16, 16)]),
                polygon([...at(0, 0), ...at(16, -16), ...at(16, 0)]),
              );
              const [x, y] = at(-30, aside);
              const [vx, vy] = side === "above" ? [0, 150] : [150, 0];
              const ball = s.body({ x, y }, circle(5), {}, { vx, vy });
              let deepest = -Infinity;
              for (let i = 0; i < 60; i++) {
                s.app.step();
                const { x: nowX, y: nowY } = s.at(ball);
                const [along, across] =
                  side === "above" ? [nowY - cornerY, nowX - x] : [nowX - cornerX, nowY - y];
                if (Math.abs(across) < 2) deepest = Math.max(deepest, along);
              }
              const isOutside = deepest < -4;
              expect({ name, cornerX, side, aside, isOutside }).toMatchObject({ isOutside: true });
            }
          }
        }
      }
    });

    test("sensors in the ground and sensors that meet it report each tag once", () => {
      const s = new Level(makeBackend(), { gravityY: 0 });
      const zones = [0, 1, 2, 3].map((i) =>
        block(100 + i * 10, -20, 110 + i * 10, 20, { isSensor: true, tag: 3 }),
      );
      s.put(0, ...zones, block(200, 20, 230, 40, { tag: 4 }), block(230, 20, 260, 40, { tag: 4 }));
      const e = s.body({ x: 0, y: 0 }, circle(5), {}, { vx: 240 });
      const eye = s.body(
        { x: 0, y: 30 },
        { ...circle(5), isSensor: true },
        { type: 1 },
        { vx: 240 },
      );
      s.app.stepN(90);
      expect(s.log).toHaveLength(4);
      const ground = { sensor: s.owner, other: e, sensorTag: 3, otherTag: 0 };
      expect(s.log[0]).toMatchObject({ type: "enter", ...ground });
      expect(s.log[0]!.nx).toBeCloseTo(-1);
      expect(s.log[1]).toMatchObject({ type: "exit", ...ground });
      const seen = { sensor: eye, other: s.owner, sensorTag: 0, otherTag: 4 };
      expect(s.log[2]).toMatchObject({ type: "enter", ...seen });
      expect(s.log[2]!.nx).toBeCloseTo(1);
      expect(s.log[3]).toMatchObject({ type: "exit", ...seen });
      expect(s.at(e).x).toBeCloseTo(360);
    });

    test("one-way shapes let bodies up and hold them, also on a peak, and a belt carries them", () => {
      const s = new Level(makeBackend());
      const roof = { ...polygon([-400, 0, -380, 18, -420, 18]), oneWay: true };
      const belt = block(200, 0, 900, 8, { velocityX: 60 });
      s.put(0, block(-100, 0, 100, 8, { oneWay: true }), belt, roof);
      const jumper = s.body({ x: 0, y: 40 }, box(6, 6), {}, { vy: -450 });
      const load = s.body({ x: 300, y: -10 }, box(8, 8));
      const ball = s.body({ x: -400, y: -30 }, { ...circle(5), friction: 5 }, {});
      s.app.stepN(30);
      expect(s.at(ball).y).toBeLessThan(-4);
      s.app.stepN(90);
      expect(s.at(jumper).y).toBeCloseTo(-6, 0);
      expect(s.velocity(load).vx).toBeCloseTo(60, 0);
    });

    test("a one-way shape is solid from its up side, which turns with it", () => {
      const s = new Level(makeBackend(), { gravityY: 0 });
      const wall = block(0, -50, 8, 50, { oneWay: true, upX: -1, upY: 0 });
      s.put(0, wall);
      const seen = (x1: number, y1: number, x2: number, y2: number) => {
        const hit = s.physics.raycast(x1, y1, x2, y2);
        // Without -0.
        return hit && [hit.x, hit.y, hit.nx, hit.ny].map((n) => Math.round(n) + 0);
      };
      expect(seen(-50, 10, 50, 10)).toEqual([0, 10, -1, 0]);
      expect(seen(50, 10, -50, 10)).toBeNull();
      const right = s.body({ x: -30, y: 0 }, circle(5), {}, { vx: 100 });
      const left = s.body({ x: 40, y: 30 }, circle(5), {}, { vx: -100 });
      s.app.stepN(60);
      expect(s.at(right).x).toBeCloseTo(-5, 0);
      expect(s.at(left).x).toBeCloseTo(-60, 0);
      // Its left side is below now.
      s.app.world.set(s.owner, Transform2D, { rotation: -Math.PI / 2 });
      expect(seen(10, 50, 10, -50)).toEqual([10, 0, 0, 1]);
      expect(seen(10, -50, 10, 50)).toBeNull();

      // So does that of a collider.
      const collider = s.fixed(
        { x: 200, y: 0, rotation: -Math.PI / 2 },
        { ...box(50, 4), oneWay: true },
      );
      expect(seen(150, 10, 250, 10)).toEqual([196, 10, -1, 0]);
      expect(seen(250, 10, 150, 10)).toBeNull();
      const ball = s.body({ x: 170, y: 0 }, circle(5), {}, { vx: 100 });
      const other = s.body({ x: 240, y: 30 }, circle(5), {}, { vx: -100 });
      s.app.stepN(40);
      expect(s.at(ball).x).toBeCloseTo(191, 0);
      expect(s.at(other).x).toBeLessThan(s.at(collider).x - 20);

      s.put(0, { ...wall, upX: -1, upY: -1 });
      expect(() => s.physics.raycast(0, 0, 1, 1)).toThrow("chunk 0, 0, shape 0");
    });

    test("the ground follows its owner, carries on under what rests on it, and goes with it", () => {
      const s = new Level(makeBackend());
      const { world } = s.app;
      s.put(0, block(-100, 0, 100, 16));
      const e = s.body({ x: 0, y: -8 }, box(8, 8));
      s.app.stepN(200);
      const { version } = s.ground;
      world.set(s.owner, Transform2D, { y: 50 });
      expect(s.physics.raycast(50, -100, 50, 200)!.y).toBeCloseTo(50);
      s.app.stepN(60);
      expect(s.at(e).y).toBeCloseTo(42, 0);
      const changed = changesOf(s.app, version);
      expect(changed).toHaveLength(1);
      expect(changed[0]!.y).toBeCloseTo(0);
      expect(changed[0]!.height).toBeCloseTo(66);
      world.destroyImmediate(s.owner);
      expect(s.physics.raycast(50, -100, 50, 200)).toBeNull();
      s.app.stepN(30);
      expect(s.at(e).y).toBeGreaterThan(60);
      expect(s.log.map((ev) => ev.type)).toEqual(["begin", "end", "begin", "end"]);
    });

    test("queries tell which shape it was, with one hit per tag", () => {
      const s = new Level(makeBackend());
      const spikes = block(100, 0, 110, 10, { tag: 2, layer: 4 });
      s.put(0, block(0, 0, 50, 10), block(50, 0, 100, 10), spikes);
      s.put(1, block(128, 0, 140, 10));
      const post = s.fixed({ x: 120, y: 5 }, box(2, 5));
      const hits = s.physics.raycastAll(-20, 5, 200, 5);
      expect(hits.map(({ entity, body, part }) => [entity, body, part?.tag])).toEqual([
        [s.owner, s.owner, 0],
        [s.owner, s.owner, 2],
        [post, post, undefined],
      ]);
      expect(hits[1]!.part).toEqual({ cx: 0, cy: 0, index: 2, tag: 2, shape: spikes });
      expect(s.physics.raycast(-20, 5, 200, 5, { layers: 4 })!.x).toBeCloseTo(100);
      expect(s.physics.raycast(-20, 5, 200, 5, { exclude: s.owner })!.entity).toBe(post);
      expect(s.physics.overlapAabb(0, 0, 200, 10)).toEqual([s.owner, post]);
      const [deepest] = s.physics.penetrations(circle(5), 20, -4, 0);
      expect(deepest).toMatchObject({ entity: s.owner, part: { index: 0 } });
      expect(deepest!.depth).toBeCloseTo(1);

      const outlines: unknown[] = [];
      s.ground.eachOutline({ x: 105, y: 0, width: 30, height: 5 }, (points, closed, shape) =>
        outlines.push([points, closed, shape.tag]),
      );
      expect(outlines).toEqual([
        [[100, 0, 110, 0, 110, 10, 100, 10], true, 2],
        [[128, 0, 140, 0, 140, 10, 128, 10], true, undefined],
      ]);
    });

    test("a character walks over the ground and is lifted onto a platform that caught it", () => {
      const s = new Level(makeBackend());
      s.put(0, ...[0, 1, 2, 3].map((i) => block(i * 32, 0, i * 32 + 32, 16)));
      s.put(1, block(128, 0, 300, 16, { tag: 5 }));
      const e = s.character(16, -9);
      s.walk(e, 60, 120);
      const state = () => s.app.world.get(e, CharacterController2D);
      expect(s.at(e).x).toBeCloseTo(136, 0);
      expect(state()).toMatchObject({
        grounded: true,
        ground: s.owner,
        groundTag: 5,
        onWall: false,
      });
      s.put(1, block(128, -3, 300, 16, { oneWay: true, oneWayMargin: 6 }));
      s.walk(e, 2, 0);
      expect(s.at(e).y).toBeCloseTo(-11.5, 1);
    });

    test("a belt carries a character up to a wall of the same owner and not through it", () => {
      const s = new Level(makeBackend());
      s.put(0, block(0, 0, 300, 16, { velocityX: 90 }), block(200, -60, 216, 0));
      const e = s.character(100, -9);
      s.walk(e, 30, 0);
      expect(s.at(e).x).toBeGreaterThan(140);
      expect(s.app.world.get(e, CharacterController2D).platformVx).toBeCloseTo(90);
      s.walk(e, 120, 0);
      expect(s.at(e).x).toBeCloseTo(191.5, 1);
      // Off the end of it, also when the wall of the same owner is right there.
      s.put(0, block(0, 0, 300, 16, { velocityX: 900 }), block(200, -60, 216, 0));
      s.walk(e, 1, 0);
      s.put(0, block(200, -60, 216, 0));
      s.walk(e, 1, 0);
      expect(s.at(e).x).toBeCloseTo(191.5, 1);
    });

    test("a chunk can have thousands of shapes, and an impossible one is named", () => {
      const s = new Level(makeBackend());
      const many = Array.from({ length: 5000 }, (_, i) => block(i * 4, 0, i * 4 + 4, 16));
      s.put(0, ...many);
      const e = s.body({ x: 19_980, y: -8 }, box(8, 8));
      s.app.stepN(30);
      expect(s.at(e).y).toBeCloseTo(-8, 0);
      const checkpoint = s.app.world.snapshot();
      s.put(0, ...many, { ...circle(-1) });
      expect(() => s.physics.raycast(0, 0, 1, 1)).toThrow(
        `static ground of entity ${s.owner}, chunk 0, 0, shape 5000`,
      );
      for (const wrong of [
        { friction: -0.1 },
        { restitution: -1 },
        // Too large for 32 bits.
        { friction: 1e39 },
        { restitution: 1e39 },
        { velocityX: 1e39 },
        { offsetX: 1e39 },
      ]) {
        s.put(0, block(0, 0, 10, 10), block(0, 0, 10, 10, wrong));
        expect(() => s.app.step()).toThrow(
          `static ground of entity ${s.owner}, chunk 0, 0, shape 1`,
        );
        s.app.world.restore(checkpoint);
      }
      s.put(0, ...Array<StaticShape2D>(65_536).fill(block(0, 0, 10, 10)));
      expect(() => s.app.step()).toThrow("chunk 0, 0: 65536 shapes, at most 65535");
      s.app.world.restore(checkpoint);
      s.put(0, ...many);
      s.app.stepN(30);
      expect(s.at(e).y).toBeCloseTo(-8, 0);
    });

    test("an owner without a place is refused, and one that moves with a body", () => {
      const s = new Level(makeBackend());
      const { world } = s.app;
      const chunks = s.ground.addSource({ shapesOf: () => [block(0, 0, 10, 10)] });
      const nowhere = world.spawn();
      expect(() => chunks.put(nowhere, 0, 0)).toThrow(`entity ${nowhere} has no Transform2D`);
      const child = world.spawn();
      addTransform(world, child);
      world.relate(child, ChildOf, s.owner);
      for (const owner of [s.owner, child]) {
        chunks.put(owner, 0, 0);
        s.app.step();
        world.add(s.owner, RigidBody2D, {});
        world.add(s.owner, Velocity2D, {});
        expect(() => s.app.step()).toThrow(`entity ${owner} owns static ground`);
        world.remove(s.owner, RigidBody2D);
        world.remove(s.owner, Velocity2D);
        chunks.remove(owner, 0, 0);
        s.app.step();
      }
    });

    test("an owner with a Collider2D of its own is refused, one on a child is not", () => {
      const s = new Level(makeBackend());
      const { world } = s.app;
      s.put(0, block(0, 0, 10, 10));
      s.app.step();
      world.add(s.owner, Collider2D, circle(5));
      const refused = `entity ${s.owner} owns static ground, so it cannot have a Collider2D`;
      expect(() => s.physics.raycast(0, 0, 1, 1)).toThrow(refused);
      expect(() => s.app.step()).toThrow(refused);
      world.remove(s.owner, Collider2D);
      const [child] = attachColliders(world, s.owner, [circle(5)]);
      world.set(child!, Transform2D, { x: 50 });
      s.app.step();
      expect(s.physics.raycast(50, -20, 50, 20)!.entity).toBe(child!);
    });
  });
}
