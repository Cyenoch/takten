import { LiveInput } from "@takten/input";
import { PredictionClock } from "./predictionClock";
import { PredictionCues } from "./predictionCues";
import { PredictionHistory } from "./predictionHistory";
import type { ByteReader } from "./bytes";
import type { Peer } from "./replication";
import type {
  ClientPrediction,
  CueResultListener,
  EventIdentity,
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
      eventBytes: number;
      events: Outcome[];
    };

export class PredictionClient<C, S, Cue> implements ClientPrediction<C, S, Cue>, PredictionSession {
  private phase: Phase<S> = { kind: "joining" };
  private link?: PredictionLink;
  /** The link whose last complete view belongs to this local timeline. */
  private viewLink?: PredictionLink;
  private last: SelfFrame<S> | undefined;
  private minimumGen = 0;
  private stateAt = 0;
  private watchdog = false;
  private get blocked() {
    if (!this.watchdog || !this.link) return false;
    const now = this.ctx.now();
    const since = this.link.unansweredSince;
    const backlog = this.ctx.transport().waitingBytes(this.link.peer.id);
    return (
      now - this.stateAt >= 250 ||
      (since !== undefined && now - since >= 250 && (backlog === undefined || backlog > 0))
    );
  }
  private readonly history: PredictionHistory<C, S, Cue>;
  private pending?: SelfFrame<S>;
  private recoveryCause?: "overrun" | "gap" | "stalled";
  private owed = 0;
  private readonly clock: PredictionClock;
  private displayed?: number;
  private epoch: number;
  private restored: number;
  get displayTick() {
    return this.clock.displayTick;
  }
  presented(tick: number) {
    if (this.phase.kind === "playing" && tick >= (this.displayed ?? 0) && Number.isFinite(tick))
      this.displayed = tick;
  }
  private readonly batch: CommandRecord<C>[] = [];
  private readonly suppression = new Uint8Array(64);
  private current?: InputFrame<C>;
  private readonly cues = new PredictionCues<C, Cue>();
  private previewTick?: number;
  private eligibleStep = 0;
  private readonly checkpoints = new Set<(frame: SelfFrame<S>) => void>();
  private readonly corrections = new Set<
    (before: S, after: S, reason: SelfFrame<S>["correction"]) => void
  >();
  private reason: SelfFrame<S>["correction"] = "normal";
  private readonly emit = (cue: Cue, origin = this.current!.inputSeq) => {
    const frame =
      origin === this.current!.inputSeq ? this.current : this.history.record(origin)?.frame;
    if (frame) this.cues.commit(cue, frame, this.eligible() && frame === this.current);
  };
  private readonly emitPreview = (cue: Cue, origin = this.current!.inputSeq) => {
    if (origin !== this.current!.inputSeq) return;
    this.previewTick ??= this.current!.viewTick + this.current!.viewFraction / 256;
    this.cues.preview(cue, this.current!);
  };
  private eligible() {
    return this.ctx.app.stepIndex >= this.eligibleStep;
  }
  preview(command: C) {
    const state = this.state();
    if (this.phase.kind !== "playing" || state === undefined || !this.last) return;
    if (this.history.remaining || this.history.unconfirmed >= 32) return state;
    const tick = this.previewTick ?? this.displayed ?? this.last.tick;
    this.current = commandRecord(this.command, command, this.gen, this.frontier + 1, tick).frame;
    return this.model.advance(state, this.current, this.ctx.app.stepDt, this.emitPreview);
  }
  cancelPreview() {
    this.previewTick = undefined;
    this.cues.cancelPreview();
  }
  onResult(fn: CueResultListener<C, Cue>) {
    this.cues.results.add(fn);
    return () => this.cues.results.delete(fn);
  }
  onCorrection(fn: (before: S, after: S, reason: SelfFrame<S>["correction"]) => void) {
    this.corrections.add(fn);
    return () => this.corrections.delete(fn);
  }
  resolveCue(id: EventIdentity, cue: Cue, status: "accepted" | "rejected", objectId?: number) {
    if (
      id.controlGen !== this.gen ||
      id.actorId !== this.last?.actorId ||
      this.dispatching !== id ||
      this.phase.kind !== "playing"
    )
      return;
    const fresh = this.clock.estimate(this.ctx.now()) - id.tick <= 0.15 * this.ctx.profile.stepRate;
    this.cues.resolve(id, cue, status, this.history.record(id.inputSeq)?.frame, fresh, objectId);
  }
  private gen = 0;
  private get frontier() {
    return this.history.frontier;
  }
  private sent = 0;
  private eventSeq = 0;

