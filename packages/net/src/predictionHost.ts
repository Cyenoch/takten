import type { authorityInputs } from "./authorityInput";
import { ByteWriter, type ByteReader } from "./bytes";
import type { Peer } from "./replication";
import { SparseView, type PendingTransfers, type ProjectedRecord } from "./replicas";
import type { ActionIdentity, HostProjection, SeatInput, SelfFrame } from "./prediction";
import {
  PredictionLink,
  type PredictionContext,
  type PredictionSession,
} from "./predictionSession";
import {
  MAX_U32,
  WorldMessage,
  readControl,
  readInput,
  readPrefix,
  requireWire,
  snapshotBytes,
  validAction,
  writeOutcome,
  type CommandRecord,
  type Part,
} from "./predictionWire";
import type { NetMessage } from "./replicationPlugin";
import { decodeFixed, encodeFixed, type FixedLayout, type Values } from "./schemaCodec";
import { sameBytes } from "./stream";
import { isCongested } from "./transport";

type Phase<S> =
  | { kind: "loading" | "ready" | "starting" | "ended" | "retired" }
  | { kind: "sending"; self: SelfFrame<S>; parts: ProjectedRecord[][]; next: number; since: number }
  | { kind: "awaiting"; tick: number; death: boolean; since: number }
  | { kind: "playing"; firstTick: number };

class Seat<C, S> {
  phase: Phase<S> = { kind: "loading" };
  gen = 0;
  /** Last generation announced on this connection by an accepted baseline. */
  peerGen = 0;
  ack = 0;
  skipped = 0;
  welcomeRoundTrip?: number;
  missing = 0;
  deep = 0;
  previous?: C;
  actor = 0;
  readonly records = new Map<number, CommandRecord<C>>();
  readonly events: Uint8Array[] = [];
  readonly staged: StagedEvent[] = [];
  stagedBytes = 0;
  overflow = false;
  eventBytes = 0;
  pressure: { since: number; lastAck: number; level: "reduced" | "paused" } | undefined;
  deferredAt: number | undefined;
  readonly link: PredictionLink;
  readonly sparse?: SparseView;
  constructor(
    context: PredictionContext,
    readonly peer: Peer,
    readonly seat: number,
  ) {
    const { snapshotRate, stepRate } = context.profile;
    this.link = new PredictionLink(context, peer, snapshotRate, stepRate);
    if (context.config.components.some(({ def }) => def.storage === "sparse"))
      this.sparse = new SparseView(context.config.components);
  }
  depth() {
    let n = 0;
    while (this.records.has(this.ack + n + 1)) n++;
    return n;
  }
  reset(gen: number) {
    this.phase = { kind: "ready" };
    this.deferredAt = undefined;
    this.gen = gen;
    this.ack = this.skipped = this.missing = this.deep = 0;
    this.previous = undefined;
    this.records.clear();
  }
}

interface StagedEvent {
  readonly index: number;
  readonly payload: Uint8Array;
  readonly to: number;
  readonly action: ActionIdentity;
  readonly terminal?: string;
}

function selectRecords(
  records: readonly ProjectedRecord[],
  size: number,
  reserve?: ReturnType<SparseView["reserveRows"]>,
) {
  const selected: ProjectedRecord[] = [];
  for (let record of records) {
    const limit = record.priority <= 1 ? 2048 : 1232;
    const available = (selected.length ? limit : 2048) - size;
    if (selected.length === 255 || available <= 0) break;
    if (reserve) {
      const reserved = reserve(record, available, limit - size, 255 - selected.length);
      if (!reserved) continue;
      record = reserved;
    } else if (record.bytes.length > available) continue;
    selected.push(record);
    size += record.bytes.length;
  }
  return selected;
}

