import { describe, expect, test } from "bun:test";
import { defineComponent, entitySlot, i32, u16, u32, u8 } from "@takten/ecs";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createRng } from "@takten/math";

import {
  ClaimLedger,
  defineClaimChannel,
  HOST,
  hostClaims,
  hostWorld,
  joinClaims,
  joinWorld,
  MemoryNetwork,
  Networked,
  replicate,
  replicationPlugin,
  type ClaimSession,
  type HeldClaimEntry,
  type MemoryNetworkOptions,
  type PendingDropReason,
  type SettledClaim,
  type Transport,
} from "./index";

const Health = defineComponent("ClaimTestHealth", { hp: i32(1), maxHp: i32(1) });
const Loot = defineComponent("ClaimTestLoot", { fromTarget: u32(0), killerSlot: i32(-1) });

const ENEMY_KIND = 1;
const LOOT_KIND = 2;

const HitClaim = defineClaimChannel("HitClaim", {
  claim: {
    target: u32(0),
    damage: i32(0),
    step: u32(0),
    cause: u8(0), // 0 = bullet, 1 = detonate
    origin: i32(-1),
    originRev: u32(0),
    proc: u16(0),
  },
  result: {
    target: u32(0),
    overkill: i32(0),
    origin: i32(-1),
    originRev: u32(0),
    proc: u16(0),
  },
});

type HitClaimValues = {
  readonly target: number;
  readonly damage: number;
  readonly step: number;
  readonly cause: number;
  readonly origin: number;
  readonly originRev: number;
  readonly proc: number;
};

type KillResultValues = {
  readonly target: number;
  readonly overkill: number;
  readonly origin: number;
  readonly originRev: number;
  readonly proc: number;
};

function buildAppInstance() {
  return buildTestApp(
    createApp({ stepRate: 60, seed: 1 }).use(
      replicationPlugin({
        version: "claims-test",
        components: [replicate(Health), replicate(Loot)],
        claims: [HitClaim],
      }),
    ),
  );
}

/**
 * Wraps a transport so game message packets (`WorldMessage.messages === 4`) experience deterministic
 * variable burst delays and packet-level duplication on top of `MemoryNetwork`, while respecting
 * per-peer reliable ordering (`Transport` contract: reliable frames on one lane do not overtake earlier ones).
 */
function chaoticWire(inner: Transport, seed: number) {
  const rng = createRng(seed);
  const delayedByPeer = new Map<
    number,
    { dueTick: number; bytes: Uint8Array; reliable: boolean }[]
  >();
  let tick = 0;

  const flushPeer = (peer: number, forceAll: boolean) => {
    const queue = delayedByPeer.get(peer);
    if (!queue) return;
    while (queue.length > 0 && (forceAll || queue[0]!.dueTick <= tick)) {
      const item = queue.shift()!;
      inner.send(peer, item.bytes, item.reliable);
      if (item.bytes[0] === 4 && rng() < 0.35) {
        inner.send(peer, item.bytes.slice(), item.reliable);
      }
    }
  };

  const flushAll = (forceAll: boolean) => {
    for (const peer of delayedByPeer.keys()) flushPeer(peer, forceAll);
  };

  const transport: Transport = {
    lossy: inner.lossy,
    send(peer, bytes, reliable) {
      const copy = bytes.slice();
      const isGameMessages = copy[0] === 4;
      const queue = delayedByPeer.get(peer);
      if (isGameMessages && ((queue && queue.length > 0) || rng() < 0.3)) {
        const list = queue ?? [];
        if (!queue) delayedByPeer.set(peer, list);
        const minDue = list.length > 0 ? list[list.length - 1]!.dueTick : tick;
        list.push({
          dueTick: Math.max(minDue, tick + 1 + Math.floor(rng() * 3)),
          bytes: copy,
          reliable,
        });
        return "accepted";
      }
      const result = inner.send(peer, copy, reliable);
      if (isGameMessages && rng() < 0.35) {
        inner.send(peer, copy.slice(), reliable);
      }
      return result;
    },
    waitingBytes: (peer) => inner.waitingBytes(peer),
    disconnect(peer, reason) {
      flushPeer(peer, true);
      inner.disconnect(peer, reason);
    },
    onEvent: (listener) => inner.onEvent(listener),
    close(reason) {
      flushAll(true);
      inner.close(reason);
    },
  };

  return {
    transport,
    tick() {
      tick++;
      flushAll(false);
    },
  };
}

function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

interface MatchClientConfig {
  readonly wireSeed: number;
  readonly extraDelayFrames?: number;
  readonly clockOffsetMs?: number;
}

interface ClaimMatchHarnessOptions {
  readonly network: MemoryNetworkOptions;
  readonly plays: boolean;
  readonly hostWireSeed?: number;
  readonly clients: readonly MatchClientConfig[];
  readonly dropLoot?: boolean;
}

interface MatchViewState {
  readonly slot: number;
  readonly app: App;
  readonly claims: ClaimSession<HitClaimValues, KillResultValues>;
  readonly ownFeedbackTargets: number[];
  readonly observedKills: SettledClaim<KillResultValues>[];
  heals: number;
  skillCharges: number;
}

