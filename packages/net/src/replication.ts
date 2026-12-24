import type { ComponentSchema, ComponentSnapshot, EntityId } from "@takten/ecs";
import { hashString } from "@takten/math";
import type { App, FrameClock } from "@takten/core";

import { ByteReader, ByteWriter, MalformedMessage, MAX_UINT64 } from "./bytes";
import { Delivery, type Told } from "./delivery";
import type { PeerAuth } from "./host";
import { Link, RateLimit } from "./link";
import { checkedInteger } from "./plugin";
import { readHello, readTiming, writeHello, writeTiming } from "./protocol";
import { Replicas, type Arrival, type Source } from "./replicas";
import {
  Networked,
  Replication,
  type NetMessage,
  type ReplicationConfig,
} from "./replicationPlugin";
import type { PredictionContext, PredictionSession } from "./predictionSession";
import type { ActionIdentity, EventIdentity, PredictionProfile } from "./prediction";
import { WorldMessage, controlBytes, readControl, readPrefix } from "./predictionWire";
import type { Values } from "./schemaCodec";
import { log } from "./session";
import { HOST, isCongested, type PeerId, type Transport, type TransportEvent } from "./transport";

const MAX_PACKET_BYTES = { lossy: 1100, lossless: 16 * 1024 };
/** Game messages to one machine. Who receives them allows a few more, because they can arrive closer together. */
const MESSAGES_PER_SECOND = 1000;
/** Game messages wait for each other this long at most, in milliseconds. */
const COLLECT_FOR = 15;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const SPECTATOR_PLAYER = -1;
// Reserved timing value on a zero-entity state. An acknowledgement uses the normal client step (0).
const IDLE_PROBE = 0xffff_ffff;

/** Welcome player byte indicating spectator admission (aligned with `NO_SEAT`). */
export const SPECTATOR_WELCOME = 0xff;

/** Explicit connection lifecycle role for replication peers. */
export type PeerRole =
  | { readonly phase: "pending_handshake" }
  | { readonly phase: "player"; readonly playerNum: number }
  | { readonly phase: "spectator" }
  | { readonly phase: "host" };

/** Monotonic room fence tracked by clients across reconnects and split failovers. */
export interface RoomFence {
  readonly roomId: string;
  readonly fenceEpoch: bigint;
  readonly roomIncarnation: string;
}

let nextDefaultIncarnation = 0;
let nextDefaultClientSeq = 0;

interface RuntimeClockGlobals {
  readonly crypto?: {
    readonly randomUUID?: () => string;
    readonly getRandomValues?: (array: Uint8Array) => Uint8Array;
  };
  readonly performance?: { readonly now?: () => number };
  readonly wx?: { readonly getPerformance?: () => { readonly now?: () => number } | undefined };
  readonly tt?: { readonly getPerformance?: () => { readonly now?: () => number } | undefined };
}

function generateDefaultClientId(clockNow?: number): string {
  const g = globalThis as RuntimeClockGlobals;
  if (typeof g.crypto?.randomUUID === "function") {
    return g.crypto.randomUUID();
  }
  if (typeof g.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    g.crypto.getRandomValues(bytes);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
      hex += (bytes[i] as number).toString(16).padStart(2, "0");
    }
    return hex;
  }
  const wallNow = Date.now();
  const wallMs = Number.isFinite(wallNow) ? Math.trunc(wallNow) : 0;
  const rawPerf =
    g.performance?.now?.() ??
    g.wx?.getPerformance?.()?.now?.() ??
    g.tt?.getPerformance?.()?.now?.();
  const perfTick =
    typeof rawPerf === "number" && Number.isFinite(rawPerf) ? Math.trunc(rawPerf * 1000) : 0;
  const clockTick =
    typeof clockNow === "number" && Number.isFinite(clockNow) ? Math.trunc(clockNow * 1000) : 0;
  return `client-${wallMs.toString(36)}-${perfTick.toString(36)}-${clockTick.toString(36)}-${(++nextDefaultClientSeq).toString(36)}`;
}

export interface WorldOptions {
  readonly transport: Transport;
  /** `platform.clock`. */
  readonly clock: Pick<FrameClock, "now">;
  /** Updates per second that this machine sends, 1 to 60. Default 20. */
  readonly rate?: number;
  /**
   * How many milliseconds in the past the entities of others are shown, so that there is always a next position to move
   * to. Default two updates of the machine they come from, and 30 ms.
   */
  readonly interpolationDelay?: number;
  /** Seconds without a sign of life before a peer is dropped. Default 5. */
  readonly timeout?: number;
}

export type WorldEvent =
  /** Host only. After `leave`, the host owns what was theirs. */
  | { readonly type: "join"; readonly player: number }
  | { readonly type: "leave"; readonly player: number; readonly reason: string }
  /** Client only: `player` is this machine's number from now on. */
  | { readonly type: "start"; readonly player: number }
  /** A complete predicted view may now accept control or show results. */
  | { readonly type: "activated"; readonly player: number; readonly control: boolean }
  /** Client only: this machine was admitted as a spectator. */
  | { readonly type: "spectating" }
  | { readonly type: "lost"; readonly reason: string };

type Handler = (values: Values, from: number, identity?: EventIdentity) => void;

export class Peer implements Source {
  expectedRoom: ExpectedRoom | undefined;
  writing = false;
  readonly inbound: { bytes: Uint8Array; at: number }[] = [];
  receivedAt = 0;
  inboundBytes = 0;
  clockOffset: number | undefined;
  interval = 50;
  /** Seconds of our own frames in which nothing we sent was answered. */
  unansweredFor = 0;
  lastReceivedAt: number;
  lastSentAt: number;
  awaitingSince: number | undefined;
  role: PeerRole;
  auth: PeerAuth | undefined;
  connectedAt: number;
  fence: RoomFence | undefined;
  client = "";
  cursor = 0;
  isGone = false;
  readonly delivery = new Delivery();
  /** By unreliable message: how many were sent, and the newest one that arrived. */
  readonly messagesSent = new Map<NetMessage, number>();
  readonly newestMessage = new Map<NetMessage, number>();
  /** Game messages that go out with the next frame. */
  readonly outbox = { reliable: new ByteWriter(), unreliable: new ByteWriter() };
  readonly sending: RateLimit;
  readonly receiving: RateLimit;

  constructor(
    readonly id: PeerId,
    readonly link: Link,
    now: number,
    role: PeerRole = { phase: "pending_handshake" },
    auth: PeerAuth | undefined = undefined,
  ) {
    this.role = role;
    this.auth = auth;
    this.connectedAt = now;
    this.lastReceivedAt = now;
    this.lastSentAt = now;
    this.sending = new RateLimit(MESSAGES_PER_SECOND, now);
    this.receiving = new RateLimit(MESSAGES_PER_SECOND * 1.5, now);
  }
}

/** The part of replication that host and clients share. */
export abstract class WorldSession {
  protected readonly config: ReplicationConfig;
  protected readonly replicas: Replicas;
  protected readonly writer = new ByteWriter();
  protected readonly clock: Pick<FrameClock, "now">;
  protected readonly interval: number;
  protected readonly rate: number;
  private readonly delay: number | undefined;
  private readonly timeout: number;
  private readonly handlers = new Map<NetMessage, Set<Handler>>();
  private readonly listeners = new Set<(event: WorldEvent) => void>();
  private readonly stepListeners = new Set<() => void>();
  private readonly closeListeners = new Set<() => void>();
  protected prediction?: PredictionSession;
  private session?: ReplicationConfig["session"];
  private lastFrameAt: number;
  private lastMessagesAt = -Infinity;
  private lastUpdateAt = -Infinity;
  private skipped = 0;
  private sent = 0;
  private congested = 0;
  private lastIntervalMs = 0;

  /** Managed frame sends, coalesced boundaries and individual congestion skips. */
  get snapshotStats() {
    return {
      rate: this.rate,
      sent: this.sent,
      skipped: this.skipped,
      congested: this.congested,
      lastIntervalMs: this.lastIntervalMs,
    };
  }

  constructor(
    protected readonly app: App,
    protected transport: Transport,
    options: WorldOptions,
    protected readonly managedStepRate?: number,
    protected readonly admission?: WorldAdmission,
  ) {
    const config = app.get(Replication);
    if (config.session) {
      throw new Error("[net] this App already has a session; close it first");
    }
    this.config = config;
    this.clock = options.clock;
    const profile = config.prediction;
    if (profile && options.rate !== undefined && options.rate !== profile.snapshotRate)
      throw new Error(
        "[net] rate " +
          options.rate +
          " conflicts with predicted snapshotRate " +
          profile.snapshotRate,
      );
    this.rate = checkedInteger("rate", options.rate ?? profile?.snapshotRate ?? 20, 1, 60);
    this.interval = 1000 / this.rate;
    this.delay = options.interpolationDelay;
    this.timeout = options.timeout ?? 5;
    this.replicas = new Replicas(app.world, config.components);
    this.lastFrameAt = this.clock.now();
  }

