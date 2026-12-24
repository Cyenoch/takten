import type { PredictionModel, SelfFrame } from "./prediction";
import type { CommandRecord } from "./predictionWire";

const silent = () => {};

/** One controller's canonical records. Replaying never enters App or the live emitter. */
export class PredictionHistory<C, S, Cue> {
  private readonly records = Array.from<CommandRecord<C> | undefined>({ length: 64 });
  private readonly states = Array.from<S | undefined>({ length: 64 });
  private staged?: { shown: S; state: S; through: number; remaining: number; stalls: number };
  private live?: S;
  private acknowledged = 0;
  private atAck?: S;
  frontier = 0;
  replayed = 0;
  error = 0;
  corrections = 0;
  constructor(
    private readonly model: PredictionModel<C, S, Cue>,
    private readonly dt: number,
  ) {}

  get remaining() {
    return this.staged?.remaining ?? 0;
  }
  get state() {
    return this.staged ? this.staged.shown : this.live;
  }
  get unconfirmed() {
    return this.frontier - this.acknowledged;
  }
  reset(state: S | undefined) {
    this.records.fill(undefined);
    this.states.fill(undefined);
    this.acknowledged = this.frontier = this.replayed = this.error = 0;
    this.staged = undefined;
    this.live = this.atAck = state;
  }
  record(seq: number) {
    const entry = this.records[seq & 63];
    return entry?.frame.inputSeq === seq ? entry : undefined;
  }
  predict(record: CommandRecord<C>, emit: (cue: Cue, origin?: number) => void) {
    const seq = record.frame.inputSeq;
    if (seq - this.acknowledged > 32) return "overrun";
    if (seq !== this.frontier + 1 || this.live === undefined) return "gap";
    const next = this.model.advance(this.live, record.frame, this.dt, emit);
    this.records[seq & 63] = record;
    this.states[seq & 63] = this.live = next;
    this.frontier = seq;
    return undefined;
  }
  /** Process at most one checkpoint or one continuation per display frame. */
  reconcile(self: SelfFrame<S> | undefined) {
    this.replayed = 0;
    const prior = this.staged;
    if (!self && !prior) return;
    if (self) {
      const ack = self.ackInputSeq;
      const predicted =
        ack === this.acknowledged ? this.atAck : this.record(ack) && this.states[ack & 63];
      this.error =
        predicted !== undefined && this.model.distance
          ? this.model.distance(predicted, self.state)
          : 0;
      this.acknowledged = ack;
      this.atAck = self.state;
      this.frontier = Math.max(ack, this.frontier);
      this.corrections++;
    }
    let through = self ? self.ackInputSeq : prior!.through;
    let state = self ? self.state : prior!.state;
    const pending = this.frontier - through;
    if (pending > 32) return "overrun";
    const limit = prior || pending > 16 ? 8 : 16;
    while (through < this.frontier && this.replayed < limit) {
      const entry = this.record(++through);
      if (!entry || (self && entry.frame.controlGen !== self.controlGen)) return "gap";
      state = this.model.advance(state, entry.frame, this.dt, silent);
      this.states[through & 63] = state;
      this.replayed++;
    }
    if (through === this.frontier) {
      this.live = state;
      this.staged = undefined;
      return;
    }
    const remaining = this.frontier - through;
    const stalls = prior && remaining >= prior.remaining ? prior.stalls + 1 : 0;
    if (stalls >= 3) return "stalled";
    this.staged = { shown: prior ? prior.shown : this.live!, state, through, remaining, stalls };
    return undefined;
  }
}
