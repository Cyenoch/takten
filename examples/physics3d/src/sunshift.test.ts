import { expect, test } from "bun:test";
import { AudioMixer } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { createTestGame, type GameRun } from "@takten/build/testing";
import { Primitive3D } from "@takten/graphics3d";
import { NavAgent3D } from "@takten/navigation/spatial";
import { LiveInput } from "@takten/input";
import { actionsInput, hostGame, joinGame, MemoryNetwork, netPlugin } from "@takten/net";
import { CharacterMotor3D, PhysicsTransition3D, Physics3D } from "@takten/physics3d";
import {
  bytesToBase64,
  recordingFromBytes,
  ReplayCheckpoints,
  ReplayPlayer,
  replayPlugin,
} from "@takten/replay";
import { GlobalTransform3D, sampleTransform3D, Transform3D } from "@takten/transform";
import { UiApi, type InspectedNode } from "@takten/ui";
import { Effect } from "effect";

import { observeContacts, recordContacts } from "../scripts/events";
import { crossing, loading, play } from "../scripts/route";
import { actions, stick } from "./controls";
import { Delivery } from "./harbor";
import { Flare, part } from "./rules";

function phase(game: GameRun) {
  const { world } = game.app;
  return world.getField(part(world, "courier"), Delivery, "phase");
}

test("device replay identifies a missing event even when every World hash matches", async () => {
  const events: [number, string][] = [];
  const source = await createTestGame(import.meta.dir, { seed: 42 });
  let recording: string;
  try {
    recordContacts(source.app, (line) => events.push([source.stepIndex + 1, line]));
    source.step(26);
    recording = bytesToBase64(source.recording());
  } finally {
    await source.close();
  }
  expect(events.at(-1)?.[0]).toBe(26);
  events.push(events.at(-1)!);
  const { deviceReplay } = await import("../scripts/device");
  const replay = await createTestGame(import.meta.dir, {
    record: false,
    configure: deviceReplay(recording, events),
  });
  try {
    replay.step(25);
    expect(() => replay.step()).toThrow(
      new RegExp(`step 26: event ${events.length}, expected .*got none`),
    );
    expect(Reflect.get(globalThis, "sunshiftReport")).toMatchObject({ status: "failed", step: 26 });
  } finally {
    Reflect.deleteProperty(globalThis, "sunshiftReport");
    await replay.close();
  }
});

test("the first commit publishes the falling crate and its displayed hull follows the solved pose", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42 });
  try {
    const { app } = game;
    const { world, presentation } = app;
    const physics = app.get(Physics3D);
    const crate = part(world, "crate");
    const floor = part(world, "floor");
    const cast = () => physics.ray({ x: -6.6, y: 4, z: 0.3 }, { x: 0, y: -1, z: 0 }, 8);
    expect(physics.stepIndex).toBeUndefined();
    expect(cast).toThrow();
    const contacts: number[][] = [];
    app.onStepEvent(PhysicsTransition3D, ({ a, b, kind }) => {
      if (kind === "contactBegin") contacts.push([a, b]);
    });
    game.step();
    expect(physics.stepIndex).toBe(1);
    expect(cast().map((hit) => hit.body)).toEqual([crate, floor]);
    for (const steps of [12, 27]) {
      game.step(steps);
      const { alpha } = app.frame(0.25 * app.stepDt);
      const pose = sampleTransform3D(world, crate, alpha);
      const shown: number[] = [];
      presentation.query(Primitive3D, GlobalTransform3D).each((_, shape, transform) => {
        if (
          shape.kind === "box" &&
          Math.abs(transform.m03 - pose.m03) < 0.001 &&
          Math.abs(transform.m23 - pose.m23) < 0.001
        ) {
          shown.push(transform.m13);
        }
      });
      expect(shown).toContainEqual(expect.closeTo(pose.m13, 4));
    }
    expect(contacts).toContainEqual([crate, floor].sort((a, b) => a - b));
    expect(world.getField(crate, Transform3D, "y")).toBeCloseTo(0.57, 2);
  } finally {
    await game.close();
  }
});