function createClaimMatchHarness(options: ClaimMatchHarnessOptions) {
  const network = new MemoryNetwork(options.network);
  const clock = { now: () => network.now };
  const hostWire =
    options.hostWireSeed !== undefined
      ? chaoticWire(network.host(), options.hostWireSeed)
      : undefined;
  const hostApp = buildAppInstance();
  const host = hostWorld(hostApp, {
    transport: hostWire ? hostWire.transport : network.host(),
    clock,
  });

  let hostDeaths = 0;
  let hostDrops = 0;
  let hostOwnTriggered = false;

  const hostEndpoint = hostClaims(host, HitClaim, {
    plays: options.plays,
    targetOf: (c) => c.target,
    onResult(settled) {
      if (settled.own) hostOwnTriggered = true;
    },
    settle(claim, meta) {
      const eid = host.entity(claim.target);
      if (eid === undefined) {
        return host.wasShared(claim.target) ? { status: "noop" } : { status: "pending" };
      }
      const { hp } = hostApp.world.get(eid, Health);
      if (hp <= 0) return { status: "noop" };
      const nextHp = hp - claim.damage;
      hostApp.world.set(eid, Health, { hp: Math.max(0, nextHp) });
      if (claim.cause !== 1 && nextHp > 0) return { status: "noop" };
      hostDeaths++;
      if (options.dropLoot) {
        hostDrops++;
        const lootEid = hostApp.world.spawn();
        hostApp.world.add(lootEid, Loot, { fromTarget: claim.target, killerSlot: meta.slot });
        host.share(lootEid, { kind: LOOT_KIND });
      }
      hostApp.world.destroyImmediate(eid);
      if (claim.cause === 1) {
        return {
          status: "settled",
          killerSlot: -1,
          result: { target: claim.target, overkill: 0, origin: -1, originRev: 0, proc: 0 },
        };
      }
      return {
        status: "settled",
        result: {
          target: claim.target,
          overkill: -nextHp,
          origin: claim.origin,
          originRev: claim.originRev,
          proc: claim.proc,
        },
      };
    },
  });

  const clientLinks = options.clients.map((cfg) => {
    const wire = chaoticWire(network.join(), cfg.wireSeed);
    const extraFrames = cfg.extraDelayFrames ?? 0;
    const queue: { due: number; peer: number; bytes: Uint8Array; reliable: boolean }[] = [];
    let frame = 0;
    const transport: Transport =
      extraFrames > 0
        ? {
            lossy: wire.transport.lossy,
            send(peer, bytes, reliable) {
              if (bytes[0] === 4) {
                queue.push({ due: frame + extraFrames, peer, bytes: bytes.slice(), reliable });
                return "accepted";
              }
              return wire.transport.send(peer, bytes, reliable);
            },
            waitingBytes: (peer) => wire.transport.waitingBytes(peer),
            disconnect: (peer, reason) => wire.transport.disconnect(peer, reason),
            onEvent: (listener) => wire.transport.onEvent(listener),
            close: (reason) => wire.transport.close(reason),
          }
        : wire.transport;
    const app = buildAppInstance();
    const offset = cfg.clockOffsetMs ?? 0;
    const client = joinWorld(app, {
      transport,
      clock: offset === 0 ? clock : { now: () => network.now + offset },
    });
    const claims = joinClaims(client, HitClaim);
    return {
      app,
      client,
      claims,
      tick() {
        frame++;
        while (queue.length > 0 && queue[0]!.due <= frame) {
          const next = queue.shift()!;
          wire.transport.send(next.peer, next.bytes, next.reliable);
        }
        wire.tick();
      },
    };
  });

  const makeView = (
    slot: number,
    app: App,
    claims: ClaimSession<HitClaimValues, KillResultValues>,
  ): MatchViewState => {
    const view: MatchViewState = {
      slot,
      app,
      claims,
      ownFeedbackTargets: [],
      observedKills: [],
      heals: 0,
      skillCharges: 0,
    };
    claims.onResult((settled) => {
      view.observedKills.push(settled);
      if (settled.own) {
        view.heals += 1;
        view.skillCharges += 1;
      }
    });
    return view;
  };

  const clientViews = clientLinks.map((c, index) => makeView(index + 1, c.app, c.claims));
  const views = options.plays ? [makeView(0, hostApp, hostEndpoint), ...clientViews] : clientViews;

  const run = (frames: number) => {
    for (let i = 0; i < frames; i++) {
      hostWire?.tick();
      for (const link of clientLinks) link.tick();
      network.advance(1000 / 60);
      hostApp.frame(1 / 60);
      for (const link of clientLinks) link.app.frame(1 / 60);
    }
  };

  const spawnEnemy = (hp: number) => {
    const eid = hostApp.world.spawn();
    hostApp.world.add(eid, Health, { hp, maxHp: hp });
    const id = host.share(eid, { kind: ENEMY_KIND });
    return { eid, id };
  };

  return {
    host,
    hostApp,
    hostEndpoint,
    clients: clientLinks.map((c) => c.client),
    views,
    run,
    spawnEnemy,
    get stats() {
      return { hostDeaths, hostDrops, hostOwnTriggered };
    },
  };
}

