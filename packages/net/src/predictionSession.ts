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
  private probe: number | undefined;
  private headerTime = 0;
  unansweredSince: number | undefined;
  lastProgress: number | undefined;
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
  write(bytes: Uint8Array, reliable = true): boolean {
    if (this.peer.isGone) return false;
    const result = this.context.transport().send(this.peer.id, bytes, reliable);
    if (this.peer.isGone) return false;
    if (result === "closed" || (result === "dropped" && reliable))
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
  control(tick: number, gen: number, c: RoomControl) {
    if (!this.send(controlBytes(this.header(tick), gen, c)) && !this.peer.isGone)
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
      this.lastProgress = this.received;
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
    if (
      !this.context.transport().isBackpressured?.(this.peer.id) &&
      this.probe === undefined &&
      now - Math.max(this.sent, this.received) >= 1000
    ) {
      this.probe = now >>> 0;
      this.control(tick, gen, { op: "ping", nonce: this.probe });
    }
  }
  respond(h: PacketHeader, op: "ping" | "pong", nonce: number, tick: number, gen: number) {
    requireWire(op === "ping" || nonce === this.probe, "unexpected pong");
    this.accept(h);
    if (op === "ping") this.control(tick, gen, { op: "pong", nonce });
    else this.probe = undefined;
  }
}
