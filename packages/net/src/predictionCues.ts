import type { CueResult, CueResultListener, EventIdentity, InputFrame } from "./prediction";

interface PendingCue<C, Cue> {
  readonly cue: Cue;
  readonly frame: InputFrame<C>;
  readonly at: number;
  readonly preview?: InputFrame<C>;
}

/** One set per bound room/actor/generation. The event watermark lives on the connection. */
export class PredictionCues<C, Cue> {
  private readonly pending = new Set<PendingCue<C, Cue>>();
  readonly listeners = new Set<(cue: Cue, frame: InputFrame<C>) => void>();
  readonly results = new Set<CueResultListener<C, Cue>>();
  private readonly previews = new Map<Cue, PendingCue<C, Cue>>();
  // Canonical frames are unique to one stream and held by the 64-entry history.
  // A preview can share a sequence number with a different, later command.
  private readonly retired = new WeakMap<InputFrame<C>, Set<Cue>>();
  private now = 0;
  private resolved = 0;
  private find(seq: number, cue: Cue) {
    for (const entry of this.pending)
      if (entry.frame.inputSeq === seq && entry.cue === cue) return entry;
    return undefined;
  }
  private finish(entry: PendingCue<C, Cue>, status: CueResult, objectId?: number) {
    if (this.pending.delete(entry) && (status === "expired" || status === "cancelled")) {
      let kinds = this.retired.get(entry.frame);
      if (!kinds) {
        kinds = new Set();
        this.retired.set(entry.frame, kinds);
      }
      kinds.add(entry.cue);
    }
    for (const fn of this.results) fn(entry.cue, status, entry.frame, objectId, entry.preview);
  }
  private play(cue: Cue, frame: InputFrame<C>) {
    for (const fn of this.listeners) fn(cue, frame);
  }
  preview(cue: Cue, frame: InputFrame<C>) {
    if (this.previews.has(cue)) return;
    this.reserve();
    this.previews.set(cue, { cue, frame, at: this.now });
    this.play(cue, frame);
  }
  private reserve() {
    if (this.pending.size + this.previews.size < 256) return;
    const first = this.pending.values().next().value;
    if (first) this.finish(first, "expired");
    else {
      const preview = this.previews.values().next().value!;
      this.previews.delete(preview.cue);
      this.finish(preview, "expired");
    }
  }
  commit(cue: Cue, frame: InputFrame<C>, eligible: boolean) {
    if (this.retired.get(frame)?.has(cue) || this.find(frame.inputSeq, cue)) return;
    const preview = eligible ? this.previews.get(cue) : undefined;
    if (preview) this.previews.delete(cue);
    this.reserve();
    this.pending.add({ cue, frame, at: preview?.at ?? this.now, preview: preview?.frame });
    if (!preview) this.play(cue, frame);
  }
  cancelPreview() {
    for (const entry of this.previews.values()) this.finish(entry, "cancelled");
    this.previews.clear();
  }
  resolve(
    id: EventIdentity,
    cue: Cue,
    status: "accepted" | "rejected",
    frame: InputFrame<C> | undefined,
    fresh: boolean,
    objectId?: number,
  ) {
    if (id.eventSeq <= this.resolved) return;
    this.resolved = id.eventSeq;
    const pending = this.find(id.inputSeq, cue);
    if (pending) this.finish(pending, status, objectId);
    else if (frame && !this.retired.get(frame)?.has(cue)) {
      if (status === "accepted" && fresh) this.play(cue, frame);
      this.finish({ cue, frame, at: this.now }, status, objectId);
    }
  }
  advance(now: number) {
    this.now = now;
    for (const entry of this.pending) if (now - entry.at >= 3000) this.finish(entry, "expired");
    for (const entry of this.previews.values())
      if (now - entry.at >= 3000) {
        this.previews.delete(entry.cue);
        this.finish(entry, "expired");
      }
  }
  skipped(ack: number, mask: number) {
    for (const entry of this.pending) {
      const age = ack - entry.frame.inputSeq;
      if (age >= 0 && age < 32 && mask & (1 << age)) this.finish(entry, "cancelled");
    }
  }
  reset() {
    this.cancelPreview();
    for (const entry of this.pending) this.finish(entry, "cancelled");
    this.resolved = 0;
  }
}
