import { documents, names, navigation3D } from "@project/documents";
import { createGameApp } from "@takten/build/runtime";
import { type App } from "@takten/core";
import { type EntityId } from "@takten/ecs";
import { detCos, detSin, detHypot } from "@takten/math";
import { selectHitTime } from "@takten/net";
import { CharacterMotor3D, Physics3D } from "@takten/physics3d";
import { defineRecordedCommand, replayPlugin, type Recorder } from "@takten/replay";
import { scenesPlugin } from "@takten/scene/runtime";
import { RoomLoadFailure, type ManagedRoomHandle, type PreparedRoomOptions } from "@takten/server";
import { Transform3D, transformPlugin } from "@takten/transform";
import { Effect, type Redacted } from "effect";
import { Action, Aim, Intent, Motion, OperatorView } from "../royale/control";
import { HitFeedback } from "../royale/firefight";
import { Footstep } from "../royale/contact";
import { Damage, Detonation, Outcome } from "../royale/events";
import { observer } from "../royale/compound";
import { valleyField } from "../royale/field";
import { Inventory, Pickup, Shield, Weapon } from "../royale/items";
import { Deployment, Source } from "../royale/layout";
import { entrants, Life, Match, Member, modes, Ring, Squad } from "../royale/match";
import {
  Body,
  blastCue,
  combatCue,
  hitCue,
  stepCue,
  confirmedHit,
  network,
  selfLayout,
  nearbySlots,
  panelBit,
  host as hostBuilder,
} from "../royale/network";
import { launch, playable } from "../royale/play";
import { resetControl } from "../royale/recovery";
import { roster, type Party } from "../royale/roster";
import { valleyScene } from "../royale/valley";
import { spatialSimulation } from "../simulation";
import { serverTables } from "./catalog";
import { warmServerInputs } from "@takten/server";
import { rapier3dWasm } from "@takten/physics3d-rapier";
import { rapier3dIdentity } from "@takten/physics3d-rapier/identity";

