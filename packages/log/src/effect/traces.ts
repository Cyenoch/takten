import { Cause, Exit, Layer, Tracer } from "effect";

/** One finished span, without the values that went through it. */
export interface TraceRecord {
  readonly name: string;
  /** Milliseconds since 1970. */
  readonly start: number;
  readonly ms: number;
  readonly outcome: "done" | "failed" | "interrupted";
  readonly attributes: Readonly<Record<string, unknown>>;
}

export interface TraceRing {
  /** Provide it to the program whose spans are to be kept. */
  readonly layer: Layer.Layer<never>;
  /** The kept spans, in the order in which they ended. */
  records(): readonly TraceRecord[];
  clear(): void;
}

function outcomeOf(exit: Exit.Exit<unknown, unknown>): TraceRecord["outcome"] {
  if (Exit.isSuccess(exit)) return "done";
  return Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failed";
}

const NANOS_PER_MS = 1e6;

class RecordedSpan extends Tracer.NativeSpan {
  constructor(
    options: Parameters<Tracer.Tracer["span"]>[0],
    private readonly keep: (record: TraceRecord) => void,
  ) {
    super(options);
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (this.status._tag === "Ended") return;
    super.end(endTime, exit);
    if (!this.sampled) return;
    this.keep({
      name: this.name,
      start: Number(this.startTime) / NANOS_PER_MS,
      ms: Number(endTime - this.startTime) / NANOS_PER_MS,
      outcome: outcomeOf(exit),
      attributes: Object.fromEntries(this.attributes),
    });
  }
}

/**
 * Keeps the last `capacity` finished spans in memory: how long each `Effect.fn("Assets.load")` took and whether it
 * failed. Nothing is redacted, so it stays empty in production builds.
 */
export function traceRing(capacity = 500): TraceRing {
  let kept: TraceRecord[] = [];
  const keep = (record: TraceRecord) => {
    kept.push(record);
    if (kept.length > capacity) kept.shift();
  };
  const tracer = Tracer.make({ span: (options) => new RecordedSpan(options, keep) });
  return {
    layer:
      process.env.NODE_ENV === "production" ? Layer.empty : Layer.succeed(Tracer.Tracer, tracer),
    records: () => [...kept],
    clear() {
      kept = [];
    },
  };
}
