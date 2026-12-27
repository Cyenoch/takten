import { expect, test } from "bun:test";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { xxHash32Words } from "@takten/ecs";
import {
  blockInput,
  hostGame,
  joinGame,
  MemoryNetwork,
  netPlugin,
  onFinalEvent,
} from "@takten/net";
import {
  Collider3D,
  PhysicsTransition3D,
  Physics3DSettings,
  Joint3D,
  JointBodyA3D,
  JointBodyB3D,
  Physics3D,
  RigidBody3D,
  Velocity3D,
  geometryCatalog3D,
  physics3dPlugin,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { ReplayPlayer, createRecorder, packState } from "@takten/replay";
import { captureWorld, restoreWorld } from "@takten/save";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { Base64 } from "effect/encoding";
import { requests } from "./requests";
import { rapierPhysics3d } from "./index";

const platform = headlessPlatform({ readFile: (path) => Bun.file(path).bytes() });
const pose = { x: 0, y: 0, z: 0 };
const recording = { inputs: [], codeHash: "physics", contentHash: "stage" };
function imageOffset(bytes: Uint8Array) {
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const magic = words.indexOf(0x33504406);
  expect(magic).toBeGreaterThan(0);
  return (magic - 1) * 4; // Checksum precedes the format marker.
}

function stage(app: App, count: number) {
  const { world } = app;
  const floor = world.spawn();
  addTransform3D(world, floor, { y: -0.5 });
  world.add(floor, RigidBody3D, { type: "fixed" });
  world.add(floor, Collider3D, { hx: 24, hz: 24 });
  for (let i = 0; i < count; i++) {
    const e = world.spawn();
    addTransform3D(world, e, { x: i % 10, y: 1 + 0.05 * i, z: Math.floor(i / 10) });
    world.add(e, RigidBody3D);
    world.add(e, Collider3D, { shape: "sphere", radius: 0.35 });
  }
  const rotor = world.spawn();
  addTransform3D(world, rotor, { x: -2, y: 1 });
  world.add(rotor, RigidBody3D);
  world.add(rotor, Collider3D);
  const joint = world.spawn();
  world.add(joint, Joint3D, {
    type: "revolute",
    ax: -2,
    ay: 1.5,
    motor: true,
    damping: 2,
    targetVelocity: 2,
    maxForce: 10,
  });
  world.relate(joint, JointBodyA3D, floor);
  world.relate(joint, JointBodyB3D, rotor);
  return rotor;
}
function recorded(imageBytes = 1048576, width = 2) {
  const geometry = geometryCatalog3D([
    {
      name: "hill",
      kind: "heightfield",
      rows: 1,
      columns: 1,
      width,
      depth: 1,
      heights: [0, 1, 0, 1],
    },
  ]);
  const recorder = createRecorder(recording);
  const builder = createApp({ maxEntities: 32, rollback: true, deterministic: true })
    .use(transformPlugin)
    .use(physics3dPlugin({ backend: rapierPhysics3d({ imageBytes }), geometry }))
    .use(recorder.plugin);
  return Effect.map(buildApp(builder), (app) => ({ app, recorder }));
}
test("a failed velocity initializer cannot become a saved recovery point", () =>
  runTest(
    Effect.gen(function* () {
      const { app } = yield* recorded();
      const { world } = app;
      stage(app, 1);
      const good = captureWorld(world);
      let first = true;
      world.observe(Velocity3D, {
        onAdd: () => {
          if (first) {
            first = false;
            throw new Error("velocity setup failed");
          }
        },
      });
      expect(() => app.step()).toThrow("velocity setup failed");
      expect(() => captureWorld(world)).toThrow(/faulted/);
      restoreWorld(world, good);
      app.step();
      expect(app.get(Physics3D).stepIndex).toBe(1);
    }),
    platform,
  ));

test("save and replay restore loaded motors with a pending impulse in fresh and previously used Apps", () =>
  runTest(
    Effect.gen(function* () {
      const original = yield* recorded();
      const { app } = original;
      const rotor = stage(app, 3);
      app.stepN(200);
      const p = app.get(Physics3D);
      p.impulse(rotor, { ...pose, x: 0.3 }, { x: -2, y: 1, z: 0.2 });
      const save = captureWorld(app.world);
      const active = p.pairs();
      const checkpoint = app.world.snapshot();
      app.world.restore(checkpoint);
      const hashes = Array.from({ length: 120 }, () => {
        app.step();
        return app.world.stateHash();
      });
      for (const used of [false, true]) {
        const target = (yield* recorded()).app;
        if (used) {
          stage(target, 1);
          target.stepN(5);
        }
        restoreWorld(target.world, save);
        expect(target.get(Physics3D).pairs()).toEqual(active);
        expect(
          Array.from({ length: 120 }, () => {
            target.step();
            return target.world.stateHash();
          }),
        ).toEqual(hashes);
      }
      const track = original.recorder.recording();
      const fresh = (yield* recorded()).app;
      const bad = checkpoint.slice();
      const jointCount = imageOffset(bad) + 24;
      bad[jointCount] = bad[jointCount]! ^ 1;
      const before = fresh.world.stateHash();
      expect(
        () => new ReplayPlayer(fresh, { ...track, state: packState(bad) }, recording),
      ).toThrow();
      expect(fresh.world.stateHash()).toBe(before);
      const player = new ReplayPlayer(fresh, track, recording);
      expect(player.run()).toBeNull();
      player.seek(track.firstStep);
      expect(fresh.get(Physics3D).stepIndex).toBe(track.firstStep);
      expect(fresh.get(Physics3D).pairs()).toEqual(active);
      expect(player.run()).toBeNull();
      player.dispose();
      for (const changed of [yield* recorded(2 ** 21), yield* recorded(1048576, 3)]) {
        const world = changed.app.world;
        const hash = world.stateHash();
        expect(() => restoreWorld(world, save)).toThrow();
        expect(() => new ReplayPlayer(changed.app, track, recording)).toThrow();
        expect(world.stateHash()).toBe(hash);
      }
    }),
    platform,
  ));

test("the authoritative room freezes after the first step of a slow frame", () =>
  runTest(
    Effect.gen(function* () {
      const network = new MemoryNetwork();
      const input = blockInput({ name: "room", seats: 2, byteLength: 1, sample: () => {} });
      const app = yield* buildApp(
        createApp({ maxEntities: 12, rollback: true, deterministic: true })
          .use(transformPlugin)
          .use(physics3dPlugin({ backend: rapierPhysics3d() }))
          .use(netPlugin({ mode: "rollback", seats: 2, input, version: "room" })),
      );
      const p = app.get(Physics3D);
      const body = stage(app, 0);
      let running = true;
      yield* hostGame(app, {
        transport: network.host(),
        clock: { now: () => network.now },
        canStart: () => running,
      });
      const stop = app.onAfterStep(() => {
        running = false;
      });
      app.frame(0.1);
      expect(p.stepIndex).toBe(1);
      const hash = app.world.stateHash();
      app.frame(0.1);
      expect(app.world.stateHash()).toBe(hash);
      expect(p.stepIndex).toBe(1);
      stop();
      running = true;
      p.impulse(body, { ...pose, x: 1 });
      app.frame(app.stepDt);
      expect(p.stepIndex).toBe(2);
    }),
    platform,
  ));

test("late join with a multi-message solver state and reordered inputs presents each confirmed hit once", () =>
  runTest(
    Effect.gen(function* () {
      const network = new MemoryNetwork({
        latency: 55,
        jitter: 35,
        loss: 0.1,
        reorder: 0.1,
        duplicate: 0.05,
        seed: 3,
      });
      const clock = { now: () => network.now };
      function machine(seed: number) {
        const input = blockInput({
          name: "push",
          seats: 2,
          byteLength: 1,
          sample: (_app, step, out) => {
            out[0] = (step + seed) % 13;
          },
        });
        const builder = createApp({ maxEntities: 96, rollback: true, deterministic: true })
          .use(transformPlugin)
          .use(physics3dPlugin({ backend: rapierPhysics3d() }))
          .use(
            netPlugin({
              mode: "rollback",
              seats: 2,
              input,
              version: "stage",
              maxPrediction: 8,
              checkpointEvery: 10,
            }),
          );
        builder.system("update", "push", (app) => {
          const p = app.get(Physics3D);
          const rotor = stage(app, 50);
          return () => {
            const v = input.read(app, 1)[0]!;
            if (v === 5) p.impulse(rotor, { ...pose, x: 0.08 }, { x: -2, y: 1, z: 0.3 });
          };
        });
        return Effect.map(buildApp(builder), (app) => {
          const hashes = new Map<number, number>();
          const hits: string[] = [];
          app.onAfterStep(() => hashes.set(app.stepIndex, app.world.stateHash()));
          onFinalEvent(app, PhysicsTransition3D, (ev, step) =>
            hits.push(`${step}/${ev.subdivision}/${ev.kind}/${ev.a}/${ev.b}`),
          );
          return { app, hashes, hits };
        });
      }
      const host = yield* machine(1);
      const server = yield* hostGame(host.app, { transport: network.host(), clock });
      for (let i = 0; i < 10; i++) {
        network.advance(1000 / 60);
        host.app.frame(1 / 60);
      }
      expect(host.app.world.snapshotByteLength).toBeGreaterThan(65536);
      const guest = yield* machine(7);
      const client = yield* joinGame(guest.app, { transport: network.join(), clock });
      for (let i = 0; i < 270; i++) {
        network.advance(1000 / 120);
        host.app.frame(1 / 60);
        network.advance(1000 / 120);
        guest.app.frame((i % 2 ? 1.2 : 0.8) / 60);
      }
      const until = Math.min(server.finalStep, client.finalStep) - 30;
      expect(until).toBeGreaterThan(120);
      expect(guest.app.world.restoreCount).toBeGreaterThan(1);
      for (let i = until - 60; i < until; i++) {
        expect(host.hashes.get(i)).toBeDefined();
        expect(guest.hashes.get(i)).toBe(host.hashes.get(i)!);
      }
      const before = (hit: string) => Number(hit.split("/")[0]) < until;
      expect(guest.hits.length).toBeGreaterThan(0);
      expect(guest.hits.filter(before)).toEqual(host.hits.filter(before));
      expect(new Set(guest.hits).size).toBe(guest.hits.length);
    }),
    platform,
  ));

test("invalid native data, lifetime maps and pending commands fail before replacing the live save", () =>
  runTest(
    Effect.gen(function* () {
      const { app } = yield* recorded();
      const { world } = app;
      const id = stage(app, 1);
      app.stepN(120);
      const physics = app.get(Physics3D);
      physics.impulse(id, { x: 0.5, y: 0, z: 0 });
      const good = world.snapshot();
      const hash = world.stateHash();
      const before = physics.debug();
      const generation = world.restoreCount;
      const at = imageOffset(good);
      for (const [field, value, failure] of [
        [1, 0x33504401, /image version v6.*Regenerate/],
        [1, 0x33504404, /image version v6.*Regenerate/],
        [1, 0x33504405, /image version v6.*Regenerate/],
        [3, 0xffffffff, /record lengths/],
        [7, 0xffffffff, /record lengths/],
        [3, 4, /Rapier rejected/],
        ["padding", 0xab, /solver padding/],
        [8, 0, /handle mapping/],
        ["request", 255, /invalid request/],
      ] as const) {
        const bytes = good.slice();
        if (field === "request") {
          const command = world.readRawResource(requests);
          const offset = Buffer.from(bytes).indexOf(command);
          expect(offset).toBeGreaterThan(at);
          bytes[offset + 4] = value;
        } else {
          const words = new Uint32Array(bytes.buffer, at, physics.stats().imageBytes / 4);
          if (field === "padding") {
            // This snapshot ends with contact pairs and has no character records.
            expect(words[3]! % 4).not.toBe(0);
            const lastSolverWord = words.length - words[7]! * 12 - 1;
            bytes[at + lastSolverWord * 4] = value;
          } else {
            words[field] = value;
          }
          words[0] = xxHash32Words(words.subarray(1));
        }
        // One literal run in the save format, with no zero run.
        const prefix = [];
        let count = bytes.length;
        while (count >= 128) {
          prefix.push(128 | (count & 127));
          count >>>= 7;
        }
        prefix.push(count);
        const packed = new Uint8Array(prefix.length + bytes.length + 1);
        packed.set(prefix);
        packed.set(bytes, prefix.length);
        const save = { ...captureWorld(world), bytes: Base64.encode(packed) };
        expect(() => restoreWorld(world, save)).toThrow(failure);
        expect(world.restoreCount).toBe(generation);
        expect(world.stateHash()).toBe(hash);
        expect(physics.debug()).toEqual(before);
      }
      app.stepN(20);
      const expected = world.stateHash();
      world.restore(good);
      app.stepN(20);
      expect(world.stateHash()).toBe(expected);
    }),
    platform,
  ));

test("net refuses incompatible capacities and geometry before replacing a running client", () =>
  runTest(
    Effect.gen(function* () {
      const network = new MemoryNetwork();
      const clock = { now: () => network.now };
      function participant(imageBytes: number, width: number) {
        const geometry = geometryCatalog3D([
          {
            name: "floor",
            kind: "heightfield",
            width,
            depth: 1,
            rows: 1,
            columns: 1,
            heights: [0, 1, 0, 1],
          },
        ]);
        const input = blockInput({ name: "room", seats: 2, byteLength: 1, sample: () => {} });
        return buildApp(
          createApp({ maxEntities: 16, rollback: true, deterministic: true })
            .use(transformPlugin)
            .use(physics3dPlugin({ backend: rapierPhysics3d({ imageBytes }), geometry }))
            .use(netPlugin({ mode: "rollback", seats: 2, input, version: "room" })),
        );
      }
      const host = yield* participant(1048576, 1);
      stage(host, 1);
      yield* hostGame(host, { transport: network.host(), clock });
      for (const guest of [yield* participant(2097152, 1), yield* participant(1048576, 2)]) {
        stage(guest, 2);
        guest.stepN(8);
        const before = guest.get(Physics3D).debug();
        const client = yield* joinGame(guest, { transport: network.join(), clock });
        for (let i = 0; i < 12; i++) {
          network.advance(1000 / 60);
          host.frame(1 / 60);
          guest.frame(1 / 60);
        }
        expect(client.reason).toContain("another version");
        expect(guest.world.restoreCount).toBe(0);
        expect(guest.get(Physics3D).debug()).toEqual(before);
      }
    }),
    platform,
  ));

test("two sensor crossings in one tick keep their order in gameplay and confirmed delivery", () =>
  runTest(
    Effect.gen(function* () {
      const input = blockInput({ name: "room", seats: 2, byteLength: 1, sample: () => {} });
      const app = yield* buildApp(
        createApp({ maxEntities: 16, deterministic: true, rollback: true })
          .use(transformPlugin)
          .use(physics3dPlugin({ backend: rapierPhysics3d() }))
          .use(netPlugin({ mode: "rollback", seats: 2, input, version: "room" })),
      );
      const { world } = app;
      world.resource(Physics3DSettings).substeps = 16;
      for (const x of [-1, 1]) {
        const id = world.spawn();
        addTransform3D(world, id, { x });
        world.add(id, RigidBody3D, { type: "fixed" });
        world.add(id, Collider3D, { sensor: true, hx: 0.2 });
      }
      const id = world.spawn();
      addTransform3D(world, id, { x: -2 });
      world.add(id, RigidBody3D, { type: "kinematic" });
      world.add(id, Collider3D, { shape: "sphere", radius: 0.1 });
      const seen: string[] = [];
      const confirmed: string[] = [];
      app.onStepEvent(PhysicsTransition3D, (ev) => seen.push(ev.kind + "/" + ev.subdivision));
      onFinalEvent(app, PhysicsTransition3D, (ev) =>
        confirmed.push(ev.kind + "/" + ev.subdivision),
      );
      app.step();
      app.get(Physics3D).target(id, { ...pose, x: 2 });
      app.step();
      app.frame(0);
      expect(seen).toEqual(["sensorEnter/3", "sensorExit/6", "sensorEnter/11", "sensorExit/14"]);
      expect(confirmed).toEqual(seen);
    }),
    platform,
  ));