const seats = defineRecordedCommand("ValleySeats", { byteLength: entrants * 3 });
export const replayConfig = {
  inputs: [network.authority.resource, seats.resource],
  strictInputs: true,
  committed: true as const,
  codeHash: network.fingerprint,
  contentHash: network.fingerprint,
};
function commands(app: App) {
  const { world } = app;
  const matches = world.query(Match);
  return () => {
    const match = matches.first();
    if (!match) return;
    const { roster: actors, phase } = world.get(match, Match);
    const assignments = seats.bytes(world);
    if (phase === "loading") {
      if (!assignments[0]) return;
      launch(
        app,
        match,
        actors.map((_, slot) => ({
          squad: assignments[slot * 3]!,
          entry: modes[assignments[slot * 3 + 1]!]!,
          seat: assignments[slot * 3 + 2] ? slot + 1 : 0,
        })),
      );
    }
    for (const [slot, id] of actors.entries()) {
      const owner = assignments[slot * 3 + 2];
      if (!owner) continue;
      const member = world.get(id, Member);
      if (member.controller === "retired" || member.controller === "observer") continue;
      const { controlGen, input, history } = network.authority.read(world, slot + 1);
      const controller = owner === 1 ? "human" : "bot";
      const wire = world.getField(id, OperatorView, "wireGeneration");
      if (controller !== member.controller || (controlGen && wire && wire !== controlGen)) {
        world.set(id, Member, { controller, generation: member.generation + 1 });
        resetControl(world, id);
      }
      if (controller === "bot") continue;
      const command =
        input.kind === "command"
          ? input.frame.command
          : input.kind === "substitute"
            ? input.held
            : undefined;
      const sequence =
        input.kind === "command"
          ? input.frame.inputSeq
          : input.kind === "substitute"
            ? input.inputSeq
            : 0;
      world.set(id, OperatorView, {
        wireGeneration: controlGen,
        sequence,
        viewTick: history?.tick ?? world.tick,
        viewFraction: history?.fraction ?? 0,
      });
      if (!command) {
        world.set(id, Intent, {
          moveX: 0,
          moveZ: 0,
          levels: 0,
          lurch: 0,
          captured: false,
          request: "none",
          aim: "none",
          pitch: 0,
        });
        continue;
      }
      const { moveX, moveZ, yaw, levels, lurch, dive, tilt, zoom, heal, flags } = command;
      const select = flags & 3;
      const toggle = !!(flags & 4);
      const pitch = (tilt * Math.PI) / 180;
      world.set(id, Intent, {
        moveX: Math.round((moveX * 32767) / 127),
        moveZ: Math.round((moveZ * 32767) / 127),
        pitch: Math.round((dive * 32767) / 255),
        levels: levels & ~panelBit,
        lurch,
        captured: !!(levels & panelBit),
        zoom,
        toggle,
        request: heal ? "use" : select === 3 ? "holster" : select ? "draw" : "none",
        to: select === 2 ? 1 : 0,
        from: heal ? heal - 1 : 0,
        aim: "direction",
        dirX: -detSin(yaw) * detCos(pitch),
        dirY: detSin(pitch),
        dirZ: -detCos(yaw) * detCos(pitch),
      });
    }
  };
}
function publish(app: App) {
  const { world } = app;
  const actors = world.query(Body, Member, Motion, Transform3D);
  return () =>
    actors.each((id, pose, member, travel, at) => {
      const motor = world.has(id, CharacterMotor3D) ? world.get(id, CharacterMotor3D) : undefined;
      const kit = world.has(id, Inventory) ? world.get(id, Inventory) : undefined;
      const gun =
        kit?.active === "primary"
          ? kit.guns[0]
          : kit?.active === "secondary"
            ? kit.guns[1]
            : undefined;
      const flags =
        motor?.phase === "supported"
          ? 5
          : motor?.phase === "rising"
            ? 2
            : motor?.phase === "falling"
              ? 3
              : 0;
      Object.assign(pose, {
        x: at.x,
        y: at.y,
        z: at.z,
        yaw: travel.yaw,
        vx: motor?.vx ?? 0,
        vy: motor?.vy ?? 0,
        vz: motor?.vz ?? 0,
        flags,
        slot: member.slot,
        squad: member.squad ? world.getField(member.squad, Squad, "id") : 0,
        motion: travel.phase,
        bank: travel.bank,
        stride: travel.stride,
        surface: travel.surface,
        gun: gun ? world.getField(gun, Weapon, "gun") : "none",
      });
    });
}
export function selfView(app: App, match: EntityId, player: EntityId) {
  const w = app.world;
  const id = observer(w, match, player);
  const game = w.get(match, Match),
    ring = w.get(match, Ring),
    dep = w.get(match, Deployment);
  const member = w.get(id, Member),
    life = w.get(id, Life),
    at = w.get(id, Transform3D),
    travel = w.get(id, Motion),
    aim = w.get(id, Aim),
    action = w.get(id, Action),
    sight = w.get(id, OperatorView);
  const squad = w.get(member.squad, Squad);
  const kit = w.has(id, Inventory) ? w.get(id, Inventory) : undefined;
  const state = selfLayout.substitute();
  const motor = w.has(id, CharacterMotor3D) ? w.get(id, CharacterMotor3D) : undefined;
  const index = Math.max(0, ring.round - 1);
  Object.assign(state, {
    x: at.x,
    y: at.y,
    z: at.z,
    vx: motor?.vx ?? 0,
    vy: motor?.vy ?? 0,
    vz: motor?.vz ?? 0,
    yaw: travel.yaw,
    slot: member.slot,
    squad: squad.id,
    life: life.life,
    phase: life.phase,
    health: life.health,
    downedHealth: life.downedHealth,
    bleedOutAt: life.bleedOutAt,
    motion: travel.phase,
    since: travel.since,
    bank: travel.bank,
    surface: travel.surface,
    stride: travel.stride,
    landedAt: travel.landedAt,
    action: action.kind,
    start: action.start,
    completeAt: action.completeAt,
    ads: aim.ads,
    blend: aim.blend,
    zoom: aim.zoom,
    height: sight.sightHeight,
    reach: sight.reach,
    cone: sight.cone,
    spread: sight.spread,
    aimX: aim.endX,
    aimY: aim.endY,
    aimZ: aim.endZ,
    pitch: sight.pitch,
    recoilPitch: sight.recoilPitch,
    recoilYaw: sight.recoilYaw,
    placement: squad.placement,
    status: squad.status,
    squads: w.query(Squad).count(),
    tick: w.tick,
    match: game.id,
    mode: game.mode,
    stage: game.phase,
    seed: game.seed,
    departure: dep.departure,
    hotZone: dep.hotZone,
    round: ring.round,
    ring: ring.phase,
    until: ring.until,
    cx: ring.centerX,
    cz: ring.centerZ,
    radius: ring.radius,
    forecastX: ring.targetX[index],
    forecastZ: ring.targetZ[index],
  });
  if (kit) {
    const gear = [kit.evo, kit.knockdown].map((e) => (e ? w.get(e, Shield) : undefined));
    const guns = kit.guns.map((e) => (e ? w.get(e, Weapon) : undefined));
    Object.assign(state, {
      revision: kit.revision,
      items: kit.items,
      quantities: kit.quantities,
      backpack: kit.backpack,
      helmet: kit.helmet,
      active: kit.active,
      guns: guns.map((g) => g?.gun ?? "none"),
      loaded: guns.map((g) => g?.loaded ?? 0),
      optic: guns.map((g) => g?.optic ?? "none"),
      stock: guns.map((g) => g?.stock ?? "none"),
      bolt: guns.map((g) => g?.bolt ?? "none"),
      barrel: guns.map((g) => g?.barrel ?? "none"),
      magazine: guns.map((g) => g?.magazine ?? "none"),
      charge: gear.map((g) => g?.charge ?? 0),
      shields: gear.map((g) => g?.item ?? "none"),
    });
  }
  if (life.phase === "alive" && motor?.phase === "supported") {
    const physics = app.get(Physics3D);
    const inSight: { id: EntityId; anchor: EntityId; distance: number }[] = [];
    w.query(Pickup).each((item, row) => {
      if (!row.quantity) return;
      const anchor = row.source || item;
      if (row.source && w.has(anchor, Source) && w.getField(anchor, Source, "state") !== "open")
        return;
      const p = w.get(anchor, Transform3D);
      const x = p.x - at.x,
        z = p.z - at.z,
        y = p.y + 0.22 - at.y;
      const distance = Math.sqrt(x * x + y * y + z * z);
      if (
        distance > Math.min(24, sight.reach) ||
        (distance && physics.occluded(at, { x, y, z }, distance, { layers: 1 }))
      )
        return;
      inSight.push({ id: item, anchor, distance });
    });
    inSight.sort((a, b) => a.distance - b.distance || a.id - b.id);
    for (const [index, entry] of inSight.slice(0, nearbySlots).entries()) {
      const p = w.get(entry.anchor, Transform3D),
        row = w.get(entry.id, Pickup);
      state.loot[index] = row.item;
      state.amount[index] = row.quantity;
      state.lootX[index] = Math.round(p.x * 100);
      state.lootY[index] = Math.round(p.y * 100);
      state.lootZ[index] = Math.round(p.z * 100);
    }
  }
  const standing = new Set<EntityId>();
  let i = 0;
  for (const actor of game.roster) {
    const m = w.get(actor, Member);
    if (w.getField(actor, Life, "phase") !== "eliminated") state.alive++;
    if (w.getField(actor, Life, "phase") === "alive") standing.add(m.squad);
    if (m.squad !== member.squad) continue;

    for (const value of [
      m.actor,
      m.kills,
      m.knocks,
      m.assists,
      m.damage,
      m.survivalSteps,
      m.revives,
    ])
      state.stats[i++] = value;
  }
  state.standing = standing.size;
  return { actorId: member.actor, state };
}
function bind(
  room: ManagedRoomHandle<"replication">,
  ready?: (seat: number) => void,
  parties?: () => readonly Party[],
) {
  const { app, host } = room,
    w = app.world,
    match = w.query(Match).first(),
    actors = w.get(match, Match).roster;
  const physics = app.get(Physics3D);
  for (const [slot, id] of actors.entries()) {
    const actor = host.share(id, { kind: slot });
    w.setField(id, Member, "actor", actor);
    w.add(id, Body, { slot });
  }
  const lost = new Set<number>();
  const off = room.seats.onControlChange((event) => {
    if (event.kind === "released") lost.add(event.seat);
    else if (event.kind === "lost") lost.add(event.player.seat);
    else lost.delete(event.player.seat);
  });
  let places: ReturnType<typeof roster> | undefined;
  const remove = host.onBeforeStep(() => {
    const frozen = room.seats.roster();
    if (!frozen) return;
    if (!places) {
      const ids = new Set(frozen.players.map((p) => p.playerId));
      const groups =
        parties?.().filter((p) => p.members.every((id) => ids.has(id))) ??
        frozen.players.map(({ playerId }) => ({ mode: "solo" as const, members: [playerId] }));
      if (!groups.length) return;
      places = roster(groups[0]!.mode, groups, frozen.players);
    }
    const data = seats.bytes(w);
    for (const [slot, place] of places.entries()) {
      data[slot * 3] = place.squad;
      data[slot * 3 + 1] = modes.indexOf(place.entry);
      data[slot * 3 + 2] = place.seat ? (lost.has(place.seat) ? 2 : 1) : 0;
    }
  });
  const readSelf = (seat: number) => selfView(app, match, actors[seat - 1]!);
  function priority(id: EntityId, seat: number) {
    const self = observer(w, match, actors[seat - 1]!);
    if (!w.isAlive(id) || !w.has(id, Member) || w.getField(id, Life, "phase") === "eliminated")
      return "hidden" as const;
    if (w.getField(self, Member, "squad") === w.getField(id, Member, "squad"))
      return "urgent" as const;
    const phase = w.getField(id, Motion, "phase");
    if (phase === "aboard" || phase === "descending" || phase === "braking") return "far" as const;
    const a = w.get(self, Transform3D),
      b = w.get(id, Transform3D),
      x = b.x - a.x,
      y = b.y - a.y,
      z = b.z - a.z;
    const planar = detHypot(x, z),
      distance = detHypot(planar, y);
    const yaw = w.getField(self, Motion, "yaw"),
      sight = w.get(self, OperatorView);
    if (
      planar > 3.25 &&
      -detSin(yaw) * x - detCos(yaw) * z < planar * detCos((sight.cone * Math.PI) / 360)
    )
      return "hidden" as const;
    if (
      distance > sight.reach ||
      (distance > 0 && physics.occluded(a, { x, y, z }, distance, { layers: 1 }))
    )
      return "hidden" as const;
    return "near" as const;
  }
  const unbind = network.bindHost(host, {
    ready,
    readSelf,
    result: readSelf,
    priority,
    observation: { readSelf, priority },
    placed: () =>
      physics.stepIndex !== undefined && w.getField(match, Match, "phase") !== "loading",
    consume() {},
    selectHistory(seat, tick, input) {
      if (input.kind !== "command") return;
      const rttMs = host.players.find((p) => p.player === seat)?.rtt;
      return selectHitTime(
        tick - 1,
        0,
        60,
        rttMs === undefined
          ? { kind: "unavailable" }
          : {
              kind: "measured",
              requested: { tick: input.frame.viewTick, fraction: input.frame.viewFraction },
              rttMs,
              waitMs: 0,
              jitterP95Ms: 0,
              bufferMs: 1000 / 30,
            },
      );
    },
  });
  const unbound = { actorId: 0, controlGen: 0, inputSeq: 0 };
  function recipients(send: (seat: number, listener: EntityId) => void) {
    for (const { seat } of room.seats.roster()?.players ?? []) {
      if (lost.has(seat)) continue;
      const id = actors[seat - 1]!;
      if (w.getField(id, Member, "controller") !== "retired") send(seat, observer(w, match, id));
    }
  }
  function audible(listener: EntityId, at: { x: number; y: number; z: number }, range: number) {
    const ear = w.get(listener, Transform3D);
    return (ear.x - at.x) ** 2 + (ear.y - at.y) ** 2 + (ear.z - at.z) ** 2 <= range * range;
  }
  let anonymousBlast = 0;
  const detach = [
    app.onStepEvent(Outcome, (e) => {
      const { kind } = e;
      if (
        kind !== "shot" &&
        kind !== "reload" &&
        kind !== "knock" &&
        kind !== "elimination" &&
        kind !== "revive" &&
        kind !== "respawn"
      )
        return;
      const source = host.entity(e.actor);
      if (!source) return;
      recipients((seat, listener) => {
        if (kind === "shot" || kind === "reload") {
          if (source !== listener && priority(source, seat) === "hidden") return;
        } else if (kind === "knock" || kind === "elimination") {
          if (source !== listener) return;
          const target = host.entity(e.target);
          if (!target || priority(target, seat) === "hidden") {
            host.send(combatCue, { ...e, kind, target: 0, targetLife: 0 }, seat, unbound);
            return;
          }
        } else if (w.getField(listener, Member, "squad") !== w.getField(source, Member, "squad"))
          return;
        host.send(combatCue, { ...e, kind }, seat, unbound);
      });
    }),
    app.onStepEvent(Footstep, (e) => {
      const slot = w.getField(e.actor, Member, "slot");
      recipients((seat, listener) => {
        if (
          listener !== e.actor &&
          (!audible(listener, e, 18) || priority(e.actor, seat) === "hidden")
        )
          return;
        host.send(
          stepCue,
          { slot, tag: e.tag, surface: w.getField(e.actor, Motion, "surface"), weight: e.weight },
          seat,
          unbound,
        );
      });
    }),
    app.onStepEvent(Detonation, (e) =>
      recipients((seat, listener) => {
        if (!audible(listener, e, 45)) return;
        const source = host.entity(e.actor);
        const disclosed = source && priority(source, seat) !== "hidden";
        host.send(
          blastCue,
          disclosed ? e : { ...e, actor: 0, generation: 0, life: 0, sequence: ++anonymousBlast },
          seat,
          unbound,
        );
      }),
    ),
    app.onStepEvent(HitFeedback, (e) =>
      recipients((seat, listener) => {
        if (w.getField(listener, Member, "actor") === e.actor)
          host.send(confirmedHit, { ...e, head: e.cue === "headshot" }, seat, unbound);
      }),
    ),
    app.onStepEvent(Damage, (e) => {
      const level = e.levels.at(-1) ?? "none";
      if (!e.actor || (!e.disclosed && level === "none")) return;
      recipients((seat, listener) => {
        if (w.getField(listener, Member, "actor") !== e.actor) return;
        const hit = e.disclosed
          ? e
          : {
              ...e,
              victim: 0,
              victimLife: 0,
              health: 0,
              shield: 0,
              shieldBroken: false,
              knocked: false,
              dirX: 0,
              dirY: 0,
              dirZ: 0,
            };
        host.send(hitCue, { ...hit, head: e.disclosed && e.zone === "head", level }, seat, unbound);
      });
    }),
  ];
  const phases = new Map<number, string>();
  const after = app.onAfterStep(
    () => {
      const frozen = room.seats.roster();
      if (!frozen) return;
      for (const { seat } of frozen.players) {
        const actor = actors[seat - 1]!;
        const member = w.get(actor, Member);
        const state =
          w.getField(member.squad, Squad, "status") !== "competing"
            ? "retired"
            : w.getField(actor, Life, "phase") === "eliminated"
              ? "observer"
              : "active";
        const prior = phases.get(seat) ?? "active";
        if (prior === state) continue;
        const changed =
          state === "retired"
            ? room.seats.retire(seat)
            : state === "observer"
              ? room.seats.observe(seat)
              : room.seats.activate(seat);
        if (changed) phases.set(seat, state);
      }
      if (w.getField(match, Match, "phase") === "results") room.finishMatch();
    },
    { committed: true },
  );
  return () => {
    for (const off of detach) off();
    after();
    remove();
    off();
    unbind();
  };
}