  /** Commit only after the subclass has validated its options and subscribed. */
  protected activate(): void {
    this.session = this.config.session = {
      beforeStep: () => this.beforeStep(),
      frame: () => {
        if (this.managedStepRate || this.app.executionPhase === "playing") this.frame();
      },
      close: () => this.close("the game was closed"),
    };
  }

  get predicted() {
    return !!this.config.prediction;
  }
  protected abstract subscribe(): void;
  protected abstract get role(): "host" | "client";
  protected spawn(_eid: EntityId, _kind: number): void {}

  /** @internal Called by a compiled declaration before subscribing to a transport. */
  bindPrediction<T extends PredictionSession>(
    role: "host" | "client",
    profile: PredictionProfile,
    make: (context: PredictionContext) => T,
  ): T {
    if (this.prediction) throw new Error("[net] prediction already bound");
    if (!this.predicted) throw new Error("[net] ordinary replication cannot bind prediction");
    if (!this.session || this.config.session !== this.session)
      throw new Error("[net] closed prediction session");
    try {
      if (this.role !== role || profile !== this.config.prediction)
        throw new Error("[net] wrong prediction role or declaration");
      const binding = make({
        app: this.app,
        config: this.config,
        profile,
        admission: this.admission,
        replicas: this.replicas,
        transport: () => this.transport,
        clientPhase: (phase) => {
          if (this.player === undefined) return;
          if (phase !== "ended") this.transport.onClientPhase?.(phase, this.player);
          if (phase === "playing" || phase === "ended")
            this.emit({ type: "activated", player: this.player, control: phase === "playing" });
        },
        now: () => this.clock.now(),
        drain: () => this.drain(),
        drop: (peer, reason) => this.drop(peer, reason),
        spawn: (eid, kind) => this.spawn(eid, kind),
        scan: (now) => {
          this.beforeUpdate();
          this.replicas.scan(HOST, now);
        },
        dispatch: ({ message, values, identity }) => {
          for (const handler of this.handlers.get(message) ?? []) handler(values, HOST, identity);
        },
      });
      this.prediction = binding;
      if (binding.commit)
        this.onClose(this.app.onAfterStep(() => binding.commit?.(), { committed: true }));
      this.subscribe();
      return binding;
    } catch (error) {
      this.close("failed to bind prediction");
      throw error;
    }
  }

  /** This machine's player number: 0 for the host, undefined until the host gave one. */
  abstract get player(): number | undefined;
  protected abstract get peers(): Iterable<Peer>;
  protected abstract drop(peer: Peer, reason: string): void;
  protected abstract receive(peer: Peer, type: number, r: ByteReader): void;

