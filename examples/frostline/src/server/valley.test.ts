import { detAtan2, detHypot } from "@takten/math";
import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { buildApp, createApp } from "@takten/core";
import { joinWorld, MemoryNetwork } from "@takten/net";
import { createRoomManager } from "@takten/server";
import { createInMemoryRoomTransport } from "@takten/server/testing";
import { Effect, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { checkRecordingCompatible, createRecorder, ReplayPlayer } from "@takten/replay";
import { headlessPlatform } from "@takten/platform/headless";
import { Networked } from "@takten/net";
import { Transform3D } from "@takten/transform";
import { Motion, buttons } from "../royale/control";
import { Match, Member } from "../royale/match";

test("Valley peers launch, loot, sprint, shoot and settle with identical replay decisions and hashes", async () => {
  const game = await createTestGame(import.meta.dir, { record: false });
  await game.close();
  const { valleyRooms, replayConfig } = await import("./valley");
  const { Inventory, Weapon } = await import("../royale/items");
  const { Outcome, Damage } = await import("../royale/events");
  const { network, ordersWire, Body, combatCue, stepCue, hitCue } =
    await import("../royale/network");
  await Effect.runPromise(
    Effect.gen(function* () {
      const transport = createInMemoryRoomTransport(new MemoryNetwork({ lossy: false }));
      const recorder = createRecorder(replayConfig);
      const options = yield* valleyRooms(
        Redacted.make(crypto.randomUUID()),
        undefined,
        undefined,
        recorder,
      );
      const manager = yield* createRoomManager({ ...options, transportFactory: () => transport });
      const room = yield* manager.createRoom({
        roomId: "valley",
        ownerId: "host",
        seed: 42,
        start: "ready",
        minimumPlayers: 2,
      });
      const { host, roomId, app } = room;
      yield* Effect.addFinalizer(() => manager.closeRoom(roomId).pipe(Effect.orDie, Effect.asVoid));
      const connect = Effect.fnUntraced(function* (playerId: string) {
        const { token } = yield* manager.issueJoinTicket({ roomId, playerId });
        const result = manager.acceptWsUpgrade(roomId, token);
        if (!result.ok) throw result.error;
        const local = yield* buildApp(
          createApp({ stepRate: 60, deterministic: false, rollback: false }).use(network.plugin),
        );
        const session = joinWorld(local, {
          roomId,
          clock: room.platform.clock,
          transport: transport.prepareClient(result.auth).client,
        });
        const heard: string[] = [];
        session.onMessage(combatCue, (cue) => heard.push(cue.kind));
        session.onMessage(stepCue, () => heard.push("step"));
        session.onMessage(hitCue, () => heard.push("hit"));
        return { local, view: network.bindClient(session), heard };
      });
      function decisions(target: typeof app) {
        const log: unknown[] = [];
        target.onStepEvent(Outcome, (event) => log.push({ ...event }));
        target.onStepEvent(Damage, (event) => log.push({ ...event }));
        return log;
      }
      const live = decisions(app);
      const a = yield* connect("a"),
        b = yield* connect("b");
      const pump = () => {
        transport.network.advance(0);
        host.pumpPrediction();
        transport.network.advance(0);
        a.local.frame(0);
        b.local.frame(0);
        transport.network.advance(0);
      };
      pump();
      pump();
      yield* manager.startRoom(roomId, "host");
      yield* TestClock.adjust(17);
      pump();
      pump();
      expect(app.world.getField(app.world.query(Match).first(), Match, "phase")).toBe("carrier");
      expect(app.world.getField(host.entity(1)!, Member, "seat")).toBe(1);
      expect(a.view.state()?.slot).toBe(0);
      expect(b.view.state()?.slot).toBe(1);
      const command = ordersWire.substitute();
      expect(a.view.submit(command, 0).inputSeq).toBe(1);
      expect(b.view.submit(command, 0).inputSeq).toBe(1);
      const id = host.entity(1)!;
      const world = app.world;
      const enemy = host.entity(2)!;
      let offered = false;
      let picked = false,
        sprint = false,
        fire = false;
      for (let i = 0; i < 980; i++) {
        pump();
        const { x, z } = world.get(id, Transform3D);
        const phase = world.getField(id, Motion, "phase");
        const dx = 24 - x,
          dz = -96 - z;
        const d = Math.max(0.001, detHypot(dx, dz));
        const gun = world.get(id, Inventory).guns[0];
        const other = world.get(enemy, Transform3D);
        const length = Math.max(0.001, detHypot(20 - other.x, -96 - other.z));
        const yaw = detAtan2(x - other.x, z - other.z);
        const levels =
          i === 209
            ? buttons.jump
            : gun
              ? i < 611
                ? buttons.sprint
                : i % 16 === 0
                  ? buttons.fire
                  : 0
              : d < 1.7
                ? buttons.interact
                : 0;
        offered ||= a.view.state()!.loot.includes("traverse");
        if (gun) {
          picked = true;
          sprint ||= phase === "sprinting";
          fire ||= world.getField(gun, Weapon, "nextShot") > 0;
        }
        if (a.view.firstTick !== undefined)
          a.view.submit({
            ...command,
            yaw,
            moveX: gun ? (i < 611 ? 127 : 0) : Math.round((dx * 127) / d),
            moveZ: gun ? 0 : Math.round((dz * 127) / d),
            levels,
            dive: 255,
          });
        if (b.view.firstTick !== undefined)
          b.view.submit({
            ...command,
            moveX: Math.round(((20 - other.x) * 127) / length),
            moveZ: Math.round(((-96 - other.z) * 127) / length),
            levels: i === 209 ? buttons.jump : 0,
            dive: 255,
          });
        transport.network.advance(0);
        app.step();
        host.commitStep();
      }
      pump();
      pump();
      expect(b.view.state()?.status).toBe("eliminated");
      expect(b.view.state()!.placement).toBeGreaterThan(1);
      expect(world.getField(id, Member, "damage")).toBe(150);
      expect(world.getField(id, Member, "kills")).toBe(1);
      expect(a.heard).toEqual(expect.arrayContaining(["step", "shot", "hit", "elimination"]));
      expect(b.heard).not.toContain("hit");
      expect(offered).toBeTrue();
      expect({ picked, sprint, fire }).toEqual({ picked: true, sprint: true, fire: true });
      expect(a.view.stats().corrections).toBeGreaterThan(0);
      const recording = recorder.recording();
      expect(recording.steps).toHaveLength(app.stepIndex);
      network.authority.verify(recording);
      const offline = yield* valleyRooms(Redacted.make(crypto.randomUUID()));
      const replica = yield* offline
        .prepareApp({
          roomId,
          seed: room.seed,
          platform: room.platform,
          stepRate: 60,
          maxPlayers: 32,
        })
        .pipe(Effect.provide(headlessPlatform(offline.headless)));
      for (const [slot, actor] of replica.world
        .get(replica.world.query(Match).first(), Match)
        .roster.entries()) {
        replica.world.add(actor, Networked, { id: slot + 1, kind: slot });
        replica.world.add(actor, Body, { slot });
      }
      const recorded = decisions(replica);
      const before = replica.world.stateHash();
      expect(() =>
        checkRecordingCompatible(
          replica,
          { ...recording, layoutHash: "obsolete" },
          replayConfig.inputs,
          true,
        ),
      ).toThrow(/component layout/);
      expect(replica.world.stateHash()).toBe(before);
      const replay = new ReplayPlayer(replica, recording, replayConfig);
      while (replay.step()) {}
      expect(replay.divergence).toBeNull();
      expect(recorded).toEqual(live);
      expect(replay.atEnd).toBeTrue();
      expect(replica.world.stateHash()).toBe(world.stateHash());
      replay.dispose();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
}, 30000);