test("raw input wins through the pressure switch, motor, slope, lift, jump and a CCD impact", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42 });
  try {
    const { app } = game;
    const { world } = app;
    const physics = app.get(Physics3D);
    const events = observeContacts(app);
    const player = part(world, "courier");
    const pos = (name: string) => world.get(part(world, name), Transform3D);
    const switches: number[][] = [];
    const targets: number[] = [];
    app.onStepEvent(PhysicsTransition3D, ({ a, b, kind }) => {
      if (kind === "sensorEnter") switches.push([a, b]);
      if (kind !== "contactBegin") return;
      if (world.has(a, Flare)) targets.push(b);
      if (world.has(b, Flare)) targets.push(a);
    });
    let atGate = 0;
    play(game, () => {
      game.frame();
      const motion = physics.character(player)!;
      switch (game.stepIndex) {
        case 90:
          expect(switches).toContainEqual(
            [part(world, "crate"), part(world, "plate")].sort((a, b) => a - b),
          );
          expect(phase(game)).toBe("boarding");
          break;
        case 125:
          atGate = events.length;
          expect(pos("gate").qy).toBeCloseTo(Math.SQRT1_2, 2);
          break;
        case 220:
          expect(world.get(player, CharacterMotor3D).heading).toBeCloseTo(Math.PI / 2);
          expect(pos("courier").qy).toBe(0);
          expect(motion.support).toBe(part(world, "ramp"));
          expect(pos("courier").y).toBeGreaterThan(1);
          break;
        case 290:
          expect(motion.support).toBe(part(world, "lift"));
          expect(motion.carry.y).toBeGreaterThan(0);
          break;
        case 360:
          expect(motion.grounded).toBe(false);
          expect(pos("courier").y).toBeGreaterThan(4.7);
          break;
        case 406:
          expect(motion.support).toBe(part(world, "roof"));
          expect(phase(game)).toBe("aiming");
          break;
      }
    });
    expect(targets).toContain(part(world, "beacon"));
    expect(phase(game)).toBe("lit");
    const recording = recordingFromBytes(game.recording());
    const expectedEvents = events.slice();
    const final = game.stateHash;
    game.goTo(125);
    const restored = game.stateHash;
    const restoredPairs = structuredClone(physics.pairs());
    expect(physics.stepIndex).toBe(125);
    expect(physics.pairs().some((pair) => pair.sensor)).toBe(true);
    const resumed = observeContacts(app);
    play(game, () => game.step(), crossing);
    expect(game.stateHash).toBe(final);
    expect(resumed).toEqual(expectedEvents.slice(atGate));
    const { configure, inputs } = await import("./main");
    for (const display of [true, false]) {
      const other = await createTestGame(import.meta.dir, {
        seed: recording.seed,
        viewport: { width: 390, height: 844 },
        record: false,
        configure: (options, start) =>
          Effect.map(configure(options, start, display), (b) => b.use(replayPlugin)),
      });
      try {
        const app = other.app;
        const observed = observeContacts(app);
        const { contentHash, codeHash } = recording;
        const replay = new ReplayPlayer(app, recording, {
          inputs,
          contentHash,
          codeHash,
          strictInputs: true,
          checkpoints: new ReplayCheckpoints(),
        });
        try {
          while (replay.position < 125) replay.step();
          app.setExecutionPhase("paused_idle");
          const hash = other.stateHash;
          app.frame(20 * app.stepDt);
          expect(other.stateHash).toBe(hash);
          app.setExecutionPhase("stepping_once");
          replay.step();
          app.notifyTimelineSeek(1);
          app.frame(app.stepDt);
          expect(replay.position).toBe(126);
          app.setExecutionPhase("playing");
          while (replay.step()) {
            if (display && replay.position % 3 === 0) app.frame(0);
          }
          expect(replay.divergence).toBeNull();
          expect(observed).toEqual(expectedEvents);
          expect(other.stateHash).toBe(final);
          replay.seek(125);
          expect(other.stateHash).toBe(restored);
          expect(app.get(Physics3D).pairs()).toEqual(restoredPairs);
          expect(replay.run({ stopAtDivergence: true })).toBeNull();
          expect(other.stateHash).toBe(final);
          expect(phase(other)).toBe("lit");
        } finally {
          replay.dispose();
        }
      } finally {
        await other.close();
      }
    }
  } finally {
    await game.close();
  }
});

test("a locked gate stops the courier and a fall returns them to the pier", async () => {
  const game = await createTestGame(import.meta.dir, { record: false });
  try {
    const { world } = game.app;
    const pos = () => world.get(part(world, "courier"), Transform3D);
    const key = (code: string, down: boolean) =>
      game.platform.input.emit({ type: down ? "keydown" : "keyup", code });
    key("KeyD", true);
    game.step(90);
    expect(pos().x).toBeCloseTo(-3.465, 1);
    key("KeyD", false);
    key("KeyS", true);
    game.step(20);
    key("KeyS", false);
    game.step(60);
    expect(pos().x).toBeCloseTo(-6.6, 1);
    expect(pos().y).toBeCloseTo(0.715, 2);
    expect(phase(game)).toBe("loading");
  } finally {
    await game.close();
  }
});