  onEvent(listener: (event: WorldEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** @internal Runs before each fixed simulation step on this App. */
  onBeforeStep(listener: () => void): () => void {
    this.stepListeners.add(listener);
    return () => this.stepListeners.delete(listener);
  }

  /** @internal Runs synchronously when `close()` ends the session. */
  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /**
   * Handles messages of one kind. `from` is the player who sent it, which the sender cannot fake. Everything in `values`
   * can be: check it. Called between steps.
   */
  onMessage<S extends ComponentSchema>(
    message: NetMessage<S>,
    handler: (values: ComponentSnapshot<S>, from: number, identity: EventIdentity) => void,
  ): () => void {
    const key = message as unknown as NetMessage;
    this.indexOf(key);
    const set = this.handlers.get(key) ?? new Set<Handler>();
    this.handlers.set(key, set);
    set.add(handler as unknown as Handler);
    return () => set.delete(handler as unknown as Handler);
  }

  /** The shared entity with this id, on this machine. */
  entity(id: number): EntityId | undefined {
    const replica = this.replicas.byId.get(id);
    if (!replica || replica.dead) return undefined;
    const { world } = this.app;
    return world.isAlive(replica.eid) && world.has(replica.eid, Networked)
      ? replica.eid
      : undefined;
  }

  /**
   * Others see the entity at its next position at once, instead of moving there: after a teleport or a respawn.
   * Only has an effect on the machine that decides about the entity.
   */
  jump(eid: EntityId): void {
    const replica = this.replicas.of(eid);
    if (!replica) throw new Error(`[net] entity ${eid} is not shared`);
    if (replica.owner === this.player) {
      replica.jumps = (replica.jumps + 1) & 0xff;
      if (this.predicted)
        replica.versions.forEach((v, i) => {
          replica.versions[i] = v + 1;
        });
    }
  }

  /** Ends the session. The entities stay. */
  close(reason = "left the game"): void {
    if (!this.session || this.config.session !== this.session) return;
    this.config.session = undefined;
    this.session = undefined;
    try {
      this.prediction?.close();
      if (this.predicted) this.listeners.clear();
      for (const peer of this.peers) {
        peer.inbound.length = peer.inboundBytes = 0;
        peer.delivery.resetParts();
      }
      for (const listener of this.closeListeners) listener();
      this.closeListeners.clear();
      this.stepListeners.clear();
      this.handlers.clear();
      for (const peer of this.peers) this.sendMessages(peer);
    } finally {
      this.transport.close(reason);
    }
  }

  protected emit(event: WorldEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  protected newPeer(
    id: PeerId,
    role: PeerRole = { phase: "pending_handshake" },
    auth?: PeerAuth,
  ): Peer {
    const now = this.clock.now();
    return new Peer(id, new Link(0, 400, now), now, role, auth);
  }

  /** Puts a game message into the next ones that go out. */
  protected sendMessage(peer: Peer, message: NetMessage, bytes: Uint8Array): void {
    if (!peer.sending.take(this.clock.now())) {
      throw new Error(
        `[net] more than ${MESSAGES_PER_SECOND} messages per second to one machine, the last one "${message.name}"`,
      );
    }
    const w = message.reliable ? peer.outbox.reliable : peer.outbox.unreliable;
    const { lossy, lossless } = MAX_PACKET_BYTES;
    const most = this.transport.lossy && !message.reliable ? lossy : lossless;
    if (w.length > 0 && w.length + 5 + bytes.length > most) this.sendMessages(peer);
    if (peer.isGone) return;
    if (w.length && w.length + 5 + bytes.length > most) {
      if (message.reliable) this.drop(peer, "reliable message capacity exceeded");
      return;
    }
    if (w.length === 0) w.u8(WorldMessage.messages);
    w.u8(this.indexOf(message));
    if (!message.reliable) {
      const number = (peer.messagesSent.get(message) ?? 0) + 1;
      peer.messagesSent.set(message, number);
      w.u32(number);
    }
    w.raw(bytes);
  }

  protected sendMessages(peer: Peer): void {
    const { id, outbox } = peer;
    if (peer.isGone || this.transport.isBackpressured?.(id)) return;
    const { reliable, unreliable } = outbox;
    if (reliable.length > 0) {
      const bytes = reliable.bytes().slice();
      reliable.reset();
      const result = this.transport.send(id, bytes, true);
      if (peer.isGone) return;
      if (result === "closed" || result === "dropped")
        return this.drop(peer, "reliable send declined");
    }
    if (unreliable.length > 0 && !isCongested(this.transport, id)) {
      const bytes = unreliable.bytes().slice();
      unreliable.reset();
      if (this.transport.send(id, bytes, false) === "closed" && !peer.isGone)
        this.drop(peer, "message connection closed");
    } else unreliable.reset();
  }

  protected readMessages(peer: Peer, r: ByteReader, from: number): void {
    const received: (() => void)[] = [];
    while (r.remaining > 0) received.push(this.readMessage(peer, r, from));
    // A handler may remove the player.
    for (const handle of received) if (!peer.isGone) handle();
  }

  private readMessage(peer: Peer, r: ByteReader, from: number): () => void {
    if (!peer.receiving.take(this.clock.now())) throw new MalformedMessage("too many messages");
    const message = this.config.messages[r.u8()];
    if (!message) throw new MalformedMessage("an unknown message");
    const number = message.reliable ? undefined : r.u32();
    const values = message.codec.decode(r.raw(message.codec.byteLength));
    return () => {
      if (number !== undefined) {
        if (number <= (peer.newestMessage.get(message) ?? 0)) return;
        peer.newestMessage.set(message, number);
      }
      for (const handler of this.handlers.get(message) ?? []) handler(values, from);
    };
  }

  /** Undefined for a state packet that a newer one has overtaken. */
  protected readStateHeader(
    peer: Peer,
    r: ByteReader,
  ): (Arrival & { readonly step: number }) | undefined {
    const now = this.clock.now();
    const timing = readTiming(r);
    peer.link.receiveTiming(timing, now);
    const rate = r.u8();
    if (rate < 1 || rate > 60) throw new MalformedMessage(`${rate} updates per second`);
    const { isNewest, hasAnswer } = peer.delivery.readHeader(r);
    if (hasAnswer) {
      peer.unansweredFor = 0;
      peer.awaitingSince = peer.delivery.isUnanswered ? now : undefined;
    }
    if (!isNewest) return undefined;
    peer.interval = 1000 / rate;
    const offset = timing.sentAt - now;
    peer.clockOffset =
      peer.clockOffset === undefined || Math.abs(offset - peer.clockOffset) > 1000
        ? offset
        : peer.clockOffset + (offset - peer.clockOffset) * 0.1;
    return { time: timing.sentAt, now, step: timing.step };
  }

  /** Reads a message and drops the peer if it makes no sense. */
  protected handle(peer: Peer, bytes: Uint8Array): void {
    if (peer.writing || (this.predicted && peer.role.phase !== "pending_handshake")) {
      if (peer.inbound.length >= 64 || peer.inboundBytes + bytes.length > 65536) {
        this.drop(peer, "inbound queue exceeds 64 frames or 65536 bytes");
        return;
      }
      peer.inbound.push({ bytes: new Uint8Array(bytes), at: this.clock.now() });
      peer.inboundBytes += bytes.length;
      return;
    }
    this.parse(peer, bytes);
  }

  private drain() {
    for (const peer of this.peers) {
      const batch = peer.inbound.splice(0);
      peer.inboundBytes = 0;
      for (const { bytes, at } of batch) {
        peer.receivedAt = at;
        if (peer.isGone || !this.session) break;
        this.parse(peer, bytes);
      }
    }
  }

  private parse(peer: Peer, bytes: Uint8Array) {
    try {
      const now = this.clock.now();
      if (this.managedStepRate && this.expired(peer, now)) return;
      peer.link.accept(bytes, now);
      peer.lastReceivedAt = now;
      const r = new ByteReader(bytes);
      this.receive(peer, r.u8(), r);
    } catch (error) {
      if (!(error instanceof MalformedMessage)) throw error;
      this.drop(peer, `broke the protocol: ${error.message}`);
    }
  }

  private indexOf(message: NetMessage): number {
    const index = this.config.messages.indexOf(message);
    if (index < 0) throw new Error(`[net] message "${message.name}" is not in replicationPlugin`);
    return index;
  }

  protected get simulationViewer(): number | undefined {
    return this.player;
  }

  private beforeStep(): void {
    if (this.predicted) {
      if (this.role === "host") this.drain();
      this.prediction?.beforeStep?.();
      for (const listener of this.stepListeners) listener();
      return;
    }
    const viewer = this.simulationViewer;
    if (viewer !== undefined) {
      const delayOf = ({ interval }: Source) => this.delay ?? 2 * interval + 30;
      this.replicas.interpolate(viewer, this.clock.now(), delayOf);
    }
    for (const listener of this.stepListeners) listener();
  }

  /** Service a waiting room without advancing simulation or running presentation callbacks. */
  pumpPrediction(): void {
    if (!this.prediction || !this.session) return;
    this.prediction.beginFrame?.();
    this.frame();
  }

  private expired(peer: Peer, now: number) {
    if (peer.role.phase === "pending_handshake") return false;
    if (now - peer.lastReceivedAt >= this.timeout * 1000) this.drop(peer, "timed out");
    else if (peer.awaitingSince !== undefined && now - peer.awaitingSince >= this.timeout * 1000)
      this.drop(peer, "ignores what it is sent");
    else return false;
    return true;
  }

  private frame(): void {
    const now = this.clock.now();
    this.beforeFrame(now);
    if (this.predicted) {
      if (this.role === "host") this.drain();
      this.prediction?.frame();
      return;
    }
    const seconds = Math.min(0.25, (now - this.lastFrameAt) / 1000);
    this.lastFrameAt = now;
    for (const peer of Array.from(this.peers)) {
      if (this.managedStepRate) {
        this.expired(peer, now);
        continue;
      }
      peer.link.silentFor += seconds;
      peer.unansweredFor = peer.delivery.isUnanswered ? peer.unansweredFor + seconds : 0;
      if (peer.link.silentFor > this.timeout) this.drop(peer, "timed out");
      // Otherwise everything that was ever destroyed would be kept for them.
      else if (peer.unansweredFor > this.timeout) this.drop(peer, "ignores what it is sent");
    }
    if (this.managedStepRate || now - this.lastMessagesAt >= COLLECT_FOR) {
      this.lastMessagesAt = now;
      for (const peer of this.peers) this.sendMessages(peer);
    }
    const viewer = this.simulationViewer;
    if (viewer === undefined) return;
    const stepRate = this.managedStepRate;
    if (stepRate) {
      const boundary = (tick: number) => Math.floor((tick * this.rate) / stepRate);
      const crossed = boundary(this.app.stepIndex) - boundary(this.app.frameStepStart);
      if (!crossed) {
        for (const peer of this.peers) {
          // An empty state carries the ordinary timing and delivery acknowledgements only.
          if (now - peer.lastSentAt >= 1000) this.sendState(peer, SPECTATOR_PLAYER, now);
        }
        return;
      }
      this.skipped += crossed - 1;
    } else if (now - this.lastUpdateAt < this.interval * 0.9) return;
    if (!stepRate) this.lastUpdateAt = now;
    this.beforeUpdate();
    if (viewer >= 0) this.replicas.scan(viewer, now);
    let published = false;
    for (const peer of this.peers) {
      switch (peer.role.phase) {
        case "pending_handshake":
          break;
        case "player":
        case "spectator":
        case "host":
          if (this.sendState(peer, viewer, now)) published = true;
          else this.congested++;
          break;
      }
    }
    if (published && stepRate) {
      if (this.lastUpdateAt !== -Infinity) this.lastIntervalMs = now - this.lastUpdateAt;
      this.lastUpdateAt = now;
      this.sent++;
    }
  }

  protected beforeFrame(_now: number): void {}
  protected beforeUpdate(): void {}
  protected readonly isVisible: WorldHostOptions["isVisible"];
  protected readonly isVisibleSpectator: WorldHostOptions["isVisibleSpectator"];

  protected sendState(peer: Peer, self: number, now: number): boolean {
    if (peer.writing || peer.isGone || isCongested(this.transport, peer.id)) return false;
    const { lossy } = this.transport;
    const w = this.writer.reset().u8(WorldMessage.state);
    const step = this.managedStepRate ? (self < 0 ? IDLE_PROBE : this.app.stepIndex) : 0;
    writeTiming(w, peer.link.timing(step, now));
    w.u8(this.rate);
    peer.delivery.writeHeader(w);
    let next = peer.cursor;
    const removed: number[] = [];
    const introduced: number[] = [];
    const told: Told[] = [];
    if (self < 0) {
      // Spectator client sends a zero-entity control tail to keep link/RTT and packet ACKs alive.
      w.u8(0);
    } else {
      const peerPlayer =
        peer.role.phase === "player"
          ? peer.role.playerNum
          : peer.role.phase === "spectator"
            ? SPECTATOR_PLAYER
            : HOST;
      const { isVisible, isVisibleSpectator } = this;
      next = this.replicas.write(w, peer.delivery, told, removed, introduced, {
        peerPlayer,
        self,
        cursor: peer.cursor,
        budget: lossy ? MAX_PACKET_BYTES.lossy : MAX_PACKET_BYTES.lossless,
        now,
        resendAfter: (peer.link.rtt ?? 200) * 1.25 + this.interval,
        isVisible:
          peer.role.phase === "spectator"
            ? isVisibleSpectator
              ? (eid, had) => isVisibleSpectator(eid, had)
              : undefined
            : isVisible && peer.role.phase === "player"
              ? (eid, had) => isVisible(eid, peerPlayer, had)
              : undefined,
      });
    }
    peer.writing = true;
    try {
      const result = this.transport.send(peer.id, w.bytes(), false);
      if (peer.isGone) return false;
      if (result === "closed") this.drop(peer, "state connection closed");
      if (result === "closed" || result === "dropped") return false;
      this.replicas.acceptState(peer.delivery, told, removed, introduced, now);
      peer.cursor = next;
      peer.lastSentAt = now;
      peer.awaitingSince ??= now;
      return true;
    } finally {
      peer.writing = false;
      if (!peer.isGone && peer.inbound.length) this.drain();
    }
  }
}

/** The room owner commits membership synchronously and publishes after both maps agree. */
export interface WorldAdmission {
  attach(auth: PeerAuth, peer: PeerId): boolean;
  promotePending(auth: PeerAuth, peer: PeerId): (() => void) | undefined;
  disconnected(auth: PeerAuth, peer: PeerId): void;
  ready(peer: PeerId): boolean;
  canPlace(): boolean;
  controlGeneration(seat: number, advance: boolean): number;
}

export interface WorldHostOptions extends WorldOptions {
  readonly admission?: WorldAdmission;
  /** @internal Host publishes by committed frame boundaries at this simulation rate. */
  readonly managedStepRate?: number;
  /** Most players, the host included, 1 to 64. Default 8. */
  readonly maxPlayers?: number;
  /** Maximum concurrent spectators (0 to 64). Defaults to 0 when `isVisible` is set without `isVisibleSpectator`, else 4. */
  readonly maxSpectators?: number;
  /**
   * Which entities a player gets, e.g. those near them: the others do not exist on their machine and cost no traffic.
   * Asked for every entity, player and update; players always get what they own. `had` says whether they have it now:
   * let them keep it a little longer than it takes to get it, or it comes and goes at the border.
   */
  readonly isVisible?: (eid: EntityId, player: number, had: boolean) => boolean;
  /** Visibility filter for spectators; required when `isVisible` is set and `maxSpectators > 0`. */
  readonly isVisibleSpectator?: (eid: EntityId, had: boolean) => boolean;
  /** Authoritative peer identity resolver; when set, `Hello.client` and `Hello.spectator` are ignored. */
  readonly resolvePeerAuth?: (peer: PeerId) => PeerAuth | null | undefined;
  /** Authoritative monotonic room fence epoch written into `welcome` (`>= 1n`). Default `1n`. */
  readonly fenceEpoch?: bigint;
  /** Authoritative room incarnation identifier written into `welcome`. */
  readonly roomIncarnation?: string;
  /** Grace window (ms) preserving disconnected player slot and entity ownership before `leave`. */
  readonly gracePeriodMs?: number;
  /** Maximum ms a connection may stay in `pending_handshake` before being dropped. Default `5000`. */
  readonly handshakeTimeoutMs?: number;
  /** Maximum simultaneous connections awaiting `hello`. */
  readonly maxPendingHandshakes?: number;
}

type PlayerSlot =
  | {
      readonly state: "connected";
      readonly playerNum: number;
      readonly playerId: string;
      readonly peerId: PeerId;
      readonly connectionGen: number;
    }
  | {
      readonly state: "suspended";
      readonly playerNum: number;
      readonly playerId: string;
      readonly connectionGen: number;
      readonly authoritative: boolean;
      readonly reason: string;
      readonly graceUntil: number;
    };

class HostWorld extends WorldSession {
  protected get role() {
    return "host" as const;
  }
  readonly player = HOST;
  protected override readonly isVisible: WorldHostOptions["isVisible"];
  protected override readonly isVisibleSpectator: WorldHostOptions["isVisibleSpectator"];
  protected readonly peersById = new Map<PeerId, Peer>();
  private readonly pendingHandshakes = new Map<PeerId, Peer>();
  private readonly committedGenByPlayer = new Map<string, number>();
  private readonly slotsByPlayerId = new Map<string, PlayerSlot>();
  private readonly maxPlayers: number;
  private readonly maxSpectators: number;
  private readonly resolvePeerAuth: WorldHostOptions["resolvePeerAuth"];
  private readonly fenceEpoch: bigint;
  private readonly roomIncarnation: string;
  private readonly gracePeriodMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly maxPendingHandshakes: number;
  private nextId = 1;

  constructor(app: App, options: WorldHostOptions) {
    super(app, options.transport, options, options.managedStepRate, options.admission);
    if (options.admission && !options.resolvePeerAuth)
      throw new Error("[net] managed admission requires authenticated peers");
    if (this.predicted && (options.isVisible || !options.resolvePeerAuth || options.maxSpectators))
      throw new Error(
        "[net] predicted host requires resolvePeerAuth, priority only and maxSpectators=0",
      );
    this.maxPlayers = checkedInteger("maxPlayers", options.maxPlayers ?? 8, 1, 64);
    const explicitMaxSpectators =
      options.maxSpectators !== undefined
        ? checkedInteger("maxSpectators", options.maxSpectators, 0, 64)
        : undefined;
    if (options.isVisible && !options.isVisibleSpectator) {
      if (explicitMaxSpectators !== undefined && explicitMaxSpectators > 0) {
        throw new Error(
          "[net] maxSpectators > 0 with isVisible requires isVisibleSpectator to isolate spectator visibility",
        );
      }
      this.maxSpectators = 0;
    } else {
      this.maxSpectators = explicitMaxSpectators ?? (this.predicted ? 0 : 4);
    }
    this.isVisible = options.isVisible;
    this.isVisibleSpectator = options.isVisibleSpectator;
    this.resolvePeerAuth = options.resolvePeerAuth;
    this.fenceEpoch = options.fenceEpoch ?? 1n;
    if (
      typeof this.fenceEpoch !== "bigint" ||
      this.fenceEpoch < 1n ||
      this.fenceEpoch > MAX_UINT64
    ) {
      throw new RangeError(
        `[net] fenceEpoch must be a bigint in 1n..${MAX_UINT64}, got ${String(this.fenceEpoch)}`,
      );
    }
    this.roomIncarnation = options.roomIncarnation ?? `host-${++nextDefaultIncarnation}`;
    if (this.roomIncarnation.length < 1 || this.roomIncarnation.length > 255) {
      throw new Error("[net] roomIncarnation must be 1..255 UTF-16 code units");
    }
    this.gracePeriodMs = options.gracePeriodMs ?? (options.resolvePeerAuth ? 30_000 : 0);
    if (!Number.isFinite(this.gracePeriodMs) || this.gracePeriodMs < 0) {
      throw new RangeError(`[net] gracePeriodMs must be >= 0, got ${this.gracePeriodMs}`);
    }
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    if (!Number.isFinite(this.handshakeTimeoutMs) || this.handshakeTimeoutMs <= 0) {
      throw new RangeError(`[net] handshakeTimeoutMs must be > 0, got ${this.handshakeTimeoutMs}`);
    }
    this.maxPendingHandshakes = checkedInteger(
      "maxPendingHandshakes",
      options.maxPendingHandshakes ?? this.maxPlayers + this.maxSpectators + 8,
      1,
      256,
    );
    if (this.managedStepRate) {
      this.onClose(
        this.onBeforeStep(() => {
          this.staged = [];
        }),
      );
      this.onClose(() => {
        this.staged = undefined;
      });
    }
    this.activate();
    if (!this.predicted) this.subscribe();
  }

  protected subscribe() {
    this.onClose(this.transport.onEvent((event) => this.receiveEvent(event)));
  }

  protected get peers(): Iterable<Peer> {
    return this.peersById.values();
  }

  get players(): readonly { readonly player: number; readonly rtt: number | undefined }[] {
    const others = [...this.peersById.values()].flatMap(({ role, link }) =>
      role.phase === "player" ? [{ player: role.playerNum, rtt: link.rtt }] : [],
    );
    return [{ player: HOST, rtt: undefined }, ...others].sort((a, b) => a.player - b.player);
  }

  /** Whether `id` has already been assigned by `share` on this host (even if the entity was since destroyed). */
  wasShared(id: number): boolean {
    return Number.isInteger(id) && id >= 1 && id < this.nextId;
  }

  /**
   * Makes an entity exist on every machine, with the components it has now. `owner` decides about it from then on.
   * Returns its id.
   */
  share(eid: EntityId, { owner = HOST, kind = 0 } = {}): number {
    if (this.predicted && owner !== HOST)
      throw new Error("[net] predicted entities are host-owned");
    if (this.nextId > 0xffffffff) throw new RangeError("[net] network id exhausted");
    this.checkPlayer(owner);
    if (this.replicas.of(eid)) throw new Error(`[net] entity ${eid} is shared already`);
    const id = this.nextId++;
    this.replicas.capture(this.replicas.add(id, eid, owner, kind), this.clock.now());
    return id;
  }

  /** Lets another player decide about a shared entity. */
  setOwner(eid: EntityId, owner: number): void {
    if (this.predicted) throw new Error("[net] predicted entities are host-owned");
    const replica = this.replicas.of(eid);
    if (!replica) throw new Error(`[net] entity ${eid} is not shared`);
    this.checkPlayer(owner);
    if (replica.owner === owner) return;
    // What the host wrote since the last update is still its own decision.
    if (replica.owner === HOST) this.replicas.capture(replica, this.clock.now());
    const concerned = [...this.peersById.values()].filter(
      ({ role }) =>
        role.phase === "player" && (role.playerNum === owner || role.playerNum === replica.owner),
    );
    this.replicas.setOwner(replica, owner, concerned);
    if (this.app.world.isAlive(eid)) this.app.world.setField(eid, Networked, "owner", owner);
  }

  private staged: (() => void)[] | undefined;

  /** @internal Release results only once the manager has returned from App.step, including late hooks. */
  commitStep() {
    const staged = this.staged;
    this.staged = undefined;
    if (!staged) return;
    for (const publish of staged) publish();
    for (const peer of this.peers) this.sendMessages(peer);
  }

  /** Without `to`, every other active player and spectator gets it. */
  send<S extends ComponentSchema>(
    message: NetMessage<S>,
    values: ComponentSnapshot<S>,
    to?: number,
    action?: ActionIdentity,
  ): void {
    if (this.predicted) {
      if (!action || !to || !this.prediction?.outcome)
        throw new Error("[net] predicted outcomes require a bound host, recipient and action");
      this.prediction.outcome(message, values as Values, to, action);
      return;
    }
    const bytes = message.codec.encode(values as Values, "message");
    if (this.staged) {
      this.staged.push(() => this.sendEncoded(message as unknown as NetMessage, bytes, to));
      return;
    }
    this.sendEncoded(message as unknown as NetMessage, bytes, to);
  }

  private sendEncoded(message: NetMessage, bytes: Uint8Array, to?: number) {
    for (const peer of this.peersById.values()) {
      if (peer.role.phase !== "player" && peer.role.phase !== "spectator") continue;
      if (to !== undefined && (peer.role.phase !== "player" || peer.role.playerNum !== to))
        continue;
      this.sendMessage(peer, message, bytes);
    }
  }

  /** @internal Discard the exact pending candidate before a transport can reenter. */
  cancelPending(peer: PeerId, auth: PeerAuth, reason: string) {
    const pending = this.pendingHandshakes.get(peer);
    if (!pending || pending.auth !== auth) return;
    this.pendingHandshakes.delete(peer);
    pending.isGone = true;
    this.transport.disconnect(peer, reason);
  }

  /** @internal Only a frozen room owner can change an authenticated seat's life. */
  setSeatLife(seat: number, life: "observing" | "active" | "retired") {
    return this.prediction?.setSeatLife?.(seat, life) ?? false;
  }

  kick(player: number, reason: string): void {
    if (!Number.isInteger(player) || player <= HOST || player >= this.maxPlayers) return;
    this.evictPlayerSeat(player, reason);
  }

  /**
   * Releases an occupied or grace-reserved remote player seat (`1 .. maxPlayers - 1`),
   * clearing reconnection grace and `slotsByPlayerId`, evicting any bound peer or pending
   * handshake, and returning owned entities to `HOST`. Returns `false` for `HOST` (`0`),
   * out-of-range seats, or already-vacant seats.
   */
  releaseSeat(seat: number, reason = "seat released"): boolean {
    if (!Number.isInteger(seat) || seat <= HOST || seat >= this.maxPlayers) {
      return false;
    }
    return this.evictPlayerSeat(seat, reason);
  }

  private evictPlayerSeat(playerNum: number, reason: string): boolean {
    let released = false;
    const evictedPlayerIds = new Set<string>();
    for (const peer of Array.from(this.peersById.values())) {
      if (peer.role.phase !== "player" || peer.role.playerNum !== playerNum) continue;
      if (peer.auth) evictedPlayerIds.add(peer.auth.playerId);
      const key = this.slotKeyForPeer(peer);
      if (key !== undefined) this.slotsByPlayerId.delete(key);
      this.drop(peer, reason);
      this.releasePlayerEntities(playerNum, reason);
      released = true;
    }
    for (const [key, slot] of Array.from(this.slotsByPlayerId.entries())) {
      if (slot.playerNum !== playerNum) continue;
      evictedPlayerIds.add(key);
      if (slot.state === "suspended") {
        this.releaseSuspendedSlot(key, slot, reason);
      } else {
        this.slotsByPlayerId.delete(key);
        this.releasePlayerEntities(slot.playerNum, reason);
      }
      released = true;
    }
    if (this.admission) return released;
    for (const [pendingId, pending] of Array.from(this.pendingHandshakes.entries())) {
      const pendingAuth = pending.auth;
      const matchesSeat = pendingAuth?.seat === playerNum;
      const matchesPlayer = pendingAuth !== undefined && evictedPlayerIds.has(pendingAuth.playerId);
      if (!matchesSeat && !matchesPlayer) continue;
      if (pendingAuth) {
        const committed = this.committedGenByPlayer.get(pendingAuth.playerId) ?? 0;
        if (pendingAuth.connectionGen > committed) {
          this.committedGenByPlayer.set(pendingAuth.playerId, pendingAuth.connectionGen);
        }
      }
      this.pendingHandshakes.delete(pendingId);
      pending.isGone = true;
      this.transport.disconnect(pendingId, reason);
      released = true;
    }
    return released;
  }

  protected override beforeFrame(now: number): void {
    if (this.admission) return;
    for (const pending of Array.from(this.pendingHandshakes.values())) {
      if (now - pending.connectedAt >= this.handshakeTimeoutMs) {
        this.pendingHandshakes.delete(pending.id);
        pending.isGone = true;
        this.transport.disconnect(pending.id, "handshake timed out");
      }
    }
    for (const [playerId, slot] of Array.from(this.slotsByPlayerId.entries())) {
      if (slot.state !== "suspended" || now < slot.graceUntil) continue;
      // Double-check both slot identity and committed generation before releasing ownership.
      if (this.slotsByPlayerId.get(playerId) !== slot) continue;
      if (slot.authoritative && this.committedGenByPlayer.get(playerId) !== slot.connectionGen) {
        continue;
      }
      this.releaseSuspendedSlot(playerId, slot);
    }
  }

  protected override beforeUpdate(): void {
    const { world } = this.app;
    for (const replica of this.replicas.byId.values()) {
      if (!replica.dead && !(world.isAlive(replica.eid) && world.has(replica.eid, Networked))) {
        replica.dead = true;
      }
      if (
        replica.dead &&
        this.replicas.isForgettable(replica, this.peersById.values()) &&
        !this.prediction?.retainsReplica?.(replica.id)
      ) {
        this.replicas.delete(replica);
      }
    }
  }

  protected drop(peer: Peer, reason: string): void {
    this.sendMessages(peer);
    this.transport.disconnect(peer.id, reason);
    this.forget(peer.id, reason);
  }

  protected receive(peer: Peer, type: number, r: ByteReader): void {
    switch (peer.role.phase) {
      case "pending_handshake": {
        if (type !== WorldMessage.hello) {
          throw new MalformedMessage("it did not introduce itself");
        }
        this.promotePending(peer, r);
        return;
      }
      case "player": {
        const playerNum = peer.role.playerNum;
        if (this.prediction) return this.prediction.receive(peer, type, r);
        if (type === WorldMessage.control && this.admission) {
          const header = readPrefix(r);
          const { op, gen, value } = readControl(r);
          if (
            op !== "ready" ||
            gen ||
            header.step ||
            value !== hashString(this.config.fingerprint) ||
            !peer.delivery.validate(header) ||
            !this.admission.ready(peer.id)
          )
            throw new MalformedMessage("invalid ready");
          peer.delivery.receive(header);
          return;
        }
        if (this.admission?.canPlace() === false) return;
        if (type === WorldMessage.state) {
          const arrival = this.readStateHeader(peer, r);
          if (!arrival) return;
          this.replicas.readFromClient(r, playerNum, peer, peer.delivery, arrival);
          r.end();
        } else if (type === WorldMessage.messages) {
          this.readMessages(peer, r, playerNum);
        } else {
          throw new MalformedMessage(`unknown message ${type}`);
        }
        return;
      }
      case "spectator": {
        if (type === WorldMessage.state) {
          this.readStateHeader(peer, r);
          const count = r.u8();
          if (count !== 0) throw new MalformedMessage("spectators cannot send entities");
          r.end();
        } else if (type === WorldMessage.messages) {
          throw new MalformedMessage("spectators cannot send messages");
        } else {
          throw new MalformedMessage(`unknown message ${type}`);
        }
        return;
      }
      case "host":
        throw new MalformedMessage("unexpected host role on server peer");
    }
  }

  private promotePending(peer: Peer, r: ByteReader): void {
    const auth = peer.auth;
    const hello = readHello(r);
    if (typeof hello === "string") return this.drop(peer, hello);
    if (hello.fingerprint !== this.config.fingerprint) {
      return this.drop(peer, "the client runs another version of the game");
    }

    if (this.predicted && (hello.spectator || auth?.role !== "player"))
      return this.drop(peer, "predicted sessions require an authenticated player");
    if (auth) {
      const committed = this.committedGenByPlayer.get(auth.playerId) ?? 0;
      if (auth.connectionGen <= committed) {
        return this.drop(peer, "stale connection generation");
      }
      const existingSpec = this.findActiveSpectatorByPlayerId(auth.playerId);
      const slot = this.slotsByPlayerId.get(auth.playerId);
      const previous = slot?.state === "connected" ? this.peersById.get(slot.peerId) : existingSpec;
      let playerNum: number | undefined;
      if (auth.role === "spectator") {
        if (this.countSpectators(existingSpec) >= this.maxSpectators)
          return this.drop(peer, "there are enough spectators");
      } else {
        playerNum = auth.seat ?? slot?.playerNum ?? this.findFreePlayerNum();
        if (playerNum === undefined) return this.drop(peer, "the game is full");
        if (slot && slot.playerNum !== playerNum)
          return this.drop(peer, "seat mismatch for player");
        for (const [id, other] of this.slotsByPlayerId) {
          if (id !== auth.playerId && other.playerNum === playerNum)
            return this.drop(peer, "seat is taken by another player");
        }
      }

      const publish = this.admission?.promotePending(auth, peer.id);
      if (this.admission && !publish) return this.drop(peer, "admission expired or revoked");
      this.pendingHandshakes.delete(peer.id);
      this.committedGenByPlayer.set(auth.playerId, auth.connectionGen);
      if (previous) {
        this.peersById.delete(previous.id);
        previous.isGone = true;
      }
      peer.client = auth.playerId;
      this.peersById.set(peer.id, peer);
      if (playerNum === undefined) {
        peer.role = { phase: "spectator" };
        this.slotsByPlayerId.delete(auth.playerId);
      } else {
        peer.role = { phase: "player", playerNum };
        this.slotsByPlayerId.set(auth.playerId, {
          state: "connected",
          playerNum,
          playerId: auth.playerId,
          peerId: peer.id,
          connectionGen: auth.connectionGen,
        });
      }
      this.prediction?.joined(peer);
      publish?.();
      if (previous) this.detachOldPeer(previous, "connected again");
      if (slot && playerNum === undefined)
        this.releasePlayerEntities(slot.playerNum, "switched to spectator");
      if (!peer.isGone && !slot && playerNum !== undefined) {
        log.info("Player {player} joined", { player: playerNum });
        this.emit({ type: "join", player: playerNum });
      }
      if (!peer.isGone) this.sendWelcome(peer, playerNum ?? SPECTATOR_WELCOME);
      return;
    }

    // Unauthenticated mode (for local games and tests without `resolvePeerAuth`).
    if (hello.spectator) {
      if (this.countSpectators() >= this.maxSpectators) {
        return this.drop(peer, "there are enough spectators");
      }
      this.pendingHandshakes.delete(peer.id);
      peer.client = hello.client;
      peer.role = { phase: "spectator" };
      this.peersById.set(peer.id, peer);
      this.sendWelcome(peer, SPECTATOR_WELCOME);
      return;
    }

    const slotKey = hello.client ? `client:${hello.client}` : `peer:${peer.id}`;
    const existingSlot = hello.client ? this.slotsByPlayerId.get(slotKey) : undefined;
    const oldPeer =
      existingSlot?.state === "connected" ? this.peersById.get(existingSlot.peerId) : undefined;
    const playerNum = existingSlot ? existingSlot.playerNum : this.findFreePlayerNum();
    if (playerNum === undefined) return this.drop(peer, "the game is full");

    this.pendingHandshakes.delete(peer.id);
    peer.client = hello.client;
    peer.role = { phase: "player", playerNum };
    this.peersById.set(peer.id, peer);
    this.slotsByPlayerId.set(slotKey, {
      state: "connected",
      playerNum,
      playerId: slotKey,
      peerId: peer.id,
      connectionGen: 0,
    });
    if (oldPeer && oldPeer !== peer) {
      this.detachOldPeer(oldPeer, "connected again");
    }
    this.sendWelcome(peer, playerNum);
    if (!existingSlot) {
      log.info("Player {player} joined", { player: playerNum });
      this.emit({ type: "join", player: playerNum });
    }
  }

  private sendWelcome(peer: Peer, playerByte: number): void {
    const welcome = this.writer
      .reset()
      .u8(WorldMessage.welcome)
      .u8(playerByte)
      .u64(this.fenceEpoch)
      .text(this.roomIncarnation);
    const result = this.transport.send(peer.id, welcome.bytes(), true);
    if (peer.isGone) return;
    if (result === "accepted" || result === "queued") peer.lastSentAt = this.clock.now();
    if (result === "dropped" || result === "closed") this.drop(peer, "welcome send declined");
  }

  private detachOldPeer(oldPeer: Peer, reason: string): void {
    this.peersById.delete(oldPeer.id);
    oldPeer.isGone = true;
    this.prediction?.left(oldPeer);
    oldPeer.outbox.reliable.reset();
    oldPeer.outbox.unreliable.reset();
    this.replicas.detachSource(oldPeer);
    this.transport.disconnect(oldPeer.id, reason);
  }

  private findFreePlayerNum(): number | undefined {
    const taken = new Set<number>([HOST]);
    for (const slot of this.slotsByPlayerId.values()) taken.add(slot.playerNum);
    for (let player = 1; player < this.maxPlayers; player++) {
      if (!taken.has(player)) return player;
    }
    return undefined;
  }

  private findActiveSpectatorByPlayerId(playerId: string): Peer | undefined {
    for (const peer of this.peersById.values()) {
      if (peer.role.phase === "spectator" && peer.auth?.playerId === playerId) return peer;
    }
    return undefined;
  }

  private countSpectators(exclude?: Peer): number {
    let count = 0;
    for (const peer of this.peersById.values()) {
      if (peer !== exclude && peer.role.phase === "spectator") count++;
    }
    return count;
  }

  private validateAuth(auth: PeerAuth): string | undefined {
    if (!auth.playerId) return "invalid peer auth: empty playerId";
    if (auth.role !== "player" && auth.role !== "spectator") {
      return "invalid peer auth: invalid role";
    }
    if (!Number.isInteger(auth.connectionGen) || auth.connectionGen < 1) {
      return "invalid peer auth: invalid connectionGen";
    }
    if (auth.seat !== undefined) {
      if (auth.role === "spectator") return "spectators cannot take a seat";
      if (!Number.isInteger(auth.seat) || auth.seat < 1 || auth.seat >= this.maxPlayers) {
        return "invalid peer auth: seat out of range";
      }
    }
    return undefined;
  }

  private receiveEvent(event: TransportEvent): void {
    if (event.type === "connect") {
      let auth: PeerAuth | undefined;
      if (this.resolvePeerAuth) {
        const resolved = this.resolvePeerAuth(event.peer);
        if (!resolved) {
          this.transport.disconnect(event.peer, "unauthorized");
          return;
        }
        const authError = this.validateAuth(resolved);
        if (authError) {
          this.transport.disconnect(event.peer, authError);
          return;
        }
        const committed = this.committedGenByPlayer.get(resolved.playerId) ?? 0;
        if (resolved.connectionGen <= committed) {
          this.transport.disconnect(event.peer, "stale connection generation");
          return;
        }
        if (resolved.seat !== undefined) {
          const existingSlot = this.slotsByPlayerId.get(resolved.playerId);
          if (existingSlot && existingSlot.playerNum !== resolved.seat) {
            this.transport.disconnect(event.peer, "seat mismatch for player");
            return;
          }
          for (const [otherId, slot] of this.slotsByPlayerId) {
            if (otherId !== resolved.playerId && slot.playerNum === resolved.seat) {
              this.transport.disconnect(event.peer, "seat is taken by another player");
              return;
            }
          }
          for (const pending of this.pendingHandshakes.values()) {
            if (
              pending.auth &&
              pending.auth.playerId !== resolved.playerId &&
              pending.auth.seat === resolved.seat
            ) {
              this.transport.disconnect(event.peer, "seat is taken by another player");
              return;
            }
          }
        }
        if (this.admission) {
          if (!this.admission.attach(resolved, event.peer)) {
            this.transport.disconnect(event.peer, "stale or evicted connection generation");
            return;
          }
        } else {
          // Only supersede an older un-promoted pending handshake for the same playerId; never touch live peers here.
          for (const [pendingId, pending] of Array.from(this.pendingHandshakes.entries())) {
            if (pending.auth?.playerId === resolved.playerId) {
              if (resolved.connectionGen <= pending.auth.connectionGen) {
                this.transport.disconnect(event.peer, "stale connection generation");
                return;
              }
              this.pendingHandshakes.delete(pendingId);
              pending.isGone = true;
              this.transport.disconnect(pendingId, "superseded pending handshake");
            }
          }
        }
        auth = resolved;
      }
      if (this.pendingHandshakes.size >= this.maxPendingHandshakes) {
        if (auth) this.admission?.disconnected(auth, event.peer);
        this.transport.disconnect(event.peer, "too many pending handshakes");
        return;
      }
      this.pendingHandshakes.set(
        event.peer,
        this.newPeer(event.peer, { phase: "pending_handshake" }, auth),
      );
    } else if (event.type === "disconnect") {
      this.forget(event.peer, event.reason);
    } else if (event.type === "close") {
      for (const id of Array.from(this.pendingHandshakes.keys())) this.forget(id, event.reason);
      for (const id of Array.from(this.peersById.keys())) this.forget(id, event.reason);
      this.slotsByPlayerId.clear();
      this.emit({ type: "lost", reason: event.reason });
    } else {
      const peer = this.pendingHandshakes.get(event.peer) ?? this.peersById.get(event.peer);
      if (
        !this.admission &&
        peer?.role.phase === "pending_handshake" &&
        this.clock.now() - peer.connectedAt >= this.handshakeTimeoutMs
      ) {
        this.drop(peer, "handshake timed out");
      } else if (peer) this.handle(peer, event.bytes);
    }
  }

  private slotKeyForPeer(peer: Peer): string | undefined {
    if (peer.auth) return peer.auth.playerId;
    return peer.client ? `client:${peer.client}` : `peer:${peer.id}`;
  }

  private forget(id: PeerId, reason: string): void {
    const pending = this.pendingHandshakes.get(id);
    if (pending) {
      this.pendingHandshakes.delete(id);
      pending.isGone = true;
      if (pending.auth) this.admission?.disconnected(pending.auth, id);
      return;
    }
    const peer = this.peersById.get(id);
    if (!peer) return;
    this.peersById.delete(id);
    peer.isGone = true;
    peer.inbound.length = peer.inboundBytes = 0;
    this.prediction?.left(peer);
    this.replicas.detachSource(peer);
    if (peer.role.phase !== "player") {
      if (peer.auth) this.admission?.disconnected(peer.auth, id);
      return;
    }
    const playerNum = peer.role.playerNum;
    const key = this.slotKeyForPeer(peer);
    if (key === undefined) return;
    const slot = this.slotsByPlayerId.get(key);
    if (!slot || slot.state !== "connected" || slot.peerId !== id) return;
    if (peer.auth) {
      const committed = this.committedGenByPlayer.get(peer.auth.playerId);
      if (slot.connectionGen !== peer.auth.connectionGen || committed !== peer.auth.connectionGen) {
        return;
      }
    }
    if (!this.admission && this.gracePeriodMs <= 0) {
      this.slotsByPlayerId.delete(key);
      this.releasePlayerEntities(playerNum, reason);
      return;
    }
    const now = this.clock.now();
    this.slotsByPlayerId.set(key, {
      state: "suspended",
      playerNum,
      playerId: key,
      connectionGen: peer.auth ? peer.auth.connectionGen : 0,
      authoritative: peer.auth !== undefined,
      reason,
      graceUntil: this.admission ? Infinity : now + this.gracePeriodMs,
    });
    if (peer.auth) this.admission?.disconnected(peer.auth, id);
  }

  private releaseSuspendedSlot(
    playerId: string,
    slot: Extract<PlayerSlot, { readonly state: "suspended" }>,
    reason = slot.reason,
  ): void {
    this.slotsByPlayerId.delete(playerId);
    this.releasePlayerEntities(slot.playerNum, reason);
  }

  private releasePlayerEntities(playerNum: number, reason: string): void {
    for (const replica of this.replicas.byId.values()) {
      if (replica.owner === playerNum && !replica.dead) this.setOwner(replica.eid, HOST);
    }
    log.info("Player {player} is gone: {reason}", { player: playerNum, reason });
    this.emit({ type: "leave", player: playerNum, reason });
  }

  private checkPlayer(player: number): void {
    if (!this.players.some((p) => p.player === player)) {
      throw new Error(`[net] there is no player ${player}`);
    }
  }
}

interface ExpectedRoom extends RoomFence {
  readonly role?: "player" | "spectator";
  readonly seat?: number;
}

export interface WorldJoinOptions extends WorldOptions {
  readonly expectedRoom?: ExpectedRoom;
  /** Completes an entity that the host shared, e.g. with a sprite for its `kind`. Its shared components are set. */
  readonly onSpawn?: (eid: EntityId, kind: number) => void;
  /** Whether to join as a spectator. */
  readonly spectator?: boolean;
  /** Optional deterministic client id for unauthenticated reconnects. */
  readonly client?: string;
  /** Room identifier tracked by `activeRoomFence`. */
  readonly roomId?: string;
  /** Optional initial `activeRoomFence` carried from an outer join session. */
  readonly activeRoomFence?: RoomFence;
}

interface PendingClientConnection {
  readonly token: number;
  readonly roomId: string;
  readonly transport: Transport;
  readonly host: Peer;
  unsubscribe: () => void;
}

class ClientWorld extends WorldSession {
  /** `lost`: the connection is gone or was refused; `reconnect` or `close`. */
  status: "joining" | "playing" | "spectating" | "lost" = "joining";
  reason: string | undefined;
  private number: number | undefined;
  private admittedPlayer: number | undefined;
  private host: Peer;
  private unsubscribe = () => {};
  private activeConnToken = 0;
  private nextConnToken = 0;
  private pending: PendingClientConnection | undefined;
  private roomId: string;
  private fence: RoomFence | undefined;
  private readonly clientId: string;

  constructor(
    app: App,
    private readonly options: WorldJoinOptions,
  ) {
    super(app, options.transport, options);
    if (
      options.roomId !== undefined &&
      options.activeRoomFence !== undefined &&
      options.roomId !== options.activeRoomFence.roomId
    ) {
      throw new Error(
        `[net] roomId "${options.roomId}" does not match activeRoomFence.roomId "${options.activeRoomFence.roomId}"`,
      );
    }
    this.roomId = options.roomId ?? options.activeRoomFence?.roomId ?? "";
    this.fence = options.activeRoomFence;
    this.clientId = options.client ?? generateDefaultClientId(options.clock.now());
    this.host = this.newPeer(HOST);
    this.host.expectedRoom = options.expectedRoom;
    if (this.predicted) {
      checkedInteger("Hello.client.length", this.clientId.length, 0, 255);
      if (options.spectator) throw new Error("[net] predicted clients cannot spectate");
    }
    this.activate();
    if (!this.predicted) this.subscribe();
  }

  protected get role() {
    return "client" as const;
  }
  protected override spawn(eid: EntityId, kind: number) {
    this.options.onSpawn?.(eid, kind);
  }
  protected subscribe() {
    this.connectActive(this.transport);
  }

  get player(): number | undefined {
    return this.number;
  }

  get rtt(): number | undefined {
    return this.host.link.rtt;
  }

  /** Current monotonic `(roomId, fenceEpoch, roomIncarnation)` fence accepted by this client. */
  get activeRoomFence(): RoomFence | undefined {
    return this.fence;
  }

  isActiveTransport(transport: Transport): boolean {
    return this.transport === transport && !this.host.isGone && this.host.role.phase === "host";
  }

  protected override get simulationViewer(): number | undefined {
    if (this.status === "playing") return this.number;
    if (this.status === "spectating") return SPECTATOR_PLAYER;
    return undefined;
  }

  protected get peers(): Iterable<Peer> {
    return this.status === "lost" ? [] : [this.host];
  }

  /** Comes back over a new transport. All shared entities are removed, and arrive again from the host. */
  reconnect(
    transport: Transport,
    options?: {
      readonly roomId?: string;
      readonly resetFence?: boolean;
      readonly expectedRoom?: ExpectedRoom;
    },
  ): void {
    if (this.predicted && !this.config.session) throw new Error("[net] prediction binding closed");
    if (this.status !== "lost") {
      throw new Error(`[net] reconnect needs a lost connection, but the session is ${this.status}`);
    }
    this.cancelPending();
    if (options?.resetFence) this.resetFence();
    if (options?.roomId !== undefined) this.roomId = options.roomId;
    if (!this.predicted) this.clearReplicas();
    this.transport = transport;
    this.host = this.newPeer(HOST);
    this.host.expectedRoom = options?.expectedRoom;
    this.status = "joining";
    this.reason = undefined;
    this.connectActive(transport);
  }

  /**
   * Connects a replacement transport for live failover. Existing connection and replicas remain isolated until
   * a valid higher-epoch `welcome` promotes, at which point old transport & replicas are atomically cleared.
   */
  switchTransport(
    transport: Transport,
    options?: { readonly roomId?: string; readonly expectedRoom?: ExpectedRoom },
  ): void {
    if (!this.config.session || (this.predicted && !this.prediction)) {
      throw new Error("[net] cannot switchTransport on a closed session");
    }
    const targetRoomId = options?.roomId ?? this.roomId;
    this.cancelPending();
    const token = ++this.nextConnToken;
    const pendingHost = this.newPeer(HOST);
    pendingHost.expectedRoom = options?.expectedRoom;
    const entry: PendingClientConnection = {
      token,
      roomId: targetRoomId,
      transport,
      host: pendingHost,
      unsubscribe: () => {},
    };
    this.pending = entry;
    const unsub = transport.onEvent((event) => {
      const isActive = token === this.activeConnToken;
      const isPending = this.pending?.token === token;
      if (!isActive && !isPending) return;
      if (event.type === "connect") {
        this.sendHello(transport);
      } else if (event.type === "message") {
        this.handle(pendingHost, event.bytes);
      } else if (isPending) {
        this.cancelPending(event.reason, true);
      } else {
        this.drop(this.host, event.reason);
      }
    });
    if (this.pending === entry) {
      entry.unsubscribe = unsub;
    } else if (this.activeConnToken === token) {
      this.unsubscribe = unsub;
    } else {
      unsub();
    }
  }

  /** Explicitly leaves the room, clears `activeRoomFence`, and closes the session. */
  leaveRoom(reason = "left the room"): void {
    this.fence = undefined;
    this.close(reason);
  }

  /** Clears `activeRoomFence` after an ended room / new join session without closing the instance. */
  resetFence(): void {
    this.cancelPending();
    this.admittedPlayer = undefined;
    this.fence = undefined;
  }

  override close(reason = "left the game"): void {
    this.cancelPending();
    this.activeConnToken = ++this.nextConnToken;
    const unsub = this.unsubscribe;
    this.unsubscribe = () => {};
    unsub();
    this.host.isGone = true;
    super.close(reason);
  }

  /** Tells the host. Others only hear of it if the host passes it on. */
  send<S extends ComponentSchema>(message: NetMessage<S>, values: ComponentSnapshot<S>): void {
    if (this.predicted) throw new Error("[net] only the host sends predicted outcomes");
    if (this.status !== "playing") return;
    this.sendMessage(
      this.host,
      message as unknown as NetMessage,
      message.codec.encode(values as Values, "message"),
    );
  }

  protected drop(peer: Peer, reason: string): void {
    if (this.pending && peer === this.pending.host) {
      this.cancelPending(reason, true);
      return;
    }
    if (peer !== this.host || this.status === "lost") return;
    // Invalidate token & unsubscribe before closing transport so snapshot close/message callbacks cannot re-enter.
    this.activeConnToken = ++this.nextConnToken;
    this.host.isGone = true;
    const unsub = this.unsubscribe;
    this.unsubscribe = () => {};
    unsub();
    this.prediction?.left(peer);
    peer.inbound.length = peer.inboundBytes = 0;
    this.status = "lost";
    this.reason = reason;
    this.number = undefined;
    this.transport.close(reason);
    log.info("Lost the host: {reason}", { reason });
    this.emit({ type: "lost", reason });
  }

  protected receive(peer: Peer, type: number, r: ByteReader): void {
    if (type === WorldMessage.welcome) {
      const player = r.u8();
      const fenceEpoch = r.u64();
      const roomIncarnation = r.text();
      r.end();
      if (fenceEpoch === 0n) {
        throw new MalformedMessage("invalid fenceEpoch 0");
      }
      if (roomIncarnation.length === 0) {
        throw new MalformedMessage("empty roomIncarnation");
      }
      if (
        (this.predicted && player === SPECTATOR_WELCOME) ||
        player === HOST ||
        (player !== SPECTATOR_WELCOME && player >= 64)
      ) {
        throw new MalformedMessage("an unexpected welcome");
      }
      if (peer.role.phase === "host") {
        throw new MalformedMessage("an unexpected welcome");
      }
      const targetRoomId =
        this.pending && peer === this.pending.host ? this.pending.roomId : this.roomId;
      const expected = peer.expectedRoom;
      if (
        expected &&
        (expected.roomId !== targetRoomId ||
          expected.fenceEpoch !== fenceEpoch ||
          expected.roomIncarnation !== roomIncarnation ||
          (expected.role !== undefined &&
            (expected.role === "spectator") !== (player === SPECTATOR_WELCOME)) ||
          (expected.seat !== undefined && player !== expected.seat))
      ) {
        throw new MalformedMessage("welcome does not match room admission");
      }
      if (this.admittedPlayer !== undefined && this.admittedPlayer !== player)
        throw new MalformedMessage("replacement changed role or seat");
      if (this.isStaleFence(targetRoomId, fenceEpoch, roomIncarnation)) {
        throw new MalformedMessage("stale room fence");
      }
      this.promoteConnection(peer, player, targetRoomId, fenceEpoch, roomIncarnation);
    } else if (peer.role.phase !== "host") {
      // State and unreliable messages may overtake the welcome.
      if (this.predicted || (type !== WorldMessage.state && type !== WorldMessage.messages)) {
        throw new MalformedMessage("it did not say welcome");
      }
    } else if (!this.matchesActiveFence(peer.fence)) {
      // Unconditionally discard late state/messages from any superseded fence before readFromHost/readMessages.
      return;
    } else if (this.prediction) {
      this.prediction.receive(peer, type, r);
    } else if (type === WorldMessage.state) {
      const arrival = this.readStateHeader(peer, r);
      if (!arrival) return;
      if (arrival.step === IDLE_PROBE && r.remaining === 1) {
        if (r.u8() !== 0) throw new MalformedMessage("invalid timing probe");
        this.sendState(peer, SPECTATOR_PLAYER, arrival.now);
        return;
      }
      const self =
        this.status === "spectating" ? SPECTATOR_PLAYER : (this.number ?? SPECTATOR_PLAYER);
      this.replicas.readFromHost(r, self, peer, peer.delivery, arrival, ({ eid, kind }) =>
        this.options.onSpawn?.(eid, kind),
      );
      r.end();
    } else if (type === WorldMessage.messages) {
      this.readMessages(peer, r, HOST);
    } else {
      throw new MalformedMessage(`unknown message ${type}`);
    }
  }

  private promoteConnection(
    peer: Peer,
    player: number,
    targetRoomId: string,
    fenceEpoch: bigint,
    roomIncarnation: string,
  ): void {
    const nextFence: RoomFence = {
      roomId: targetRoomId,
      fenceEpoch,
      roomIncarnation,
    };
    const isSwitch = this.pending !== undefined && peer === this.pending.host;
    let oldTransport: Transport | undefined;
    let oldUnsubscribe: (() => void) | undefined;
    if (isSwitch && this.pending) {
      const { token, transport, unsubscribe } = this.pending;
      this.pending = undefined;
      oldTransport = this.transport;
      oldUnsubscribe = this.unsubscribe;
      // Advance token & install new transport/host BEFORE closing oldTransport so snapshot close events are ignored.
      this.fence = nextFence;
      this.roomId = targetRoomId;
      this.activeConnToken = token;
      this.host.isGone = true;
      this.transport = transport;
      this.unsubscribe = unsubscribe;
      this.host = peer;
      if (!this.predicted) this.clearReplicas();
    } else {
      this.fence = nextFence;
      this.roomId = targetRoomId;
    }

    this.admittedPlayer = player;
    peer.expectedRoom = undefined;
    peer.role = { phase: "host" };
    peer.fence = nextFence;
    this.reason = undefined;
    if (oldUnsubscribe) oldUnsubscribe();
    if (oldTransport) oldTransport.close("switched room fence");
    if (peer.isGone) return;
    if (player === SPECTATOR_WELCOME) {
      this.number = undefined;
      this.status = "spectating";
      this.emit({ type: "spectating" });
    } else {
      this.number = player;
      this.status = "playing";
      this.prediction?.joined(peer);
      if (!peer.isGone) this.emit({ type: "start", player });
    }
  }

  private isStaleFence(targetRoomId: string, fenceEpoch: bigint, roomIncarnation: string): boolean {
    const active = this.fence;
    if (!active || active.roomId !== targetRoomId) return false;
    if (fenceEpoch < active.fenceEpoch) return true;
    return fenceEpoch === active.fenceEpoch && roomIncarnation !== active.roomIncarnation;
  }

  private matchesActiveFence(fence: RoomFence | undefined): boolean {
    const active = this.fence;
    if (!active || !fence) return false;
    return (
      fence.roomId === active.roomId &&
      fence.fenceEpoch === active.fenceEpoch &&
      fence.roomIncarnation === active.roomIncarnation
    );
  }

  private clearReplicas(): void {
    this.replicas.clearView();
  }

  /** Confirm loaded content in an authenticated, non-predicted ready room. */
  ready(): void {
    if (this.predicted || this.status !== "playing")
      throw new Error("[net] ready requires an ordinary playing peer");
    const now = this.clock.now();
    const header = {
      ...this.host.link.timing(0, now),
      rate: this.rate,
      ...this.host.delivery.outgoing(),
    };
    const bytes = controlBytes(header, 0, {
      op: "ready",
      versionCode: hashString(this.config.fingerprint),
    });
    const peer = this.host;
    const result = this.transport.send(HOST, bytes, true);
    if (peer.isGone) return;
    if (result === "closed" || result === "dropped") return this.drop(peer, "ready send declined");
    peer.delivery.accepted([], now);
  }

  private sendHello(transport: Transport): void {
    const { fingerprint } = this.config;
    writeHello(this.writer.reset(), {
      fingerprint,
      client: this.clientId,
      spectator: this.options.spectator ?? false,
    });
    const peer = this.pending?.transport === transport ? this.pending.host : this.host;
    const result = transport.send(HOST, this.writer.bytes(), true);
    if (!peer.isGone && (result === "closed" || result === "dropped"))
      this.drop(peer, "hello send declined");
  }

  private connectActive(transport: Transport): void {
    const token = ++this.nextConnToken;
    this.activeConnToken = token;
    const unsubscribe = transport.onEvent((event) => {
      if (token !== this.activeConnToken) return;
      if (event.type === "connect") {
        this.sendHello(transport);
      } else if (event.type === "message") {
        this.handle(this.host, event.bytes);
      } else {
        this.drop(this.host, event.reason);
      }
    });
    if (token === this.activeConnToken) this.unsubscribe = unsubscribe;
    else unsubscribe();
  }

  private cancelPending(reason = "cancelled", updateLostReason = false): void {
    if (!this.pending) return;
    const { unsubscribe, transport, host } = this.pending;
    this.pending = undefined;
    host.isGone = true;
    unsubscribe();
    transport.close(reason);
    // Keep primary connection intact if still joining/playing/spectating; never re-emit "lost" if already lost.
    if (updateLostReason && this.status === "lost") {
      this.reason = reason;
    }
  }
}

export type { ClientWorld as WorldClient, HostWorld as WorldHost };

/** Shares entities of this App's World with the machines that join. The host decides what exists and who owns it. */
export function hostWorld(app: App, options: WorldHostOptions): HostWorld {
  return new HostWorld(app, options);
}

/** Joins the World of the host at the other end. Every machine runs its own simulation; shared entities appear in it. */
export function joinWorld(app: App, options: WorldJoinOptions): ClientWorld {
  return new ClientWorld(app, options);
}