  private late = 0;
  private readonly dispositionKeys = new Set<string>();
  private dispatching?: EventIdentity;

  constructor(
    private readonly ctx: PredictionContext,
    private readonly command: FixedLayout<C>,
    private readonly self: FixedLayout<S>,
    private readonly model: PredictionModel<C, S, Cue>,
    private readonly motion?: MotionReader,
  ) {
    this.clock = new PredictionClock(ctx.profile.stepRate, ctx.profile.snapshotRate);
    this.epoch = ctx.app.timelineEpoch;
    this.restored = ctx.app.world.restoreCount;
    this.history = new PredictionHistory(model, 1 / ctx.profile.stepRate);
    ctx.app.setStepper((seconds) => {
      const { app } = ctx;
      const cut = this.epoch !== app.timelineEpoch || this.restored !== app.world.restoreCount;
      const reset = cut || seconds >= 0.25;
      if (cut) this.viewLink = undefined;
      this.epoch = app.timelineEpoch;
      this.restored = app.world.restoreCount;
      if (reset) {
        this.owed = 0;
        if (this.phase.kind === "playing" || (cut && this.phase.kind === "installed"))
          this.resync(5);
        app.tryGet(LiveInput)?.discardPending();
      }
      this.beginFrame();
      const dt = app.stepDt;
      const max = app.options.maxStepsPerFrame ?? 5;
      if (!reset) this.owed += seconds * this.clock.inputSpeed;
      const due = Math.min(max, Math.floor(this.owed / dt));
      if (this.phase.kind === "playing" && this.history.unconfirmed + due > 32) {
        this.recoveryCause = "overrun";
        this.resync(5);
        return { steps: 0, alpha: 0 };
      }
      const input = app.tryGet(LiveInput);
      this.eligibleStep = app.stepIndex + Math.max(0, due - 1);
      input?.deferUntil(this.eligibleStep);
      const phase = this.phase;
      let steps = 0;
      try {
        // A step hook can retire this phase and clear its accumulator.
        for (; steps < due && this.phase === phase; steps++) {
          this.owed -= dt;
          app.step();
        }
      } finally {
        input?.deferUntil(0);
        this.eligibleStep = 0;
      }
      if (this.owed >= dt) this.owed %= dt;
      return { steps, alpha: Math.max(0, this.owed / dt) };
    });
  }
  get firstTick() {
    return this.phase.kind === "playing" ? this.phase.firstTick : undefined;
  }
  checkpoint() {
    return this.last;
  }
  onCheckpoint(fn: (frame: SelfFrame<S>) => void) {
    this.checkpoints.add(fn);
    return () => this.checkpoints.delete(fn);
  }
  state() {
    return this.history.state;
  }
  onCue(fn: (cue: Cue, frame: InputFrame<C>) => void) {
    this.cues.listeners.add(fn);
    return () => this.cues.listeners.delete(fn);
  }
  sampleRemote(id: number, tick = this.displayTick) {
    if (!this.motion || id === this.last?.actorId || !Number.isFinite(tick)) return undefined;
    const replica = this.ctx.replicas.byId.get(id);
    return replica && this.motion(replica, tick, this.ctx.profile.stepRate, this.last?.tick ?? 0);
  }
  stats() {
    return {
      rttMs: this.link?.peer.link.rtt,
      jitterMs: this.link?.jitter ?? 0,
      blocked: this.blocked,
      stateAgeMs: this.last ? this.ctx.now() - this.stateAt : 0,
      inputDepth: this.last?.queuedTicks ?? 0,
      serverTick: this.clock.serverTick,
      displayTick: this.clock.displayTick,
      inputSpeed: this.clock.inputSpeed,
      bufferMs: this.clock.bufferMs,
      offsetMs: this.clock.offsetMs,
      lateFraction: this.late,
      replayedSteps: this.history.replayed,
      replayRemaining: this.history.remaining,
      corrections: this.history.corrections,
      recoveryCause: this.recoveryCause,
      correctionMetres: this.history.error,
      bufferedBytes: this.link ? this.ctx.transport().waitingBytes(this.link.peer.id) : undefined,
    };
  }
  joined(peer: Peer) {
    const { stepRate, snapshotRate, versionCode } = this.ctx.profile;
    this.watchdog = false;
    this.link = new PredictionLink(this.ctx, peer, stepRate, snapshotRate);
    if (this.last?.correction === "observation") this.clearView();
    this.minimumGen = this.gen = this.eventSeq = 0;
    this.dispositionKeys.clear();
    this.wait();
    this.ctx.clientPhase("loading");
    this.link.control(0, 0, { op: "ready", versionCode });
  }
  private wait() {
    this.ctx.app.tryGet(LiveInput)?.discardPending();
    this.phase = { kind: "waiting" };
    this.displayed = this.previewTick = undefined;
    this.cues.reset();
    // The current replicas stay drawable while the replacement is assembled.
    this.clock.reset(this.last ? this.clock.displayTick : 0);
    this.link?.peer.link.resetTiming();
    this.pending = undefined;
    this.reason = "normal";
    this.history.reset(this.last?.state);
    this.sent = 0;
    this.owed = 0;
  }
  private clearView() {
    this.last = undefined;
    this.viewLink = undefined;
    this.ctx.replicas.clearView();
  }
  left(peer: Peer) {
    if (peer !== this.link?.peer) return;
    this.viewLink = undefined;
    if (this.last?.correction === "observation") this.clearView();
    this.wait();
    this.link = undefined;
  }
  resync(reason: number) {
    if (!this.link || !this.gen) throw new Error("[net] no control generation to reset");
    this.wait();
    this.link.control(this.last?.tick ?? 0, this.gen, { op: "resync", reason });
  }
  submit(command: C, displayedTick = this.displayed ?? this.last?.tick ?? 0, suppressed = false) {
    const frame = this.enqueue(
      suppressed ? this.command.substitute() : command,
      displayedTick,
      suppressed,
    );
    if (!this.ctx.app.isStepping) this.flush();
    return frame;
  }
  private enqueue(command: C, displayedTick: number, suppressed: boolean) {
    if (
      !this.link ||
      this.phase.kind !== "playing" ||
      !this.last ||
      this.history.state === undefined
    )
      throw new Error("[net] submit requires an installed baseline and start");
    if (this.frontier === MAX_U32) {
      this.resync(5);
      throw new RangeError("[net] input history exhausted");
    }
    if (suppressed) this.cancelPreview();
    const record = commandRecord(
      this.command,
      command,
      this.gen,
      this.frontier + 1,
      this.eligible() ? (this.previewTick ?? displayedTick) : displayedTick,
    );
    const { frame } = record;
    this.current = frame;
    const fault = this.history.predict(record, this.emit);
    if (fault) {
      this.recoveryCause = fault;
      this.resync(5);
      throw new RangeError("[net] input history " + fault);
    }
    if (this.eligible()) this.cancelPreview();
    this.suppression[frame.inputSeq & 63] = Number(suppressed);
    return frame;
  }
  private flush(maxNew = 4) {
    if (!this.link || !this.last || this.phase.kind !== "playing") return;
    const group = this.batch;
    while (this.sent < this.frontier && !this.link.waitingForDrain) {
      group.length = 0;
      const first = this.sent + 1;
      const suppressed = this.suppression[first & 63];
      const last = Math.min(this.sent + maxNew, this.frontier);
      // A suppression boundary must never relabel a lost, retransmitted action as neutral.
      let start = first;
      while (
        start > Math.max(1, first - 2) &&
        this.suppression[(start - 1) & 63] === suppressed &&
        this.history.record(start - 1)
      )
        start--;
      for (let seq = start; seq <= last; seq++) {
        if (this.suppression[seq & 63] !== suppressed) break;
        group.push(this.history.record(seq)!);
      }
      if (!this.link.send(inputBytes(this.link.header(this.last.tick), group, !!suppressed)))
        return;
      this.sent = group.at(-1)!.frame.inputSeq;
    }
  }
  receive(peer: Peer, type: number, r: ByteReader) {
    const link = this.link;
    if (!link || link.peer !== peer) return;
    if (type === WorldMessage.messages) {
      const eventBytes = r.remaining;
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
          open.events.length + pending.length <= 128 && open.eventBytes + eventBytes <= 16384,
          "baseline outcome capacity exceeded",
        );
        open.eventBytes += eventBytes;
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
        this.watchdog = false;
        this.clearView();
        this.wait();
      } else if (op === "start") {
        // The host may have sent start before receiving our reset of the installed baseline.
        if (this.phase.kind === "waiting" && this.last?.controlGen === gen) return;
        requireWire(
          this.phase.kind === "installed" &&
            value > h.step &&
            this.last &&
            h.step >= this.last.tick,
          "unexpected start",
        );
        link.accept(h);
        if (peer.link.measurement) this.clock.observe(peer.link.measurement);
        this.stateAt = peer.receivedAt;
        this.watchdog = true;
        this.phase = { kind: "playing", firstTick: value };
        // A delayed baseline can dominate the average even after the start
        // exchange has measured a shorter trip. Do not pad that delay twice.
        const rtt = Math.min(peer.link.rtt ?? 0, peer.link.measurement?.rtt ?? Infinity);
        // Credit the ticks already granted by the host. Extra input only fills the
        // remainder of the round trip plus a two-step post-consumption queue.
        const age = this.ctx.now() - peer.receivedAt;
        const arrival = h.step + Math.ceil(((rtt + age) * this.ctx.profile.stepRate) / 1000);
        const lead = rtt > 0 ? Math.min(6, Math.max(0, arrival + 3 - value)) : 0;
        if (lead) {
          const neutral = this.command.substitute();
          for (let i = 0; i < lead; i++) this.enqueue(neutral, h.step, true);
          // The initial batch has no overlap, so all six wire slots are available.
          this.flush(lead);
        }
        this.ctx.clientPhase("playing");
      } else {
        requireWire(op === "resync" && gen !== 0, "invalid client-only control");
        this.watchdog = false;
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
            ? self.ackInputSeq === this.last.ackInputSeq ||
              self.ackInputSeq === Math.max(0, self.tick - this.phase.firstTick + 1)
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
      eventBytes: 0,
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
      this.dispatching = identity;
      try {
        this.ctx.dispatch(event);
      } finally {
        this.dispatching = undefined;
      }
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
    const projection = baseline ? (link === this.viewLink ? "resync" : "initial") : "delta";
    const apply = this.ctx.replicas.prepareProjection(
      records,
      self.actorId,
      self.tick,
      projection,
      this.ctx.spawn,
    );
    const notify = apply();
    link.accept(h);
    if (link.peer.link.measurement) this.clock.observe(link.peer.link.measurement);
    this.clock.snapshot(self.tick, h.sentAt, link.peer.receivedAt, self.queuedTicks, projection);
    this.viewLink = link;
    this.last = self;

    this.stateAt = link.peer.receivedAt;
    this.gen = self.controlGen;
    let skipped = 0;
    for (let mask = self.skippedMask; mask; mask &= mask - 1) skipped++;
    this.late = skipped / Math.max(1, Math.min(self.ackInputSeq, 32));
    const ended = self.correction === "death" || self.correction === "observation";
    if (baseline || ended) {
      this.watchdog = false;
      this.pending = undefined;
      this.previewTick = undefined;
      this.cues.reset();
      this.history.reset(self.state);
      this.reason = self.correction;
      this.sent = 0;
      if (baseline) {
        this.eventSeq = self.eventWatermark;
        this.dispositionKeys.clear();
      }
      this.phase = { kind: ended ? "ended" : "installed" };
    } else {
      this.cues.skipped(self.ackInputSeq, self.skippedMask);
      if (self.correction === "jump") this.reason = "jump";
      this.pending = self;
    }
    const installed = this.phase;
    notify();
    for (const fn of this.checkpoints) fn(self);
    // A listener can close the session or request a new baseline.
    if (baseline && this.phase === installed) {
      this.ctx.clientPhase("ready");
      link.control(self.tick, this.gen, { op: "baselineApplied", tick: self.tick });
      if (link.peer.isGone) return;
      this.dispatch(events);
      if (ended) this.ctx.clientPhase("ended");
    }
  }
  beginFrame() {
    this.cues.advance(this.ctx.now());
    const before = this.history.state;
    this.ctx.drain();
    this.clock.sample(this.ctx.now(), this.link?.reduced);
    const self = this.pending;
    this.pending = undefined;
    if (self) this.sent = Math.max(this.sent, self.ackInputSeq);
    const updating = !!self || !!this.history.remaining || this.reason !== "normal";
    const fault = this.history.reconcile(self);
    if (updating && !fault && !this.history.remaining) {
      if (before !== undefined)
        for (const fn of this.corrections) fn(before, this.history.state!, this.reason);
      this.reason = "normal";
    }
    if (fault) {
      this.recoveryCause = fault;
      this.resync(5);
    }
  }
  frame() {
    if (this.watchdog && this.link && this.ctx.now() - this.stateAt >= 1500) {
      this.ctx.drop(this.link.peer, "room state stalled");
      return;
    }
    if (this.phase.kind === "assembling" && this.ctx.now() - this.phase.start >= 1000) {
      this.resync(6);
      return;
    }
    this.flush();
    this.link?.liveness(this.gen ? (this.last?.tick ?? 0) : 0, this.gen);
  }
  close() {
    if (this.last?.correction === "observation") this.clearView();
    this.ctx.app.setStepper(undefined);
    this.wait();
    this.phase = { kind: "closed" };
    this.link = undefined;
    this.viewLink = undefined;
    this.cues.listeners.clear();
    this.cues.results.clear();
    this.checkpoints.clear();
    this.corrections.clear();
    this.dispositionKeys.clear();
  }
}
