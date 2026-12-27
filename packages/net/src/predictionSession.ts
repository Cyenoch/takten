import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import type { ByteReader } from "./bytes";
import type { Peer, WorldAdmission } from "./replication";
import type { Replicas } from "./replicas";
import type { ActionIdentity, PredictionProfile } from "./prediction";
import type { NetMessage, ReplicationConfig } from "./replicationPlugin";
import type { Values } from "./schemaCodec";
import type { Transport } from "./transport";
import {
  WorldMessage,
  controlBytes,
  requireWire,
  type Outcome,
  type PacketHeader,
  type RoomControl,
} from "./predictionWire";

export interface PredictionContext {
  readonly app: App;
  readonly admission: WorldAdmission | undefined;
  readonly profile: PredictionProfile;
  readonly config: ReplicationConfig;
  readonly replicas: Replicas;
  transport(): Transport;
  clientPhase(phase: "loading" | "ready" | "playing" | "ended"): void;
  now(): number;
  drain(): void;
  scan(now: number): void;
  drop(peer: Peer, reason: string): void;
  dispatch(event: Outcome): void;
  spawn(eid: EntityId, kind: number): void;
}
export interface PredictionSession {
  joined(peer: Peer): void;
  left(peer: Peer): void;
  receive(peer: Peer, type: number, r: ByteReader): void;
  setSeatLife?(seat: number, life: "observing" | "active" | "retired"): boolean;
  retainsReplica?(id: number): boolean;
  beforeStep?(): void;
  beginFrame?(): void;
  commit?(): void;
  frame(): void;
  outcome?(message: NetMessage, values: Values, to: number, action: ActionIdentity): void;
  close(): void;
}

/** One timing and delivery domain per connection. Call accept only after complete validation. */
export class PredictionLink {
  private received: number;
  private sent: number;
  private probe: { gen: number; nonce: number } | undefined;
  private pending?: { tick: number; gen: number; control: RoomControl; since: number }[];
  private headerTime = 0;
  unansweredSince: number | undefined;
  acknowledgedPacket = 0;
  jitter = 0;
  private windowStart: number | undefined;
  private arrivals = 0;
  private late = 0;
  private gap = false;
  private badWindows = 0;
  private reduceUntil = -Infinity;
  get reduced() {
    return this.context.now() < this.reduceUntil;
  }

  /** In a one-second window p95 exceeds 20 ms when over 5% of gaps exceed the allowance. */
  private observeGap(at: number) {
    this.windowStart ??= at;
    const gap = at - this.received;
    this.arrivals++;
    if (gap > 100) this.gap = true;
    if (gap > 1000 / this.receivingRate + 20) this.late++;
    if (at - this.windowStart < 1000) return;
    const disrupted = this.gap || this.late * 20 > this.arrivals;
    this.badWindows = disrupted ? this.badWindows + 1 : 0;
    if (this.badWindows >= 2 || (disrupted && at < this.reduceUntil)) this.reduceUntil = at + 3000;
    this.windowStart = at;
    this.gap = false;
    this.late = this.arrivals = 0;
  }
  constructor(
    readonly context: PredictionContext,
    readonly peer: Peer,
    private readonly sendingRate: number,
    private readonly receivingRate: number,
  ) {
    this.received = this.sent = context.now();
  }
  header(tick: number): PacketHeader {
    this.headerTime = this.context.now();
    return {
      ...this.peer.link.timing(tick, this.headerTime),
      rate: this.sendingRate,
      ...this.peer.delivery.outgoing(),
    };
  }
  write(bytes: Uint8Array, required = true): boolean {
    if (this.peer.isGone) return false;
    if (bytes[0] !== WorldMessage.control && this.pending?.length) return false;
    // A delta can be declined before acceptance. Once sent, its removals
    // must arrive before any later frame on the same prediction link.
    const transport = this.context.transport();
    const result = transport.send(this.peer.id, bytes, required || transport.lossy);
    if (this.peer.isGone) return false;
    if (result === "closed" || (result === "dropped" && required))
      this.context.drop(this.peer, "prediction connection closed");
    if (result === "dropped" || result === "closed") return false;
    if (bytes[0] !== WorldMessage.messages) {
      this.peer.link.sentTiming(this.headerTime);
      this.unansweredSince ??= this.headerTime;
    }
    this.sent = this.context.now();
    return true;
  }
  send(bytes: Uint8Array) {
    if (!this.write(bytes)) return false;
    this.peer.delivery.accepted([], this.sent);
    return true;
  }
  get waitingForDrain() {
    return !!this.pending?.length || !!this.context.transport().isBackpressured?.(this.peer.id);
  }
  control(tick: number, gen: number, control: RoomControl) {
    if (this.waitingForDrain) {
      // Queue only unsent controls. Their packet numbers and ACKs belong to the eventual write.
      const pending = (this.pending ??= []);
      if (pending.length >= 64) return this.context.drop(this.peer, "control queue overflow");
      pending.push({ tick, gen, control, since: this.context.now() });
      return;
    }
    this.sendControl(tick, gen, control);
  }
  private sendControl(tick: number, gen: number, control: RoomControl) {
    if (!this.send(controlBytes(this.header(tick), gen, control)) && !this.peer.isGone)
      this.context.drop(this.peer, "control send declined");
  }
  valid(h: PacketHeader) {
    requireWire(h.rate === this.receivingRate, "incorrect sender rate");
    return this.peer.delivery.validate(h);
  }
  accept(h: PacketHeader) {
    this.observeGap(this.peer.receivedAt);
    this.received = this.peer.receivedAt;
    const { delivery, link } = this.peer;
    if (delivery.receive(h).hasAnswer) {
      this.acknowledgedPacket = h.newest;
      this.unansweredSince = delivery.isUnanswered ? this.received : undefined;
    }
    const old = link.rtt;
    link.receiveTiming(h, this.received, true);
    if (old !== undefined && link.rtt !== undefined)
      this.jitter += 0.1 * (Math.abs(link.rtt - old) - this.jitter);
  }
  heard() {
    this.received = this.context.now();
  }
  liveness(tick: number, gen: number) {
    const now = this.context.now();
    if (now - this.received >= 5000) {
      this.context.drop(this.peer, "prediction timed out");
      return;
    }
    while (this.pending?.length) {
      const next = this.pending[0]!;
      if (now - next.since >= 1000) return this.context.drop(this.peer, "control write stalled");
      if (this.context.transport().isBackpressured?.(this.peer.id)) return;
      this.pending.shift();
      this.sendControl(next.tick, next.gen, next.control);
      if (this.peer.isGone) return;
    }
    if (now - this.sent >= 1000) this.ping(tick, gen);
  }
  ping(tick: number, gen: number) {
    // The peer drops pings from a prior control generation on a baseline change.
    if (this.probe?.gen === gen || this.waitingForDrain) return;
    const nonce = this.context.now() >>> 0;
    this.probe = { gen, nonce };
    this.control(tick, gen, { op: "ping", nonce });
  }
  respond(h: PacketHeader, op: "ping" | "pong", nonce: number, tick: number, gen: number) {
    requireWire(
      op === "ping" || (this.probe?.gen === gen && this.probe.nonce === nonce),
      "unexpected pong",
    );
    this.accept(h);
    if (op === "ping") this.control(tick, gen, { op: "pong", nonce });
    else this.probe = undefined;
  }
}