test("the left stick and face buttons finish a delivery without keyboard events", async () => {
  const game = await createTestGame(import.meta.dir, { record: false });
  try {
    const pad = (x: number, y: number, steps: number, pressed?: number) => {
      const buttons = Array.from({ length: 16 }, (_, i) => ({
        pressed: pressed === i,
        value: Number(pressed === i),
      }));
      game.platform.input.setGamepads([{ index: 0, axes: [x, y, 0, 0], buttons }]);
      game.frame(steps);
    };
    pad(0, 0, 40);
    pad(0, -1, 50);
    pad(0, 0, 35);
    pad(1, 0, 132);
    pad(0, 0, 90);
    pad(1, 0, 37, 0);
    pad(0, 0, 22);
    pad(0, 0, 22, 2);
    expect(phase(game)).toBe("lit");
    pad(0, 0, 4, 9);
    expect(phase(game)).toBe("loading");
  } finally {
    await game.close();
  }
});

function nodes(node: InspectedNode): InspectedNode[] {
  return [node, ...node.children.flatMap(nodes)];
}

test("touch steering can hold right against the tower, jump, fire and restart on a phone", async () => {
  const game = await createTestGame(import.meta.dir, {
    viewport: {
      width: 844,
      height: 390,
      safeArea: { top: 0, left: 47, right: 47, bottom: 21 },
      occluded: [{ x: 746, y: 12, width: 88, height: 32 }],
    },
  });
  try {
    const { app, platform } = game;
    const ui = app.get(UiApi);
    const touch = (
      type: "pointerdown" | "pointermove" | "pointerup",
      id: number,
      x: number,
      y: number,
    ) =>
      platform.input.emit({
        type,
        id,
        pointerType: "touch",
        x,
        y,
        buttons: type === "pointerup" ? 0 : 1,
      });
    const button = (name: string) => nodes(ui.inspect()).find((node) => node.label === name)!.rect;
    function tap(name: string) {
      const rect = button(name);
      const scale = ui.viewport.peek().scale;
      const x = (rect.x + rect.width / 2) * scale,
        y = (rect.y + rect.height / 2) * scale;
      touch("pointerdown", 2, x, y);
      game.frame();
      touch("pointerup", 2, x, y);
      game.frame();
    }
    game.frame(40);
    const restart = button("Restart");
    expect((restart.x + restart.width) * ui.viewport.peek().scale).toBeLessThan(746);
    const { base, radius } = app.get(LiveInput).joystick(stick);
    touch("pointerdown", 1, base.x, base.y);
    touch("pointermove", 1, base.x, base.y - radius * 1.2);
    game.frame(80);
    expect(phase(game)).toBe("boarding");
    touch("pointermove", 1, base.x + radius * 1.2, base.y);
    game.frame(230);
    expect(phase(game)).toBe("riding");
    tap("Jump");
    expect(app.world.getField(part(app.world, "courier"), CharacterMotor3D, "vy")).toBeGreaterThan(
      5,
    );
    game.frame(36);
    touch("pointerup", 1, base.x + radius, base.y);
    game.frame(15);
    expect(phase(game)).toBe("aiming");
    tap("Fire");
    game.frame(22);
    expect(phase(game)).toBe("lit");
    tap("Play again");
    game.frame(4);
    expect(phase(game)).toBe("loading");
  } finally {
    await game.close();
  }
});