/** Session-local input timelines. No sequence is consumed until the committed step hook. */
export class PredictionHost<C, S> implements PredictionSession {
  private readonly seats = new Map<number, Seat<C, S>>();
  private readonly results = new Map<number, { actorId: number; state: S }>();
  private readonly lives = new Map<number, "observing" | "retired">();
  private readonly generations = new Map<number, number>();
  private readonly sequences = new Map<string, number>();
  private readonly settled = new Set<string>();
  private readonly retiring = new Set<number>();
  private readonly candidates: { seat: Seat<C, S>; input: SeatInput<C> }[] = [];
  private readonly recording: boolean;
  private tick: number;
  private due = false;
  constructor(
    private readonly ctx: PredictionContext,
    private readonly command: FixedLayout<C>,
    private readonly self: FixedLayout<S>,
    private readonly projection: HostProjection<C, S>,
    private readonly evidence: ReturnType<typeof authorityInputs<C>>,
  ) {
    this.recording = ctx.app.world.hasResource(evidence.authority.resource);
    this.tick = ctx.app.stepIndex;
  }
  joined(peer: Peer) {
    if (peer.role.phase !== "player") return;
    const seat = peer.role.playerNum;
    const previous = this.seats.get(seat);
    this.seats.set(seat, new Seat(this.ctx, peer, seat));
    if (previous) this.invalidate(previous);
  }
  /** Delivery only takes ownership of a frozen entry after its part is accepted. */
  retainsReplica(id: number) {
    for (const { phase } of this.seats.values()) {
      if (phase.kind !== "sending") continue;
      for (let i = phase.next; i < phase.parts.length; i++) {
        if (phase.parts[i]!.some((record) => record.id === id)) return true;
      }
    }
    return false;
  }
  left(peer: Peer) {
    if (peer.role.phase !== "player") return;
    const seat = this.seats.get(peer.role.playerNum);
    if (seat?.peer !== peer) return;
    this.seats.delete(seat.seat);
    this.retiring.add(seat.seat);
    this.invalidate(seat);
  }
  private invalidate(s: Seat<C, S>) {
    // The retiring generation may never publish another skipped bitmap.
    const first = s.ack - s.missing + 1;
    const last = Math.max(s.ack, ...s.records.keys());
    if (last >= first) this.projection.invalidated?.(s.seat, s.gen, first, last);
    s.records.clear();
  }
  setSeatLife(seat: number, life: "observing" | "active" | "retired") {
    if (!this.ctx.admission || (life === "observing" && !this.projection.observation)) return false;
    const previous = this.lives.get(seat) ?? "active";
    if (previous === "retired" || previous === life) return false;
    if (life === "retired" && this.projection.result) {
      const { actorId, state } = this.projection.result(seat);
      this.results.set(seat, {
        actorId,
        state: decodeFixed(this.self, encodeFixed(this.self, state)),
      });
    }
    if (life === "active") this.lives.delete(seat);
    else this.lives.set(seat, life);
    const s = this.seats.get(seat);
    if (s && s.phase.kind !== "loading") {
      s.events.length = s.staged.length = s.eventBytes = s.stagedBytes = 0;
      s.overflow = false;
      this.reset(s, 0, true);
    }
    return true;
  }
  private reset(s: Seat<C, S>, reason: number, retire = false) {
    if (!retire && s.gen) s.link.control(this.tick, s.gen, { op: "resync", reason });
    if (s.peer.isGone) return;
    this.invalidate(s);
    const gen =
      this.ctx.admission?.controlGeneration(s.seat, s.gen !== 0) ??
      (this.generations.get(s.seat) ?? 0) + 1;
    if (gen > MAX_U32) throw new RangeError("[net] control generation exhausted");
    if (!this.ctx.admission) this.generations.set(s.seat, gen);
    s.reset(gen);
    if (this.lives.get(s.seat) === "retired" && !this.results.has(s.seat))
      s.phase = { kind: "retired" };
    if (retire) {
      s.actor = 0;
      s.link.control(this.tick, s.peerGen, { op: "retire", nextGen: gen });
    }
  }
  receive(peer: Peer, type: number, r: ByteReader) {
    requireWire(
      peer.role.phase === "player" &&
        (type === WorldMessage.control || type === WorldMessage.input),
      "only player input and control are permitted",
    );
    const s = this.seats.get(peer.role.playerNum);
    if (!s || s.peer !== peer) return;
    const h = readPrefix(r);
    if (type === WorldMessage.control) {
      const { op, gen, value } = readControl(r);
      const probe = op === "ping" || op === "pong";
      const expectedGen = probe ? s.peerGen : s.gen;
      if (gen < expectedGen) return;
      requireWire(gen === expectedGen && h.step <= this.tick, "invalid control generation or tick");
      if (!s.link.valid(h)) return;
      if (probe) return s.link.respond(h, op, value, this.tick, s.peerGen);
      if (s.phase.kind === "retired") return;
      if (op === "ready") {
        requireWire(
          s.phase.kind === "loading" && value === this.ctx.profile.versionCode,
          "unexpected ready or version",
        );
        s.link.accept(h);
        requireWire(this.ctx.admission?.ready(peer.id) !== false, "ready refused");
        // Ready answers Welcome. A retransmitted baseline can inflate the only
        // timing echo available before the first input on this connection.
        const elapsed = peer.receivedAt - peer.lastSentAt;
        if (elapsed > 0) s.welcomeRoundTrip = elapsed;
        this.reset(s, 0);
        this.projection.ready?.(s.seat);
      } else if (op === "baselineApplied") {
        requireWire(
          s.phase.kind === "awaiting" && s.phase.tick === value && h.step === value,
          "unexpected baselineApplied tick",
        );
        s.link.accept(h);
        if (s.phase.death || this.lives.has(s.seat) || this.ctx.admission?.canPlace() === false) {
          s.phase = { kind: this.lives.get(s.seat) === "retired" ? "retired" : "ended" };
          return;
        }
        if (s.link.waitingForDrain) s.phase = { kind: "starting" };
        else this.start(s);
      } else {
        requireWire(op === "resync" && !!gen, "unexpected host-only control");
        s.link.accept(h);
        this.reset(s, value);
      }
      return;
    }
    requireWire(r.remaining + 28 <= this.ctx.profile.maxInputBytes, "input batch exceeds profile");
    const batch = readInput(r, this.command);
    if (batch.controlGen < s.gen) return;
    requireWire(
      batch.controlGen === s.gen && h.step <= this.tick && s.phase.kind === "playing",
      "input outside active control",
    );
    if (!s.link.valid(h)) return;
    const additions: CommandRecord<C>[] = [];
    for (const record of batch.records) {
      const seq = record.frame.inputSeq;
      if (seq > s.ack + 8) {
        this.reset(s, 1);
        return;
      }
      const old = s.records.get(seq);
      if (old) requireWire(sameBytes(old.bytes, record.bytes), "conflicting input " + seq);
      else if (seq > s.ack) {
        if (batch.suppressed)
          requireWire(
            sameBytes(
              record.bytes.subarray(5),
              encodeFixed(this.command, this.command.substitute()),
            ),
            "suppressed command must be neutral",
          );
        additions.push(record);
      }
    }
    s.link.accept(h);
    if (
      batch.records.some(
        (record) => record.frame.inputSeq <= s.ack && !s.records.has(record.frame.inputSeq),
      )
    )
      this.due = true;
    for (const record of additions) s.records.set(record.frame.inputSeq, record);
    while (s.records.size > 64) s.records.delete(Math.min(...s.records.keys()));
  }
  private start(s: Seat<C, S>) {
    const rtt = Math.min(s.peer.link.rtt ?? 0, s.welcomeRoundTrip ?? Infinity);
    s.welcomeRoundTrip = undefined;
    const roundTrip = Math.ceil((rtt * this.ctx.profile.stepRate) / 1000);
    // Schedule from the actual send, allowing one 30 Hz display cycle for input production.
    const firstTick = this.tick + (roundTrip ? roundTrip + 3 : 2);
    s.phase = { kind: "playing", firstTick };
    s.link.control(this.tick, s.gen, { op: "start", firstTick });
    this.due = true;
  }
  beforeStep() {
    this.candidates.length = 0;
    for (const s of this.seats.values()) {
      s.staged.length = s.stagedBytes = 0;
      s.overflow = false;
    }
    const tick = this.ctx.app.stepIndex + 1;
    const { world } = this.ctx.app;
    if (this.recording) this.evidence.start(world, tick);
    const seats = new Set([...this.retiring, ...this.seats.keys()]);
    this.retiring.clear();
    for (const seat of [...seats].sort((a, b) => a - b)) {
      const s = this.seats.get(seat);
      let input: SeatInput<C> = { kind: "inactive" };
      if (s && s.phase.kind === "playing" && tick >= s.phase.firstTick) {
        const inputSeq = s.ack + 1;
        const record = s.records.get(inputSeq);
        input = record
          ? { kind: "command", frame: record.frame }
          : {
              kind: "substitute",
              inputSeq,
              held: this.command.substitute(s.missing < 2 ? s.previous : undefined),
            };
        this.candidates.push({ seat: s, input });
      }
      if (this.recording)
        this.evidence.write(
          world,
          seat,
          s?.gen ?? 0,
          input,
          this.projection.selectHistory?.(seat, tick, input),
        );
      this.projection.consume(seat, tick, input);
    }
  }
  commit() {
    this.tick = this.ctx.app.stepIndex;
    const { snapshotRate, stepRate } = this.ctx.profile;
    this.due ||=
      Math.floor((this.tick * snapshotRate) / stepRate) >
      Math.floor(((this.tick - 1) * snapshotRate) / stepRate);
    for (const { seat: s, input } of this.candidates) {
      if (s.peer.isGone || s.phase.kind !== "playing") continue;
      s.ack++;
      s.skipped = ((s.skipped << 1) | Number(input.kind === "substitute")) >>> 0;
      if (input.kind === "command") {
        s.missing = 0;
        s.previous = input.frame.command;
      } else s.missing++;
      s.deep = s.depth() >= 6 ? s.deep + 1 : 0;
      if (s.missing === 3 || s.deep === 3 || s.ack === MAX_U32)
        this.reset(s, s.missing === 3 ? 2 : 3);
    }
    this.candidates.length = 0;
    for (const s of this.seats.values()) {
      if (s.overflow) {
        this.ctx.drop(s.peer, "reliable outcome capacity exceeded");
        continue;
      }
      for (const event of s.staged) this.enqueue(event);
      s.staged.length = 0;
      this.flushEvents(s);
    }
  }
  outcome(message: NetMessage, values: Values, to: number, action: ActionIdentity) {
    const index = this.ctx.config.messages.indexOf(message);
    if (index < 0 || !validAction(action) || !Number.isInteger(to) || to < 1 || to > 63)
      throw new Error("[net] unregistered outcome, invalid recipient or action identity");
    const payload = message.codec.encode(values, "outcome");
    const terminal =
      message.disposition && action.inputSeq
        ? JSON.stringify([
            to,
            action.actorId,
            action.controlGen,
            action.inputSeq,
            values[message.disposition],
          ])
        : undefined;
    const event = { index, payload, to, action: { ...action }, terminal };
    const s = this.seats.get(to);
    if (!s || this.lives.has(to) || s.phase.kind === "loading") return;
    if (this.ctx.app.isStepping) {
      if (terminal && (this.settled.has(terminal) || s.staged.some((e) => e.terminal === terminal)))
        return;
      s.stagedBytes += 21 + payload.length;
      if (s.events.length + s.staged.length >= 128 || s.eventBytes + s.stagedBytes > 16384)
        s.overflow = true;
      else s.staged.push(event);
    } else this.enqueue(event);
  }
  private enqueue({ to, index, payload, action, terminal }: StagedEvent) {
    const s = this.seats.get(to);
    if (!s || this.lives.has(to) || s.phase.kind === "loading") return;
    if (terminal) {
      if (this.settled.has(terminal)) return;
      this.settled.add(terminal);
    }
    const eventSeq = (this.sequences.get(s.peer.client) ?? 0) + 1;
    const bytes = writeOutcome(index, { ...action, tick: this.tick, eventSeq }, payload);
    if (eventSeq > MAX_U32 || s.events.length >= 128 || s.eventBytes + bytes.length > 16384) {
      this.ctx.drop(s.peer, "reliable outcome capacity exceeded");
      return;
    }
    this.sequences.set(s.peer.client, eventSeq);
    s.events.push(bytes);
    s.eventBytes += bytes.length;
  }
  private flushEvents(s: Seat<C, S>) {
    while (s.events.length && !isCongested(this.ctx.transport(), s.peer.id)) {
      const w = new ByteWriter().u8(WorldMessage.messages);
      let count = 0;
      for (const event of s.events) {
        if (count && w.length + event.length > 1024) break;
        w.raw(event);
        count++;
      }
      if (!s.link.write(w.bytes())) return;
      s.events.splice(0, count);
      s.eventBytes -= w.length - 1;
    }
  }
  private checkpoint(s: Seat<C, S>): SelfFrame<S> {
    const observing = this.lives.get(s.seat) === "observing";
    const result = this.results.get(s.seat);
    const { state, actorId, correction } = result
      ? { ...result, correction: "death" as const }
      : observing
        ? { ...this.projection.observation!.readSelf(s.seat), correction: "observation" as const }
        : this.projection.readSelf(s.seat);
    const actor = this.ctx.replicas.byId.get(actorId);
    if (!result && (!actor || actor.dead) && !(correction === "death" && actorId === s.actor))
      throw new Error("[net] seat " + s.seat + " requires a live shared actor, got " + actorId);
    return {
      tick: this.tick,
      controlGen: s.gen,
      actorId,
      ackInputSeq: s.ack,
      skippedMask: s.skipped,
      queuedTicks: s.depth(),
      eventWatermark: this.sequences.get(s.peer.client) ?? 0,
      correction: correction ?? "normal",
      state,
    };
  }
  private freeze(s: Seat<C, S>, self: SelfFrame<S>, records: ProjectedRecord[], now: number) {
    const parts: ProjectedRecord[][] = [[]];
    let size = this.ctx.profile.snapshotBytes;
    for (const record of records) {
      if (size + record.bytes.length > 4096 || parts.at(-1)!.length === 255) {
        if (parts.length === 8)
          throw new RangeError(
            "[net] baseline exceeds 8 parts / 32768 bytes at actor " +
              record.id +
              " of " +
              records.length +
              " for seat " +
              s.seat,
          );
        parts.push([]);
        size = this.ctx.profile.snapshotBytes;
      }
      parts.at(-1)!.push(record);
      size += record.bytes.length;
    }
    s.actor = self.actorId;
    return (s.phase = {
      kind: "sending" as const,
      self: { ...self, state: decodeFixed(this.self, encodeFixed(this.self, self.state)) },
      parts,
      next: 0,
      since: now,
    });
  }
  private send(
    s: Seat<C, S>,
    self: SelfFrame<S>,
    part: Part,
    records: ProjectedRecord[],
    now: number,
    waiting?: PendingTransfers,
  ) {
    const bytes = snapshotBytes(
      s.link.header(self.tick),
      this.self,
      self,
      part,
      records.map((r) => r.bytes),
    );
    if (!s.link.write(bytes, part !== "delta")) return false;
    const reset = part === "first" || part === "only";
    this.ctx.replicas.acceptProjection(s.peer.delivery, records, now, reset);
    s.sparse?.accept(records, reset, waiting);
    if (reset) s.peerGen = self.controlGen;
    if (part === "last" || part === "only")
      s.phase = {
        kind: "awaiting",
        since: now,
        tick: self.tick,
        death: self.correction === "death",
      };
    return true;
  }
  private pressure(s: Seat<C, S>, now: number) {
    const transport = this.ctx.transport();
    const queued = transport.isBackpressured?.(s.peer.id);
    const bytes = transport.waitingBytes(s.peer.id);
    // Installation has its own deadline. Only live streams need delivery feedback.
    const unanswered =
      bytes === undefined && (s.phase.kind === "playing" || s.phase.kind === "ended")
        ? s.link.unansweredSince
        : undefined;
    const ackAge = unanswered === undefined ? 0 : now - unanswered;
    // Allow one measured round trip for receipts, never for local queueing.
    const ackDelay = Math.max(0, ackAge - (s.peer.link.rtt ?? 0));
    const age = s.deferredAt === undefined ? ackDelay : now - s.deferredAt;
    if (
      !s.pressure &&
      (queued || age > 50 || ackAge >= 1000 || (bytes !== undefined && bytes >= 4096))
    ) {
      s.pressure = {
        since: s.deferredAt ?? (queued ? now : (unanswered ?? now)),
        lastAck: s.link.acknowledgedPacket,
        level: "reduced",
      };
    }

    const pressure = s.pressure;
    const progress = !pressure || s.link.acknowledgedPacket > pressure.lastAck;
    if (pressure) {
      const drained = bytes === undefined ? progress && ackDelay <= 50 : bytes <= 2048;
      if (!queued && drained && (age <= 50 || pressure.level === "paused")) {
        s.pressure = undefined;
        if (pressure.level === "paused" && s.phase.kind === "playing") this.reset(s, 6);
        return "normal";
      }
      const elapsed = now - pressure.since;
      if (elapsed >= 1000) {
        this.ctx.drop(s.peer, "room write stalled");
        return "paused";
      }
      const blockedMs = queued || bytes !== undefined ? elapsed : age;
      if ((bytes !== undefined && bytes > 16384) || blockedMs > 150) pressure.level = "paused";
    }
    // A quiet player or observer has no input packet to carry a receipt.
    if (bytes === undefined && (ackAge > 50 || !progress)) s.link.ping(this.tick, s.peerGen);
    return pressure?.level ?? "normal";
  }

