import type { ByteReader } from "./bytes";
import type { Peer } from "./replication";
import type {
  ClientPrediction,
  InputFrame,
  MotionReader,
  PredictionModel,
  SelfFrame,
} from "./prediction";
import {
  PredictionLink,
  type PredictionContext,
  type PredictionSession,
} from "./predictionSession";
import {
  MAX_U32,
  WorldMessage,
  commandRecord,
  inputBytes,
  readControl,
  readOutcomes,
  readPrefix,
  readSnapshot,
  requireWire,
  type CommandRecord,
  type Outcome,
  type PacketHeader,
  type PublicRecord,
} from "./predictionWire";
import { type FixedLayout, encodeFixed } from "./schemaCodec";
import { sameBytes } from "./stream";

type Phase<S> =
  | { kind: "joining" | "waiting" | "installed" | "ended" | "closed" }
  | { kind: "playing"; firstTick: number }
  | {
      kind: "assembling";
      self: SelfFrame<S>;
      start: number;
      parts: number;
      size: number;
      records: PublicRecord[];
      events: Outcome[];
    };

export class PredictionClient<C, S, Cue> implements ClientPrediction<C, S, Cue>, PredictionSession {
  private phase: Phase<S> = { kind: "joining" };
  private link?: PredictionLink;
  private last: SelfFrame<S> | undefined;
  private minimumGen = 0;
  private stateAt = 0;
  private bare: S | undefined;
  private gen = 0;
  private frontier = 0;
  private sent = 0;
  private eventSeq = 0;
  private replayed = 0;
  private correction = 0;
  private late = 0;
  private readonly dispositionKeys = new Set<string>();
  private readonly records: CommandRecord<C>[] = [];
  private readonly listeners = new Set<(cue: Cue, frame: InputFrame<C>) => void>();
  constructor(
    private readonly ctx: PredictionContext,
    private readonly command: FixedLayout<C>,
    private readonly self: FixedLayout<S>,
    private readonly model: PredictionModel<C, S, Cue>,
    private readonly motion?: MotionReader,
  ) {}
  get firstTick() {
    return this.phase.kind === "playing" ? this.phase.firstTick : undefined;
  }
  checkpoint() {
    return this.last;
  }
  state() {
    return this.bare;
  }
  onCue(fn: (cue: Cue, frame: InputFrame<C>) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  sampleRemote(id: number, tick: number) {
    if (!this.motion || id === this.last?.actorId || !Number.isFinite(tick)) return undefined;
    const r = this.ctx.replicas.sample(id, tick);
    return r && this.motion(r.slots, id, r.jump, tick);
  }
  stats() {
    return {
      rttMs: this.link?.peer.link.rtt,
      jitterMs: this.link?.jitter ?? 0,
      stateAgeMs: this.last ? this.ctx.now() - this.stateAt : 0,
      inputDepth: this.last?.queuedTicks ?? 0,
      lateFraction: this.late,
      replayedSteps: this.replayed,
      correctionMetres: this.correction,
      bufferedBytes: this.link ? this.ctx.transport().waitingBytes(this.link.peer.id) : undefined,
    };
  }
  joined(peer: Peer) {
    const { stepRate, snapshotRate, versionCode } = this.ctx.profile;
    this.link = new PredictionLink(this.ctx, peer, stepRate, snapshotRate);
    if (this.last?.correction === "observation") this.clearView();
    this.minimumGen = this.gen = this.eventSeq = 0;
    this.dispositionKeys.clear();
    this.wait();
    this.link.control(0, 0, { op: "ready", versionCode });
  }
  private wait() {
    this.phase = { kind: "waiting" };
    this.records.length = this.sent = this.frontier = 0;
  }
  private clearView() {
    this.last = this.bare = undefined;
    this.ctx.replicas.clearView();
  }
  left(peer: Peer) {
    if (peer !== this.link?.peer) return;
    this.wait();
    if (this.last?.correction === "observation") this.clearView();
    this.link = undefined;
  }
  resync(reason: number) {
    if (!this.link || !this.gen) throw new Error("[net] no control generation to reset");
    this.wait();
    this.link.control(this.last?.tick ?? 0, this.gen, { op: "resync", reason });
  }
  submit(command: C, displayedTick: number, suppressed = false) {
    if (!this.link || this.phase.kind !== "playing" || !this.last || this.bare === undefined)
      throw new Error("[net] submit requires an installed baseline and start");
    if (this.frontier === MAX_U32 || this.frontier - this.last.ackInputSeq >= 64) {
      this.resync(5);
      throw new RangeError("[net] input history exhausted");
    }
    if (suppressed && this.sent < this.frontier) {
      this.flush(false);
      if (this.sent < this.frontier) {
        this.resync(5);
        throw new Error("[net] pending inputs cannot precede suppression");
      }
    }
    const record = commandRecord(
      this.command,
      suppressed ? this.command.substitute() : command,
      this.gen,
      this.frontier + 1,
      displayedTick,
    );
    const { frame } = record;
    this.bare = this.model.advance(this.bare, frame, 1 / this.ctx.profile.stepRate, (cue) => {
      for (const fn of this.listeners) fn(cue, frame);
    });
    this.records.push(record);
    if (this.records.length > 64) this.records.shift();
    this.frontier++;
    if (suppressed || !this.ctx.app.isStepping || this.frontier - this.sent >= 4)
      this.flush(suppressed);
    return frame;
  }
  private flush(suppressed: boolean) {
    if (this.sent >= this.frontier || !this.link || !this.last || this.phase.kind !== "playing")
      return;
    const group = this.records.filter(
      (r) => r.frame.inputSeq >= this.sent - 1 && r.frame.inputSeq <= this.sent + 4,
    );
    if (this.link.send(inputBytes(this.link.header(this.last.tick), group, suppressed)))
      this.sent = group.at(-1)!.frame.inputSeq;
  }
  receive(peer: Peer, type: number, r: ByteReader) {
    const link = this.link;
    if (!link || link.peer !== peer) return;
    if (type === WorldMessage.messages) {
      const events = readOutcomes(r, this.ctx.config.messages);
      // A reset can precede the final outcomes of the last committed step. Continue
      // its sequence until a replacement view establishes a new watermark.
      if (this.phase.kind === "waiting" && this.last?.controlGen !== this.gen) {
        link.heard();
        return;
      }
      const open = this.phase.kind === "assembling" ? this.phase : undefined;
      let seq =
        open?.events.at(-1)?.identity.eventSeq ?? open?.self.eventWatermark ?? this.eventSeq;
      const pending: Outcome[] = [];
      for (const event of events) {
        if (event.identity.eventSeq <= seq) continue;
        requireWire(event.identity.eventSeq === seq + 1, "gap in outcomes");
        seq++;
        pending.push(event);
      }
      if (open) {
        requireWire(
          open.events.length + pending.length <= 128,
          "baseline outcome capacity exceeded",
        );
        open.events.push(...pending);
      } else this.dispatch(pending);
      link.heard();
      return;
    }
    requireWire(
      type === WorldMessage.snapshot || type === WorldMessage.control,
      "unexpected predicted message",
    );
    const length = r.remaining + 1;
    const h = readPrefix(r);
    if (type === WorldMessage.control) {
      const { op, value, gen } = readControl(r);
      if (gen < this.gen) return;
      if (op !== "retire" && op !== "ping" && op !== "pong" && gen < this.minimumGen) return;
      requireWire(op === "retire" || gen === this.gen, "unexpected control generation");
      if (!link.valid(h)) return;
      if (op === "ping" || op === "pong")
        return link.respond(h, op, value, this.last?.tick ?? 0, this.gen);
      if (op === "retire") {
        requireWire(value > gen && value > this.minimumGen, "invalid retirement generation");
        link.accept(h);
        this.gen = gen;
        this.minimumGen = value;
        this.wait();
        this.clearView();
      } else if (op === "start") {
        requireWire(
          this.phase.kind === "installed" &&
            value > h.step &&
            this.last &&
            h.step >= this.last.tick,
          "unexpected start",
        );
        link.accept(h);
        this.phase = { kind: "playing", firstTick: value };
      } else {
        requireWire(op === "resync" && gen !== 0, "invalid client-only control");
        link.accept(h);
        this.wait();
      }
      return;
    }
    const open = this.phase.kind === "assembling" ? this.phase : undefined;
    const { self, records, part, first, last } = readSnapshot(
      r,
      h,
      this.self,
      this.ctx.config.components,
      !!open,
    );
    if (
      self.controlGen < this.minimumGen ||
      self.controlGen < this.gen ||
      (this.phase.kind === "waiting" && self.controlGen === this.gen)
    )
      return;
    requireWire(open ? !first : first || !last, "unexpected baseline boundary");
    if (!link.valid(h)) return;
    if (part === "delta") {
      requireWire(
        length <= 2048 &&
          self.controlGen === this.gen &&
          (this.phase.kind === "playing" || this.phase.kind === "ended") &&
          this.last &&
          self.actorId === this.last.actorId &&
          self.tick >= this.last.tick &&
          self.ackInputSeq >= this.last.ackInputSeq &&
          self.eventWatermark <= this.eventSeq &&
          self.eventWatermark >= this.last.eventWatermark &&
          (this.phase.kind === "playing"
            ? self.ackInputSeq === Math.max(0, self.tick - this.phase.firstTick + 1)
            : (self.correction === "death" || self.correction === "observation") &&
              self.ackInputSeq === this.last.ackInputSeq),
        "invalid delta boundary",
      );
      this.install(link, h, self, records, false, []);
      return;
    }
    requireWire(
      length <= 4096 && self.ackInputSeq === 0 && self.skippedMask === 0 && self.queuedTicks === 0,
      "invalid baseline part",
    );
    if (!open)
      requireWire(
        this.phase.kind === "waiting" &&
          self.controlGen > this.gen &&
          self.eventWatermark >= this.eventSeq,
        "invalid baseline generation or watermark",
      );
    const series = open ?? {
      kind: "assembling" as const,
      self,
      start: this.ctx.now(),
      parts: 0,
      size: 0,
      records: [],
      events: [],
    };
    requireWire(
      series.parts < 8 && series.size + length <= 32768 && this.ctx.now() - series.start < 1000,
      "baseline capacity or timeout",
    );
    requireWire(
      series.self.tick === self.tick &&
        series.self.controlGen === self.controlGen &&
        series.self.actorId === self.actorId &&
        series.self.eventWatermark === self.eventWatermark &&
        series.self.correction === self.correction &&
        sameBytes(encodeFixed(this.self, series.self.state), encodeFixed(this.self, self.state)),
      "mismatched baseline boundary",
    );
    const ids = new Set(series.records.map((r) => r.id));
    for (const record of records)
      requireWire(
        !record.gone && record.header && !ids.has(record.id),
        "duplicate or incomplete baseline entry",
      );
    if (part === "first" || part === "middle") {
      requireWire(series.parts < 7, "baseline needs a ninth part");
      link.accept(h);
      this.gen = self.controlGen;
      series.records.push(...records);
      series.parts++;
      series.size += length;
      this.phase = series;
    } else this.install(link, h, self, [...series.records, ...records], true, series.events);
  }
  private dispatch(events: readonly Outcome[]) {
    for (const event of events) {
      this.eventSeq = event.identity.eventSeq;
      const { message, identity, values } = event;
      if (message.disposition && identity.inputSeq) {
        const key = JSON.stringify([
          identity.actorId,
          identity.controlGen,
          identity.inputSeq,
          values[message.disposition],
        ]);
        if (this.dispositionKeys.has(key)) continue;
        this.dispositionKeys.add(key);
      }
      this.ctx.dispatch(event);
    }
  }
  private install(
    link: PredictionLink,
    h: PacketHeader,
    self: SelfFrame<S>,
    records: readonly PublicRecord[],
    baseline: boolean,
    events: readonly Outcome[],
  ) {
    const apply = this.ctx.replicas.prepareProjection(
      records,
      self.actorId,
      self.tick,
      baseline,
      this.ctx.spawn,
    );
    let state = self.state;
    this.replayed = 0;
    if (!baseline && self.correction !== "death" && self.correction !== "observation") {
      for (const { frame } of this.records)
        if (frame.inputSeq > self.ackInputSeq) {
          state = this.model.advance(state, frame, 1 / this.ctx.profile.stepRate, () => {});
          this.replayed++;
        }
    }
    this.correction =
      this.bare !== undefined && this.model.distance ? this.model.distance(this.bare, state) : 0;
    const notify = apply();
    link.accept(h);
    this.last = self;
    this.bare = state;
    this.stateAt = this.ctx.now();
    this.gen = self.controlGen;
    let skipped = 0;
    for (let mask = self.skippedMask; mask; mask &= mask - 1) skipped++;
    this.late = skipped / Math.max(1, Math.min(self.ackInputSeq, 32));
    if (self.ackInputSeq > this.frontier) this.records.length = 0;
    this.frontier = Math.max(self.ackInputSeq, this.frontier);
    this.sent = Math.max(this.sent, self.ackInputSeq);
    if (baseline) {
      this.eventSeq = self.eventWatermark;
      this.records.length = this.sent = this.frontier = 0;
      this.phase = { kind: "installed" };
    }
    if (self.correction === "death" || self.correction === "observation") {
      this.phase = { kind: "ended" };
      this.records.length = 0;
    }
    notify();
    if (baseline) {
      link.control(self.tick, this.gen, { op: "baselineApplied", tick: self.tick });
      this.dispatch(events);
    }
  }
  frame() {
    if (this.phase.kind === "assembling" && this.ctx.now() - this.phase.start >= 1000) {
      this.resync(6);
      return;
    }
    this.flush(false);
    this.link?.liveness(this.gen ? (this.last?.tick ?? 0) : 0, this.gen);
  }
  close() {
    if (this.last?.correction === "observation") this.clearView();
    this.wait();
    this.phase = { kind: "closed" };
    this.link = undefined;
    this.listeners.clear();
    this.dispositionKeys.clear();
  }
}