test("a spectator joining on the active plate sees the same contacts and every later checkpoint", async () => {
  const open = () =>
    createTestGame(import.meta.dir, {
      seed: 42,
      record: false,
      configure: (options, start) =>
        Effect.flatMap(
          Effect.promise(() => import("./main")),
          ({ configure }) =>
            Effect.map(configure(options, start, false), (builder) =>
              builder.use(
                netPlugin({
                  mode: "rollback",
                  seats: 1,
                  input: actionsInput(actions),
                  version: "sunshift-motor-v1",
                  checkpointEvery: 1,
                }),
              ),
            ),
        ),
    });
  const host = await open();
  try {
    const guest = await open();
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const network = new MemoryNetwork();
            const clock = { now: () => network.now };
            const server = yield* hostGame(host.app, {
              transport: network.host(),
              clock,
              inputDelay: 0,
            });
            const mismatches: number[] = [];
            server.onEvent((e) => {
              if (e.type === "desync") mismatches.push(e.desync.step);
            });
            const hashes = new Map<number, number>();
            host.app.onAfterStep(() => hashes.set(host.stepIndex, host.stateHash));
            const advance = () => {
              network.advance(1000 / 60);
              host.frame();
              guest.frame();
            };
            host.platform.input.emit({ type: "keydown", code: "KeyP" });
            play(
              host,
              () => {
                network.advance(1000 / 60);
                host.frame();
              },
              loading,
            );
            host.platform.input.emit({ type: "keyup", code: "KeyP" });
            expect(host.entities(NavAgent3D)).toHaveLength(32);
            const events = observeContacts(host.app);
            expect(phase(host)).toBe("boarding");
            expect(
              host.app
                .get(Physics3D)
                .pairs()
                .some((pair) => pair.sensor),
            ).toBe(true);
            const joined = yield* joinGame(guest.app, {
              spectator: true,
              transport: network.join(),
              clock,
            });
            joined.onEvent((e) => {
              if (e.type === "desync") mismatches.push(e.desync.step);
            });
            const watched = observeContacts(guest.app);
            const checks = new Map<number, number>();
            guest.app.onAfterStep(() => checks.set(guest.stepIndex, guest.stateHash));
            for (let i = 0; i < 120 && joined.status === "joining"; i++) advance();
            expect(joined.status).toBe("watching");
            expect(guest.entities(NavAgent3D)).toHaveLength(32);
            expect(
              guest.app
                .get(Physics3D)
                .pairs()
                .some((pair) => pair.sensor),
            ).toBe(true);
            play(host, advance, crossing);
            for (let i = 0; i < 30; i++) advance();
            expect(mismatches).toEqual([]);
            expect(phase(host)).toBe("lit");
            expect(phase(guest)).toBe("lit");
            expect(checks.size).toBeGreaterThan(300);
            for (const [step, hash] of checks) expect(hash).toBe(hashes.get(step)!);
            expect(watched).toEqual(events);
          }),
        ),
      );
    } finally {
      await guest.close();
    }
  } finally {
    await host.close();
  }
}, 15000);

test("the harbor lift keeps one voice through the gate and beacon corrections preserve gameplay", async () => {
  const results = [];
  for (const display of [true, false]) {
    const trace = silentAudio({ maxCalls: 2048 });
    const game = await createTestGame(import.meta.dir, {
      seed: 42,
      configure: (options, start) =>
        Effect.flatMap(
          Effect.promise(() => import("./main")),
          ({ configure }) => configure(options, start, display, trace),
        ),
    });
    try {
      const { app } = game;
      const { world } = app;
      const mixer = app.get(AudioMixer);
      const lift = part(world, "lift");
      const gate = part(world, "gate");
      app.frame(0);
      expect(mixer.inspectSources()[0]?.obstruction.status).toBe("uncommitted");
      const routeEvidence: {
        step: number;
        status: string;
        obstacle?: number;
        y: number;
        hash: number;
      }[] = [];
      let before: Uint8Array | undefined;
      play(game, () => {
        game.frame();
        if (game.stepIndex === 406) before = world.snapshot();
        if ([10, 125, 290, 345, 406].includes(game.stepIndex)) {
          const [sample] = mixer.inspectSources();
          const pose = sampleTransform3D(world, lift, 0);
          expect(sample).toMatchObject({
            entity: lift,
            disposition: "playing",
            at: { x: pose.m03, y: pose.m13, z: pose.m23 },
          });
          routeEvidence.push({
            step: game.stepIndex,
            status: sample!.obstruction.status,
            obstacle: sample!.obstruction.obstacle,
            y: sample!.at.y,
            hash: game.stateHash,
          });
        }
      });
      expect(routeEvidence[0]?.obstacle).toBe(gate);
      expect(routeEvidence.some((entry) => entry.status === "clear")).toBe(true);
      expect(trace.played()).toEqual(["lift.wav", "beacon.wav"]);
      const hash = game.stateHash;
      world.restore(before!);
      play(game, () => game.frame(), crossing.slice(-2));
      expect(game.stateHash).toBe(hash);
      expect(trace.played()).toEqual(["lift.wav", "beacon.wav"]);
      results.push({ routeEvidence, hash, played: trace.played() });
    } finally {
      await game.close();
    }
    expect(trace.calls.filter((c) => c.type === "stop")).toHaveLength(1);
  }
  expect(results[0]).toEqual(results[1]);
});