export function valleyHost(seed: number, recorder?: Recorder) {
  const b = hostBuilder(seed)
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(seats.plugin)
    .use(replayPlugin);
  const host = spatialSimulation(b, navigation3D.valley!, {
    capacity: entrants,
    frontier: 4096,
    suffix: 4096,
  });
  host
    .system("input", "valley.commands", commands)
    .use(valleyField)
    .use(playable(undefined, true))
    .system("postUpdate", "valley.poses", publish);
  if (recorder) host.use(recorder.plugin);
  return host;
}
export const valleyRooms = Effect.fn("Suncrest.valleyRooms")(function* (
  ticketSecret: Redacted.Redacted<string>,
  ready?: (seat: number) => void,
  parties?: () => readonly Party[],
  recorder?: Recorder,
) {
  const headless = yield* warmServerInputs({
    [rapier3dIdentity.module]: {
      kind: "wasm",
      path: rapier3dWasm,
      sha256: rapier3dIdentity.sha256,
    },
  });
  const tablesData = serverTables();
  const options: PreparedRoomOptions = {
    mode: "replication",
    maxPlayers: entrants,
    maxSpectators: 0,
    stepRate: 60,
    gracePeriodMs: 30000,
    worldOptions: { rate: 30 },
    ticketSecret,
    headless,
    prepareApp: ({ roomId, seed }) =>
      createGameApp(
        {
          inputs: replayConfig.inputs,
          configure: () => Effect.sync(() => valleyHost(seed, recorder)),
          resolveAsset: () => () => 0,
        },
        {
          app: { seed, stepRate: 60, rollback: false, deterministic: false },
          documents,
          names,
          navigation3D,
          startScene: valleyScene,
          tablesData,
        },
      ).pipe(
        Effect.map(({ app }) => app),
        Effect.mapError(
          (error) =>
            new RoomLoadFailure({
              roomId,
              stage: "build",
              detail: valleyScene + ": " + String(error),
            }),
        ),
      ),
    bindRoom: (room) =>
      Effect.acquireRelease(
        Effect.sync(() => bind(room, ready, parties)),
        (off) => Effect.sync(off),
      ).pipe(Effect.asVoid),
  };
  return options;
});