describe("authoritative claim ordering & kill attribution", () => {
  test("two players (slot 0 & slot 1) hitting a 1-HP target under delay, duplicates, and out-of-order seq: dies once, drops once, and heals only the winner", () => {
    for (const first of [0, 1] as const) {
      const match = createClaimMatchHarness({
        network: {
          latency: 35,
          jitter: 20,
          loss: 0.1,
          reorder: 0.15,
          duplicate: 0.15,
          seed: 17 + first,
        },
        plays: true,
        hostWireSeed: 101 + first,
        clients: [{ wireSeed: 202 + first, clockOffsetMs: 50_000 }],
        dropLoot: true,
      });

      match.run(30);
      expect(match.clients[0]!.player).toBe(1);

      const { eid: warmupEid, id: warmupId } = match.spawnEnemy(20);
      const { id: targetId } = match.spawnEnemy(1);
      match.run(30);

      const fireFatal = (v: MatchViewState, seq: number) => {
        v.ownFeedbackTargets.push(targetId);
        const payload: HitClaimValues = {
          target: targetId,
          damage: 5,
          step: 60 + v.slot,
          cause: 0,
          origin: v.slot + 10,
          originRev: v.slot + 100,
          proc: v.slot + 1000,
        };
        // Submit seq 2 out of order before seq 1, plus duplicate resends.
        v.claims.submit(payload, { seq });
        v.claims.submit(payload, { seq });
        v.claims.submit(
          {
            target: warmupId,
            damage: 3,
            step: 59,
            cause: 0,
            origin: 0,
            originRev: 1,
            proc: 0,
          },
          { seq: 1 },
        );
      };

      const winnerView = match.views[first]!;
      const loserView = match.views[first === 0 ? 1 : 0]!;

      fireFatal(winnerView, 2);
      match.run(12);
      fireFatal(loserView, 2);
      match.run(30);

      // Reversed duplicate resends after target death must have zero effect.
      for (const v of [loserView, winnerView]) {
        v.claims.submit(
          {
            target: targetId,
            damage: 5,
            step: 99,
            cause: 0,
            origin: v.slot + 10,
            originRev: v.slot + 100,
            proc: v.slot + 1000,
          },
          { seq: 2 },
        );
      }
      match.run(30);

      expect(match.stats.hostDeaths).toBe(1);
      expect(match.stats.hostDrops).toBe(1);
      expect(match.hostApp.world.get(warmupEid, Health).hp).toBe(20 - 6);

      for (const v of match.views) {
        expect(v.ownFeedbackTargets).toContain(targetId);

        const kills = v.observedKills.filter((k) => k.result.target === targetId);
        expect(kills).toHaveLength(1);
        expect(kills[0]!.killerSlot).toBe(first);
        expect(kills[0]!.claimSlot).toBe(first);
        expect(kills[0]!.claimSeq).toBe(2);
        expect(kills[0]!.result).toEqual({
          target: targetId,
          overkill: 4,
          origin: first + 10,
          originRev: first + 100,
          proc: first + 1000,
        });

        const loots: { fromTarget: number; killerSlot: number }[] = [];
        v.app.world.query(Networked, Loot).each((eid) => {
          loots.push(v.app.world.get(eid, Loot));
        });
        expect(loots).toEqual([{ fromTarget: targetId, killerSlot: first }]);

        expect(v.heals > 0).toBe(v.slot === first);
        expect(v.heals).toBe(v.slot === first ? 1 : 0);
        expect(v.skillCharges).toBe(v.slot === first ? 1 : 0);
      }
    }
  });

  test("dedicated host (plays: false) settles simultaneous client claims by host arrival order and supports unattributed (-1) deaths", () => {
    for (const fasterClient of [1, 2] as const) {
      const delay1 = fasterClient === 1 ? 0 : 6;
      const delay2 = fasterClient === 2 ? 0 : 6;
      const match = createClaimMatchHarness({
        network: { latency: 10, lossy: false, seed: 31 + fasterClient },
        plays: false,
        clients: [
          { wireSeed: 400 + delay1, extraDelayFrames: delay1 },
          { wireSeed: 400 + delay2, extraDelayFrames: delay2 },
        ],
      });

      expect(match.hostEndpoint.slot).toBeUndefined();
      expect(() =>
        match.hostEndpoint.submit({
          target: 1,
          damage: 1,
          step: 1,
          cause: 0,
          origin: 0,
          originRev: 0,
          proc: 0,
        }),
      ).toThrow("dedicated host");

      match.run(20);
      const [v1, v2] = match.views as [MatchViewState, MatchViewState];
      expect(v1.claims.slot).toBe(1);
      expect(v2.claims.slot).toBe(2);

      // Enemy 1: both clients fire on the exact same frame; faster arrival at host wins.
      const { id: target1 } = match.spawnEnemy(1);
      // Enemy 2: self-detonates (cause = 1 -> killerSlot = -1) before late bullet arrives; nobody heals.
      const { id: target2 } = match.spawnEnemy(1);
      match.run(10);

      v1.claims.submit({
        target: target1,
        damage: 3,
        step: 10,
        cause: 0,
        origin: 1,
        originRev: 1,
        proc: 0,
      });
      v2.claims.submit({
        target: target1,
        damage: 3,
        step: 10,
        cause: 0,
        origin: 2,
        originRev: 1,
        proc: 0,
      });
      match.run(30);

      expect(v1.heals > 0).toBe(fasterClient === 1);
      expect(v2.heals > 0).toBe(fasterClient === 2);
      expect(match.stats.hostOwnTriggered).toBe(false);

      // Reset heal counts and verify unattributed detonate settlement (`killerSlot = -1`).
      v1.heals = 0;
      v2.heals = 0;
      const fasterView = fasterClient === 1 ? v1 : v2;
      const slowerView = fasterClient === 1 ? v2 : v1;
      fasterView.claims.submit({
        target: target2,
        damage: 0,
        step: 40,
        cause: 1,
        origin: -1,
        originRev: 0,
        proc: 0,
      });
      slowerView.claims.submit({
        target: target2,
        damage: 5,
        step: 40,
        cause: 0,
        origin: 0,
        originRev: 1,
        proc: 0,
      });
      match.run(30);

      expect(v1.heals).toBe(0);
      expect(v2.heals).toBe(0);
      expect(match.stats.hostOwnTriggered).toBe(false);
      expect(
        v1.observedKills.map((s) => ({
          order: s.order,
          killer: s.killerSlot,
          target: s.result.target,
        })),
      ).toEqual([
        { order: 1, killer: fasterClient, target: target1 },
        { order: 2, killer: -1, target: target2 },
      ]);
      expect(
        v2.observedKills.map((s) => ({
          order: s.order,
          killer: s.killerSlot,
          target: s.result.target,
        })),
      ).toEqual(
        v1.observedKills.map((s) => ({
          order: s.order,
          killer: s.killerSlot,
          target: s.result.target,
        })),
      );
    }
  });

  test("shuffled out-of-order (slot, seq) bursts with heavy duplicates apply each unique claim exactly once", () => {
    const rng = createRng(77);
    const network = new MemoryNetwork({ latency: 25, jitter: 15, loss: 0.1, seed: 88 });
    const clock = { now: () => network.now };
    const hostWire = chaoticWire(network.host(), 501);
    const clientWire = chaoticWire(network.join(), 502);

    const hostApp = buildAppInstance();
    const clientApp = buildAppInstance();
    const host = hostWorld(hostApp, { transport: hostWire.transport, clock });
    const client = joinWorld(clientApp, { transport: clientWire.transport, clock });

    const bossEid = hostApp.world.spawn();
    hostApp.world.add(bossEid, Health, { hp: 10_000, maxHp: 10_000 });
    const bossId = host.share(bossEid, { kind: ENEMY_KIND });

    const hostEndpoint = hostClaims(host, HitClaim, {
      targetOf: (c) => c.target,
      settle(claim) {
        const eid = host.entity(claim.target);
        if (eid === undefined) return { status: "noop" };
        const { hp } = hostApp.world.get(eid, Health);
        hostApp.world.set(eid, Health, { hp: hp - claim.damage });
        return {
          status: "settled",
          result: {
            target: claim.target,
            overkill: 0,
            origin: claim.origin,
            originRev: claim.originRev,
            proc: claim.proc,
          },
        };
      },
    });
    const clientEndpoint = joinClaims(client, HitClaim);

    const hostObserved: number[] = [];
    const clientObserved: number[] = [];
    hostEndpoint.onResult((s) => hostObserved.push(s.order));
    clientEndpoint.onResult((s) => clientObserved.push(s.order));

    const run = (frames: number) => {
      for (let i = 0; i < frames; i++) {
        hostWire.tick();
        clientWire.tick();
        network.advance(1000 / 60);
        hostApp.frame(1 / 60);
        clientApp.frame(1 / 60);
      }
    };

    run(20);

    const hostUnique = Array.from({ length: 25 }, (_, i) => ({ seq: i + 1, damage: (i % 7) + 1 }));
    const clientUnique = Array.from({ length: 25 }, (_, i) => ({
      seq: i + 1,
      damage: (i % 5) + 2,
    }));

    // Triple every claim and shuffle into arbitrary arrival order.
    const hostSchedule = shuffleWithRng([...hostUnique, ...hostUnique, ...hostUnique], rng);
    const clientSchedule = shuffleWithRng([...clientUnique, ...clientUnique, ...clientUnique], rng);

    for (let i = 0; i < hostSchedule.length; i++) {
      const h = hostSchedule[i]!;
      const c = clientSchedule[i]!;
      hostEndpoint.submit(
        { target: bossId, damage: h.damage, step: i, cause: 0, origin: 0, originRev: 1, proc: 0 },
        { seq: h.seq },
      );
      clientEndpoint.submit(
        { target: bossId, damage: c.damage, step: i, cause: 0, origin: 1, originRev: 1, proc: 0 },
        { seq: c.seq },
      );
      if (i % 5 === 0) run(1);
    }
    run(45);

    const expectedDamage =
      hostUnique.reduce((s, c) => s + c.damage, 0) + clientUnique.reduce((s, c) => s + c.damage, 0);
    expect(10_000 - hostApp.world.get(bossEid, Health).hp).toBe(expectedDamage);
    expect(hostEndpoint.stats.settled).toBe(50);
    expect(hostEndpoint.stats.duplicates).toBeGreaterThanOrEqual(100);
    expect(hostObserved).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(clientObserved).toEqual(hostObserved);
  });

  test("suspends claims targeting unspawned entities, blocks queue-jumping on the same target without blocking other targets, and drains on spawn", () => {
    const network = new MemoryNetwork({ latency: 10, lossy: false });
    const clock = { now: () => network.now };
    const hostApp = buildAppInstance();
    const clientApp = buildAppInstance();
    const host = hostWorld(hostApp, { transport: network.host(), clock });
    const client = joinWorld(clientApp, { transport: network.join(), clock });

    const hostEndpoint = hostClaims(host, HitClaim, {
      targetOf: (c) => c.target,
      settle(claim) {
        const eid = host.entity(claim.target);
        if (eid === undefined) {
          return host.wasShared(claim.target) ? { status: "noop" } : { status: "pending" };
        }
        const { hp } = hostApp.world.get(eid, Health);
        if (hp <= 0) return { status: "noop" };
        hostApp.world.set(eid, Health, { hp: 0 });
        hostApp.world.destroyImmediate(eid);
        return {
          status: "settled",
          result: {
            target: claim.target,
            overkill: claim.damage - hp,
            origin: claim.origin,
            originRev: claim.originRev,
            proc: claim.proc,
          },
        };
      },
    });
    const clientEndpoint = joinClaims(client, HitClaim);

    const hostKills: SettledClaim<KillResultValues>[] = [];
    const clientKills: SettledClaim<KillResultValues>[] = [];
    let hostHeals = 0;
    let clientHeals = 0;
    hostEndpoint.onResult((s) => {
      hostKills.push(s);
      if (s.own) hostHeals++;
    });
    clientEndpoint.onResult((s) => {
      clientKills.push(s);
      if (s.own) clientHeals++;
    });

    const run = (frames: number) => {
      for (let i = 0; i < frames; i++) {
        network.advance(1000 / 60);
        hostApp.frame(1 / 60);
        clientApp.frame(1 / 60);
      }
    };

    run(15);

    // Share one alive enemy (`id = 1`); `upcomingId = 2` has NOT spawned on the host yet!
    const aliveEid = hostApp.world.spawn();
    hostApp.world.add(aliveEid, Health, { hp: 1, maxHp: 1 });
    const aliveId = host.share(aliveEid, { kind: ENEMY_KIND });
    expect(aliveId).toBe(1);
    const upcomingId = 2;

    // Client (slot 1) claims a fatal hit on unspawned `upcomingId = 2` first.
    clientEndpoint.submit({
      target: upcomingId,
      damage: 4,
      step: 20,
      cause: 0,
      origin: 1,
      originRev: 1,
      proc: 11,
    });
    run(5);
    expect(hostEndpoint.pendingCount).toBe(1);
    expect(hostKills).toHaveLength(0);

    // Now `upcomingId = 2` spawns on the host, AND before the next step's `beforeStep` drains `pending`,
    // host (slot 0) submits a claim for `upcomingId = 2` AND a claim for `aliveId = 1`!
    const spawnedEid = hostApp.world.spawn();
    hostApp.world.add(spawnedEid, Health, { hp: 1, maxHp: 1 });
    expect(host.share(spawnedEid, { kind: ENEMY_KIND })).toBe(upcomingId);

    hostEndpoint.submit({
      target: upcomingId,
      damage: 4,
      step: 26,
      cause: 0,
      origin: 0,
      originRev: 1,
      proc: 22,
    });
    // Both `slot 1` (earlier) and `slot 0` (later) are now queued in FIFO order for `upcomingId`.
    expect(hostEndpoint.pendingCount).toBe(2);

    // Meanwhile `aliveId = 1` is NOT blocked by `upcomingId = 2` and settles immediately!
    hostEndpoint.submit({
      target: aliveId,
      damage: 4,
      step: 26,
      cause: 0,
      origin: 0,
      originRev: 1,
      proc: 33,
    });
    expect(hostKills).toHaveLength(1);
    expect(hostKills[0]!.result.target).toBe(aliveId);
    expect(hostKills[0]!.killerSlot).toBe(HOST);

    // Advance frames: `beforeStep` drains `pending` in arrival order -> `slot 1` wins `upcomingId = 2`!
    run(10);
    expect(hostEndpoint.pendingCount).toBe(0);
    expect(hostKills).toHaveLength(2);
    expect(hostKills[1]!.result.target).toBe(upcomingId);
    expect(hostKills[1]!.killerSlot).toBe(1);
    expect(hostKills[1]!.result.proc).toBe(11);
    expect(clientKills.map((k) => ({ target: k.result.target, killer: k.killerSlot }))).toEqual([
      { target: aliveId, killer: 0 },
      { target: upcomingId, killer: 1 },
    ]);
    // Host won `aliveId`, Client won `upcomingId`: each healed once!
    expect(hostHeals).toBe(1);
    expect(clientHeals).toBe(1);
  });

  test("pending queue never leaks: expires after maxPendingSteps, caps at maxPending without poisoning retry, and purges on disconnect/reset/close", () => {
    // 1. Pure ledger boundary checks: `maxPending` overflow retry + `maxPendingSteps` expiry + re-entrant `dropSlot`/`reset`.
    const drops: { slot: number; seq: number; target: number; reason: PendingDropReason }[] = [];
    const spawnedTargets = new Set<number>();
    const ledger = new ClaimLedger<{ readonly target: number }, { readonly target: number }>({
      maxPending: 2,
      maxPendingSteps: 3,
      targetOf: (c) => c.target,
      onDrop(entry: HeldClaimEntry<{ readonly target: number }>, reason) {
        drops.push({ slot: entry.slot, seq: entry.seq, target: entry.claim.target, reason });
      },
      settle(claim) {
        if (!spawnedTargets.has(claim.target)) return { status: "pending" };
        return { status: "settled", result: { target: claim.target } };
      },
    });

    expect(ledger.receive(1, 1, { target: 100 })).toBe(true);
    expect(ledger.receive(1, 2, { target: 101 })).toBe(true);
    expect(ledger.pendingCount).toBe(2);

    // Queue is at `maxPending = 2`: 3rd pending claim overflows without marking `(1, 3)` as seen!
    expect(ledger.receive(1, 3, { target: 102 })).toBe(false);
    expect(ledger.pendingCount).toBe(2);
    expect(ledger.isSeen(1, 3)).toBe(false);
    expect(ledger.stats.overflowed).toBe(1);

    // Step 1 and Step 2 keep `(1, 1)` and `(1, 2)` waiting (`ageSteps < 3`).
    ledger.step();
    ledger.step();
    expect(ledger.pendingCount).toBe(2);

    // Step 3 reaches `maxPendingSteps = 3`: both expire cleanly!
    ledger.step();
    expect(ledger.pendingCount).toBe(0);
    expect(ledger.stats.expired).toBe(2);

    // Now space is free: resending `(1, 3)` after `target: 102` spawns succeeds!
    spawnedTargets.add(102);
    expect(ledger.receive(1, 3, { target: 102 })).toBe(true);
    expect(ledger.stats.settled).toBe(1);
    expect(drops).toEqual([
      { slot: 1, seq: 3, target: 102, reason: "overflow" },
      { slot: 1, seq: 1, target: 100, reason: "expired" },
      { slot: 1, seq: 2, target: 101, reason: "expired" },
    ]);

    // 2. Networked disconnect (`leave` / `lost` / `reconnect`), `reset()`, `close()`, and protocol misuse guards.
    const network = new MemoryNetwork({ latency: 10, lossy: false });
    const clock = { now: () => network.now };
    const hostApp = buildAppInstance();
    const app1 = buildAppInstance();
    const app2 = buildAppInstance();
    const host = hostWorld(hostApp, { transport: network.host(), clock });
    const client1 = joinWorld(app1, { transport: network.join(), clock });
    const client2 = joinWorld(app2, { transport: network.join(), clock });

    const netDrops: { slot: number; reason: PendingDropReason }[] = [];
    const settledTargets: { target: number; killer: number }[] = [];

    const hostEndpoint = hostClaims(host, HitClaim, {
      targetOf: (c) => c.target,
      isValid: (c) => c.damage >= 0 && c.damage <= 1000,
      onDrop: (entry, reason) => netDrops.push({ slot: entry.slot, reason }),
      onResult: (s) => settledTargets.push({ target: s.result.target, killer: s.killerSlot }),
      settle(claim) {
        const eid = host.entity(claim.target);
        if (eid === undefined) {
          return host.wasShared(claim.target) ? { status: "noop" } : { status: "pending" };
        }
        hostApp.world.destroyImmediate(eid);
        return {
          status: "settled",
          result: { target: claim.target, overkill: 0, origin: 0, originRev: 0, proc: 0 },
        };
      },
    });
    const c1Endpoint = joinClaims(client1, HitClaim);
    const c2Endpoint = joinClaims(client2, HitClaim);

    const run = (frames: number) => {
      for (let i = 0; i < frames; i++) {
        network.advance(1000 / 60);
        hostApp.frame(1 / 60);
        app1.frame(1 / 60);
        app2.frame(1 / 60);
      }
    };

    run(15);
    expect(client1.player).toBe(1);
    expect(client2.player).toBe(2);

    // Both client 1 and client 2 submit pending claims for unspawned entity `id = 1`.
    c1Endpoint.submit({
      target: 1,
      damage: 10,
      step: 1,
      cause: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    });
    c2Endpoint.submit({
      target: 1,
      damage: 10,
      step: 1,
      cause: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    });
    run(5);
    expect(hostEndpoint.pendingCount).toBe(2);

    // Client 1 disconnects (kicked/dropped): ONLY slot 1's pending claim is purged; slot 2's remains!
    host.kick(1, "left");
    run(5);
    expect(client1.status).toBe("lost");
    expect(hostEndpoint.pendingCount).toBe(1);
    expect(hostEndpoint.stats.disconnected).toBe(1);
    expect(netDrops).toEqual([{ slot: 1, reason: "disconnected" }]);

    // Target `id = 1` spawns: Client 2's surviving pending claim settles cleanly!
    const e1 = hostApp.world.spawn();
    hostApp.world.add(e1, Health, { hp: 1, maxHp: 1 });
    expect(host.share(e1, { kind: ENEMY_KIND })).toBe(1);
    run(5);
    expect(hostEndpoint.pendingCount).toBe(0);
    expect(settledTargets).toEqual([{ target: 1, killer: 2 }]);

    // Client 1 reconnects (reclaiming slot 1, starting fresh at `seq = 1`) and settles a new target!
    client1.reconnect(network.join());
    run(15);
    expect(client1.status).toBe("playing");
    expect(client1.player).toBe(1);
    const e2 = hostApp.world.spawn();
    hostApp.world.add(e2, Health, { hp: 1, maxHp: 1 });
    const id2 = host.share(e2, { kind: ENEMY_KIND });
    expect(
      c1Endpoint.submit({
        target: id2,
        damage: 10,
        step: 2,
        cause: 0,
        origin: 0,
        originRev: 0,
        proc: 0,
      }),
    ).toBe(1);
    run(5);
    expect(settledTargets).toEqual([
      { target: 1, killer: 2 },
      { target: id2, killer: 1 },
    ]);

    // Malicious claim (`damage = 999999` failing `isValid`) disconnects ONLY the offender while client 2 stays!
    c1Endpoint.submit({
      target: 99,
      damage: 999_999,
      step: 3,
      cause: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    });
    run(5);
    expect(client1.status).toBe("lost");
    expect(client1.reason).toContain("broke the protocol");
    expect(client2.status).toBe("playing");

    // Queue a pending claim from client 2, then verify `reset()` leaves zero pending items AND subsequent
    // settlements in the next room still deliver to clients that have not called `reset()` yet!
    const client2ObservedTargets: number[] = [];
    c2Endpoint.onResult((s) => client2ObservedTargets.push(s.result.target));
    c2Endpoint.submit({
      target: 50,
      damage: 10,
      step: 4,
      cause: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    });
    run(5);
    expect(hostEndpoint.pendingCount).toBe(1);
    hostEndpoint.reset();
    expect(hostEndpoint.pendingCount).toBe(0);
    expect(netDrops.at(-1)).toEqual({ slot: 2, reason: "reset" });

    const eAfterReset = hostApp.world.spawn();
    hostApp.world.add(eAfterReset, Health, { hp: 1, maxHp: 1 });
    const idAfterReset = host.share(eAfterReset, { kind: ENEMY_KIND });
    c2Endpoint.submit({
      target: idAfterReset,
      damage: 10,
      step: 5,
      cause: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    });
    run(10);
    expect(client2ObservedTargets).toEqual([idAfterReset]);

    // A client attempting to forge a host-only result broadcast is disconnected while others stay!
    client1.reconnect(network.join());
    run(15);
    expect(client1.status).toBe("playing");
    client1.send(HitClaim.resultMessage, {
      __order: 99,
      __claimSlot: 1,
      __claimSeq: 1,
      __killerSlot: 1,
      target: 1,
      overkill: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    });
    run(5);
    expect(client1.status).toBe("lost");
    expect(client1.reason).toContain("host-only");
    expect(client2.status).toBe("playing");

    // Queue one more pending claim on client 2 and verify `host.close()` synchronously clears pending queue!
    c2Endpoint.submit({
      target: 77,
      damage: 10,
      step: 5,
      cause: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    });
    run(5);
    expect(hostEndpoint.pendingCount).toBe(1);
    host.close();
    expect(hostEndpoint.pendingCount).toBe(0);

    // 3. Re-entrant `dropSlot` and `receive` inside `drain()` preserve chronological order without double-aging.
    const reentrantReady = new Set<number>();
    const reentrantOrder: string[] = [];
    const reentrantLedger = new ClaimLedger<
      { readonly target: number; readonly tag: string },
      { readonly tag: string }
    >({
      targetOf: (c) => c.target,
      onSettled: (s) => reentrantOrder.push(s.result.tag),
      settle(claim) {
        if (!reentrantReady.has(claim.target)) return { status: "pending" };
        if (claim.tag === "A-settles") {
          reentrantLedger.dropSlot(2);
          reentrantLedger.receive(3, 1, { target: 20, tag: "D-arrived-during-drain" });
        }
        return { status: "settled", result: { tag: claim.tag } };
      },
    });
    reentrantLedger.receive(1, 1, { target: 10, tag: "A-settles" });
    reentrantLedger.receive(2, 1, { target: 20, tag: "B-dropped" });
    reentrantLedger.receive(1, 2, { target: 20, tag: "C-earlier-than-D" });
    reentrantReady.add(10);
    reentrantLedger.step();
    expect(reentrantLedger.pendingCount).toBe(2);
    reentrantReady.add(20);
    reentrantLedger.drain();
    expect(reentrantOrder).toEqual(["A-settles", "C-earlier-than-D", "D-arrived-during-drain"]);
    expect(reentrantLedger.pendingCount).toBe(0);
  });

  test("rejects invalid seq values on wire (seq = 0 drops peer) and in local submit/ledger calls", () => {
    const ledger = new ClaimLedger<{ readonly target: number }, { readonly target: number }>({
      targetOf: (c) => c.target,
      settle: (c) => ({ status: "settled", result: c }),
    });

    for (const badSeq of [-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x1_0000_0000]) {
      expect(() => ledger.receive(0, badSeq, { target: 1 })).toThrow("claim seq");
      expect(() => ledger.isSeen(0, badSeq)).toThrow("claim seq");
    }

    const network = new MemoryNetwork({ latency: 10, lossy: false });
    const clock = { now: () => network.now };
    const hostApp = buildAppInstance();
    const badApp = buildAppInstance();
    const honestApp = buildAppInstance();
    const host = hostWorld(hostApp, { transport: network.host(), clock });
    const badClient = joinWorld(badApp, { transport: network.join(), clock });
    const honestClient = joinWorld(honestApp, { transport: network.join(), clock });

    const hostEndpoint = hostClaims(host, HitClaim, {
      targetOf: (c) => c.target,
      settle: () => ({ status: "noop" }),
    });
    const badEndpoint = joinClaims(badClient, HitClaim);
    const honestEndpoint = joinClaims(honestClient, HitClaim);

    const run = (frames: number) => {
      for (let i = 0; i < frames; i++) {
        network.advance(1000 / 60);
        hostApp.frame(1 / 60);
        badApp.frame(1 / 60);
        honestApp.frame(1 / 60);
      }
    };
    run(15);

    const dummyClaim: HitClaimValues = {
      target: 1,
      damage: 1,
      step: 1,
      cause: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    };
    for (const badSeq of [-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => hostEndpoint.submit(dummyClaim, { seq: badSeq })).toThrow("claim seq");
      expect(() => badEndpoint.submit(dummyClaim, { seq: badSeq })).toThrow("claim seq");
    }

    // Wire-level `__seq = 0` disconnects only the offending client!
    badClient.send(HitClaim.claimMessage, {
      __seq: 0,
      ...dummyClaim,
    });
    run(5);
    expect(badClient.status).toBe("lost");
    expect(badClient.reason).toContain("invalid claim seq 0");
    expect(honestClient.status).toBe("playing");
    expect(honestEndpoint.slot).toBe(2);
  });

  test("maxPendingPerSlot isolates a flooding slot so honest clients and host slot 0 never starve", () => {
    expect(
      () =>
        new ClaimLedger({
          maxPending: 4,
          maxPendingPerSlot: 0,
          targetOf: (c: { target: number }) => c.target,
          settle: () => ({ status: "pending" }),
        }),
    ).toThrow("maxPendingPerSlot");
    expect(
      () =>
        new ClaimLedger({
          maxPending: 4,
          maxPendingPerSlot: 5,
          targetOf: (c: { target: number }) => c.target,
          settle: () => ({ status: "pending" }),
        }),
    ).toThrow("maxPendingPerSlot");

    const network = new MemoryNetwork({ latency: 10, lossy: false });
    const clock = { now: () => network.now };
    const hostApp = buildAppInstance();
    const spamApp = buildAppInstance();
    const honestApp = buildAppInstance();
    const host = hostWorld(hostApp, { transport: network.host(), clock });
    const spamClient = joinWorld(spamApp, { transport: network.join(), clock });
    const honestClient = joinWorld(honestApp, { transport: network.join(), clock });

    const settledBySlot: number[] = [];
    const hostEndpoint = hostClaims(host, HitClaim, {
      maxPending: 6,
      maxPendingPerSlot: 2,
      targetOf: (c) => c.target,
      onResult: (s) => settledBySlot.push(s.claimSlot),
      settle(claim) {
        const eid = host.entity(claim.target);
        if (eid === undefined) {
          return host.wasShared(claim.target) ? { status: "noop" } : { status: "pending" };
        }
        return {
          status: "settled",
          result: { target: claim.target, overkill: 0, origin: 0, originRev: 0, proc: 0 },
        };
      },
    });
    const spamEndpoint = joinClaims(spamClient, HitClaim);
    const honestEndpoint = joinClaims(honestClient, HitClaim);

    const run = (frames: number) => {
      for (let i = 0; i < frames; i++) {
        network.advance(1000 / 60);
        hostApp.frame(1 / 60);
        spamApp.frame(1 / 60);
        honestApp.frame(1 / 60);
      }
    };
    run(15);

    // Malicious slot 1 floods 10 claims for unspawned targets; capped at maxPendingPerSlot = 2!
    for (let i = 0; i < 10; i++) {
      spamEndpoint.submit({
        target: 10 + i,
        damage: 1,
        step: i,
        cause: 0,
        origin: 0,
        originRev: 0,
        proc: 0,
      });
    }
    run(5);
    expect(hostEndpoint.pendingCount).toBe(2);
    expect(hostEndpoint.stats.overflowed).toBe(8);

    // Honest client (slot 2) and host (slot 0) can still each hold 2 claims for upcoming target `id = 1`!
    for (let i = 0; i < 2; i++) {
      honestEndpoint.submit({
        target: 1,
        damage: 1,
        step: 20 + i,
        cause: 0,
        origin: 0,
        originRev: 0,
        proc: 0,
      });
      hostEndpoint.submit({
        target: 1,
        damage: 1,
        step: 20 + i,
        cause: 0,
        origin: 0,
        originRev: 0,
        proc: 0,
      });
    }
    run(5);
    expect(hostEndpoint.pendingCount).toBe(6);

    // Target `id = 1` spawns: honest slot 2 and host slot 0 settle all 4 claims, freeing their per-slot quotas!
    const e1 = hostApp.world.spawn();
    hostApp.world.add(e1, Health, { hp: 10, maxHp: 10 });
    expect(host.share(e1, { kind: ENEMY_KIND })).toBe(1);
    run(5);
    expect(settledBySlot.slice().sort((a, b) => a - b)).toEqual([0, 0, 2, 2]);
    expect(hostEndpoint.pendingCount).toBe(2);
  });

  test("throwing inside settle() or onSettled() preserves remaining pending claims and dropSlot/reset purge cleanly", () => {
    const ready = new Set<number>();
    let throwOnTarget: number | undefined;
    const settled: number[] = [];
    const drops: { slot: number; reason: PendingDropReason }[] = [];
    const ledger = new ClaimLedger<{ readonly target: number }, { readonly target: number }>({
      maxPending: 4,
      maxPendingPerSlot: 2,
      targetOf: (c) => c.target,
      onDrop: (entry, reason) => drops.push({ slot: entry.slot, reason }),
      onSettled: (s) => settled.push(s.result.target),
      settle(claim) {
        if (!ready.has(claim.target)) return { status: "pending" };
        if (throwOnTarget === claim.target) throw new Error(`boom:${claim.target}`);
        return { status: "settled", result: { target: claim.target } };
      },
    });

    // Queue `[R(slot 0, t=1), Fail(slot 1, t=2), KeepB(slot 1, t=3), KeepC(slot 2, t=4)]`.
    expect(ledger.receive(0, 1, { target: 1 })).toBe(true);
    expect(ledger.receive(1, 1, { target: 2 })).toBe(true);
    expect(ledger.receive(1, 2, { target: 3 })).toBe(true);
    expect(ledger.receive(2, 1, { target: 4 })).toBe(true);
    expect(ledger.pendingCount).toBe(4);

    ready.add(2);
    ready.add(3);
    ready.add(4);
    throwOnTarget = 2;
    expect(() => ledger.drain()).toThrow("boom:2");

    // `R` stayed pending, `Fail` released its slot-1 quota, `KeepB` and `KeepC` were preserved.
    expect(ledger.pendingCount).toBe(3);
    expect(ledger.receive(1, 3, { target: 5 })).toBe(true);
    expect(ledger.receive(1, 4, { target: 6 })).toBe(false);

    throwOnTarget = undefined;
    ready.add(1);
    ready.add(5);
    expect(ledger.drain()).toBe(4);
    expect(ledger.pendingCount).toBe(0);
    expect(settled).toEqual([1, 3, 4, 5]);

    // `onSettled` throwing also preserves remaining pending items and resets `draining`.
    const onSettledReady = new Set<number>();
    let failOnSettled = true;
    const onSettledRecovered: number[] = [];
    const onSettledLedger = new ClaimLedger<
      { readonly target: number },
      { readonly target: number }
    >({
      targetOf: (c) => c.target,
      onSettled(s) {
        if (failOnSettled && s.result.target === 10) throw new Error("onSettled-boom");
        onSettledRecovered.push(s.result.target);
      },
      settle: (c) =>
        onSettledReady.has(c.target) ? { status: "settled", result: c } : { status: "pending" },
    });
    onSettledLedger.receive(0, 1, { target: 99 });
    onSettledLedger.receive(1, 1, { target: 10 });
    onSettledLedger.receive(1, 2, { target: 11 });
    onSettledReady.add(10);
    onSettledReady.add(11);
    expect(() => onSettledLedger.drain()).toThrow("onSettled-boom");
    expect(onSettledLedger.pendingCount).toBe(2);
    failOnSettled = false;
    expect(onSettledLedger.drain()).toBe(1);
    expect(onSettledRecovered).toEqual([11]);
    expect(onSettledLedger.pendingCount).toBe(1);

    // `dropSlot` and `reset` purge pending entries and seen-sequence state.
    ready.clear();
    expect(ledger.receive(3, 1, { target: 70 })).toBe(true);
    expect(ledger.receive(4, 1, { target: 71 })).toBe(true);
    expect(ledger.isSeen(3, 1)).toBe(true);
    expect(ledger.dropSlot(3)).toBe(1);
    expect(ledger.isSeen(3, 1)).toBe(false);
    expect(ledger.stats.disconnected).toBe(1);
    expect(ledger.pendingCount).toBe(1);
    ledger.reset();
    expect(ledger.pendingCount).toBe(0);
    expect(ledger.isSeen(4, 1)).toBe(false);
    expect(drops).toEqual([
      { slot: 1, reason: "overflow" },
      { slot: 3, reason: "disconnected" },
      { slot: 4, reason: "reset" },
    ]);
  });

  test("stale claims targeting a destroyed entity never hit a new entity reusing the same ECS slot (generation bump)", () => {
    const network = new MemoryNetwork({ latency: 10, lossy: false });
    const clock = { now: () => network.now };
    const hostApp = buildAppInstance();
    const clientApp = buildAppInstance();
    const host = hostWorld(hostApp, { transport: network.host(), clock });
    const client = joinWorld(clientApp, { transport: network.join(), clock });

    const settled: { target: number; killer: number }[] = [];
    const hostEndpoint = hostClaims(host, HitClaim, {
      targetOf: (c) => c.target,
      onResult: (s) => settled.push({ target: s.result.target, killer: s.killerSlot }),
      settle(claim) {
        const eid = host.entity(claim.target);
        if (eid === undefined) {
          return host.wasShared(claim.target) ? { status: "noop" } : { status: "pending" };
        }
        const { hp } = hostApp.world.get(eid, Health);
        if (hp <= 0) return { status: "noop" };
        hostApp.world.set(eid, Health, { hp: hp - claim.damage });
        if (hp - claim.damage > 0) return { status: "noop" };
        hostApp.world.destroyImmediate(eid);
        return {
          status: "settled",
          result: { target: claim.target, overkill: 0, origin: 0, originRev: 0, proc: 0 },
        };
      },
    });
    const clientEndpoint = joinClaims(client, HitClaim);

    const run = (frames: number) => {
      for (let i = 0; i < frames; i++) {
        network.advance(1000 / 60);
        hostApp.frame(1 / 60);
        clientApp.frame(1 / 60);
      }
    };
    run(15);

    const eid1 = hostApp.world.spawn();
    hostApp.world.add(eid1, Health, { hp: 10, maxHp: 10 });
    const targetId1 = host.share(eid1, { kind: ENEMY_KIND });
    hostApp.world.destroyImmediate(eid1);

    // Immediately spawn a replacement enemy BEFORE replication's periodic `beforeUpdate` runs:
    // ECS reuses the same entity slot with a higher generation, while `share` issues a fresh `Networked.id`.
    const eid2 = hostApp.world.spawn();
    hostApp.world.add(eid2, Health, { hp: 10, maxHp: 10 });
    expect(entitySlot(eid2)).toBe(entitySlot(eid1));
    expect(eid2).not.toBe(eid1);
    const targetId2 = host.share(eid2, { kind: ENEMY_KIND });
    expect(targetId2).not.toBe(targetId1);

    // Late claims from both host and client for `targetId1` must be ignored and NEVER damage `eid2`!
    hostEndpoint.submit({
      target: targetId1,
      damage: 10,
      step: 20,
      cause: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    });
    clientEndpoint.submit({
      target: targetId1,
      damage: 10,
      step: 20,
      cause: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    });
    run(10);

    expect(hostApp.world.isAlive(eid2)).toBe(true);
    expect(hostApp.world.get(eid2, Health).hp).toBe(10);
    expect(settled).toHaveLength(0);

    // A valid fatal claim for `targetId2` settles `eid2` normally.
    clientEndpoint.submit({
      target: targetId2,
      damage: 10,
      step: 30,
      cause: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    });
    run(10);
    expect(hostApp.world.isAlive(eid2)).toBe(false);
    expect(settled).toEqual([{ target: targetId2, killer: 1 }]);
  });

  test("joinClaims resets seenOrders and nextSeq on live ClientWorld.switchTransport failover so post-failover settlements are never dropped", () => {
    const netA = new MemoryNetwork({ latency: 10, lossy: false });
    const netB = new MemoryNetwork({ latency: 10, lossy: false });
    const clockA = { now: () => netA.now };
    const clockB = { now: () => netB.now };

    const hostAppA = buildAppInstance();
    const hostAppB = buildAppInstance();
    const clientApp = buildAppInstance();

    const hostA = hostWorld(hostAppA, {
      transport: netA.host(),
      clock: clockA,
      fenceEpoch: 1n,
      roomIncarnation: "inc-a",
    });
    const hostB = hostWorld(hostAppB, {
      transport: netB.host(),
      clock: clockB,
      fenceEpoch: 2n,
      roomIncarnation: "inc-b",
    });
    const client = joinWorld(clientApp, {
      transport: netA.join(),
      clock: clockA,
      roomId: "room-failover",
    });

    const settleKill =
      (host: ReturnType<typeof hostWorld>, app: ReturnType<typeof buildAppInstance>) =>
      (claim: { readonly target: number }) => {
        const eid = host.entity(claim.target);
        if (eid === undefined) {
          return host.wasShared(claim.target)
            ? { status: "noop" as const }
            : { status: "pending" as const };
        }
        app.world.destroyImmediate(eid);
        return {
          status: "settled" as const,
          result: { target: claim.target, overkill: 0, origin: 0, originRev: 0, proc: 0 },
        };
      };

    const hostClaimsA = hostClaims(hostA, HitClaim, {
      targetOf: (c) => c.target,
      settle: settleKill(hostA, hostAppA),
    });
    const hostClaimsB = hostClaims(hostB, HitClaim, {
      targetOf: (c) => c.target,
      settle: settleKill(hostB, hostAppB),
    });

    const clientSettled: { order: number; target: number }[] = [];
    const clientClaims = joinClaims(client, HitClaim, {
      onResult: (s) => clientSettled.push({ order: s.order, target: s.result.target }),
    });

    const runAll = (frames: number) => {
      for (let i = 0; i < frames; i++) {
        netA.advance(1000 / 60);
        netB.advance(1000 / 60);
        hostAppA.frame(1 / 60);
        hostAppB.frame(1 / 60);
        clientApp.frame(1 / 60);
      }
    };

    runAll(15);
    expect(client.status).toBe("playing");

    // Settle 3 claims on Host A -> orders 1, 2, 3 recorded in client's seenOrders
    for (let i = 0; i < 3; i++) {
      const eid = hostAppA.world.spawn();
      hostAppA.world.add(eid, Health, { hp: 10, maxHp: 10 });
      const netId = hostA.share(eid, { kind: ENEMY_KIND });
      hostClaimsA.submit({
        target: netId,
        damage: 10,
        step: i + 1,
        cause: 0,
        origin: 0,
        originRev: 0,
        proc: 0,
      });
    }
    runAll(15);
    expect(clientSettled.map((s) => s.order)).toEqual([1, 2, 3]);

    // Live failover to Host B (higher fenceEpoch = 2n, fresh ClaimLedger starting nextOrder = 1)
    // WITHOUT emitting "lost"!
    let sawLost = false;
    client.onEvent((ev) => {
      if (ev.type === "lost") sawLost = true;
    });
    client.switchTransport(netB.join(), { roomId: "room-failover" });
    runAll(15);
    expect(sawLost).toBe(false);
    expect(client.activeRoomFence?.fenceEpoch).toBe(2n);

    // Host B settles new claims with orders 1 and 2, AND client submits a claim on Host B (starting from seq 1)
    const eidB1 = hostAppB.world.spawn();
    hostAppB.world.add(eidB1, Health, { hp: 10, maxHp: 10 });
    const netIdB1 = hostB.share(eidB1, { kind: ENEMY_KIND });
    hostClaimsB.submit({
      target: netIdB1,
      damage: 10,
      step: 1,
      cause: 0,
      origin: 0,
      originRev: 0,
      proc: 0,
    });

    const eidB2 = hostAppB.world.spawn();
    hostAppB.world.add(eidB2, Health, { hp: 10, maxHp: 10 });
    const netIdB2 = hostB.share(eidB2, { kind: ENEMY_KIND });
    const seqAfterFailover = clientClaims.submit({
      target: netIdB2,
      damage: 10,
      step: 2,
      cause: 0,
      origin: 1,
      originRev: 0,
      proc: 0,
    });
    expect(seqAfterFailover).toBe(1);

    runAll(15);
    expect(clientSettled).toEqual([
      { order: 1, target: 1 },
      { order: 2, target: 2 },
      { order: 3, target: 3 },
      { order: 1, target: netIdB1 },
      { order: 2, target: netIdB2 },
    ]);
  });
});