  frame() {
    const now = this.ctx.now();
    let scanned = false;
    const due = this.due;
    this.due = false;
    for (const s of this.seats.values()) {
      s.link.liveness(this.tick, s.peerGen);
      if (s.peer.isGone) continue;
      const pressure = this.pressure(s, now);
      if (s.peer.isGone) continue;
      this.flushEvents(s);
      if (s.peer.isGone) continue;
      if (s.phase.kind === "sending" && now - s.phase.since >= 1000) {
        this.ctx.drop(s.peer, "baseline send timeout");
        continue;
      }
      if (s.phase.kind === "awaiting" && now - s.phase.since >= 1000) {
        this.ctx.drop(s.peer, "baseline acknowledgement timeout");
        continue;
      }
      if (
        s.events.length ||
        pressure === "paused" ||
        isCongested(this.ctx.transport(), s.peer.id)
      ) {
        if (due && (s.phase.kind === "playing" || s.phase.kind === "ended")) s.deferredAt ??= now;
        continue;
      }
      if (s.phase.kind === "loading" || s.phase.kind === "awaiting" || s.phase.kind === "retired")
        continue;
      if (s.phase.kind === "starting") {
        this.start(s);
        continue;
      }
      if (s.phase.kind === "sending") {
        const phase = s.phase;
        const part = phase.next === phase.parts.length - 1 ? "last" : "middle";
        if (this.send(s, phase.self, part, phase.parts[phase.next]!, now)) phase.next++;
        continue;
      }
      if (
        s.phase.kind === "ready"
          ? this.ctx.admission?.canPlace() === false ||
            (!this.lives.has(s.seat) && this.projection.placed?.(s.seat) === false)
          : !due && s.deferredAt === undefined
      )
        continue;
      if (!scanned) {
        this.ctx.scan(now);
        scanned = true;
      }
      const self = this.checkpoint(s);
      if (s.actor && s.actor !== self.actorId && s.phase.kind !== "ready") {
        this.reset(s, 4);
        continue;
      }
      const baseline = s.phase.kind === "ready";
      const splits = baseline ? undefined : s.sparse?.resumeTransfers();
      const records = this.results.has(s.seat)
        ? []
        : this.ctx.replicas.project(
            s.peer.delivery,
            s.seat,
            self.actorId,
            self.correction === "observation"
              ? (eid, seat, known) => this.projection.observation!.priority(eid, seat, known)
              : (eid, seat, known) => this.projection.priority(eid, seat, known),
            baseline,
            now,
            splits,
          );
      if (baseline) {
        const phase = this.freeze(s, self, records, now);
        const only = phase.parts.length === 1;
        if (this.send(s, phase.self, only ? "only" : "first", phase.parts[0]!, now)) phase.next++;
        else s.phase = { kind: "ready" };
        continue;
      }
      // The packer and the sparse release planner must see the same candidates.
      if (pressure === "reduced" || (s.phase.kind === "playing" && s.link.reduced)) {
        const firstFar = records.findIndex((record) => record.priority > 2);
        if (firstFar >= 0) records.length = firstFar;
      }
      const size = this.ctx.profile.snapshotBytes;
      let selected = selectRecords(records, size);
      let waiting = splits?.visible;
      if (s.sparse && !s.sparse.fits(selected)) {
        waiting ??= new Map();
        selected = selectRecords(records, size, s.sparse.reserveRows(records, waiting));
      }
      if (!this.send(s, self, "delta", selected, now, waiting)) s.deferredAt ??= now;
      else {
        s.deferredAt = undefined;
        if (self.correction === "death") s.phase = { kind: "ended" };
      }
    }
  }
  close() {
    this.seats.clear();
    this.retiring.clear();
    this.lives.clear();
    this.results.clear();
    this.generations.clear();
    this.sequences.clear();
    this.settled.clear();
    this.candidates.length = 0;
  }
}
