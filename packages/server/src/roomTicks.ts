import type { App, Stepper } from "@takten/core";
import type { WorldHost } from "@takten/net";
import type { ManualClock } from "@takten/platform/headless";
import type { SettleReason } from "./roomState";

const SECOND = 1_000_000_000n;

interface Running {
  readonly epochNs: bigint;
  executed: bigint;
}

export function planWake({ epochNs, executed }: Running, nowNs: bigint, stepRate: number) {
  const rate = BigInt(stepRate);
  const remaining = ((nowNs - epochNs) * rate) / SECOND - executed;
  const due = remaining > 0n ? remaining : 0n;
  const quota = Number(due > 3n ? 3n : due);
  const nextDeadlineNs = epochNs + ((executed + 1n) * SECOND + rate - 1n) / rate;
  return { due, quota, nextDeadlineNs } as const;
}

type Schedule =
  | { kind: "waiting" }
  | ({ kind: "running" } & Running)
  | ({ kind: "suspended"; since: bigint } & Running)
  | { kind: "stopped" };

export class RoomTicks {
  private schedule: Schedule = { kind: "waiting" };
  private pending = 0;
  private previousWake: bigint;
  private lag: bigint | "sustained" | undefined;
  private committed = 0;
  private overruns = 0;
  private errorMs = 0;
  private lastStepMs = 0;
  private elapsedNs = 0n;
  private peakDebt = 0n;
  reason: SettleReason | undefined;

  constructor(
    private readonly app: App,
    private readonly host: WorldHost,
    private readonly rate: number,
    private readonly now: () => bigint,
    private readonly check: () => SettleReason | undefined,
    private readonly signal: () => void,
  ) {
    this.previousWake = now();
  }

  start() {
    if (this.schedule.kind !== "waiting") return;
    this.schedule = { kind: "running", epochNs: this.now(), executed: 0n };
    this.phaseChanged();
  }

  readonly phaseChanged = () => {
    const current = this.schedule;
    if (current.kind === "running" && this.app.executionPhase !== "playing") {
      const since = this.now();
      this.elapsedNs = since - current.epochNs;
      this.schedule = { ...current, kind: "suspended", since };
      this.lag = undefined;
    } else if (current.kind === "suspended" && this.app.executionPhase === "playing") {
      this.schedule = {
        kind: "running",
        epochNs: current.epochNs + (this.now() - current.since),
        executed: current.executed,
      };
    }
    this.signal();
  };

  readonly finishMatch = () => {
    this.reason ??= "match_ended";
    this.signal();
  };

  stop() {
    if (this.schedule.kind === "running") this.elapsedNs = this.now() - this.schedule.epochNs;
    this.pending = 0;
    this.schedule = { kind: "stopped" };
  }

  get diagnostics() {
    const now = this.now();
    const schedule = this.schedule;
    const duration = schedule.kind === "running" ? now - schedule.epochNs : this.elapsedNs;
    return {
      stepRate: this.rate,
      committed: this.committed,
      debt: this.debt(now),
      peakDebt: this.peakDebt,
      deadlineErrorMs: this.errorMs,
      lastStepMs: this.lastStepMs,
      overruns: this.overruns,
      committedHz: duration > 0n ? (this.committed * 1e9) / Number(duration) : 0,
    };
  }

  debt(now: bigint) {
    return this.schedule.kind === "running" ? planWake(this.schedule, now, this.rate).due : 0n;
  }

  private observe(now: bigint, debt: bigint) {
    if (debt > this.peakDebt) this.peakDebt = debt;
    if (this.lag === "sustained") return;
    if (debt < 6n || this.schedule.kind !== "running") {
      this.lag = undefined;
      return;
    }
    // A blocked event loop can pass the threshold long before it gets a chance to sample.
    this.lag ??= planWake(
      { epochNs: this.schedule.epochNs, executed: this.schedule.executed + 5n },
      now,
      this.rate,
    ).nextDeadlineNs;
    if (now - this.lag >= SECOND) this.lag = "sustained";
  }

  get overloaded() {
    return this.lag === "sustained";
  }

  delay(now: bigint) {
    if (this.schedule.kind !== "running") return undefined;
    return planWake(this.schedule, now, this.rate).nextDeadlineNs - now;
  }

  wake(clock: ManualClock, now: bigint) {
    if (this.schedule.kind === "running") {
      const plan = planWake(this.schedule, now, this.rate);
      this.observe(now, plan.due);
      this.pending = plan.quota;
    }
    const elapsed = now - this.previousWake;
    this.previousWake = now;
    try {
      clock.advance(Number(elapsed) / 1e6);
    } finally {
      this.pending = 0;
    }
  }

  readonly stepper: Stepper = () => {
    const quota = this.pending;
    this.pending = 0;
    let steps = 0;
    while (steps < quota && this.schedule.kind === "running" && !this.reason) {
      if (steps > 0) {
        const reason = this.check();
        this.reason ??= reason;
        if (this.reason || this.schedule.kind !== "running") break;
      }
      const start = this.now();
      const deadline = planWake(this.schedule, start, this.rate).nextDeadlineNs;
      this.errorMs = Number(start - deadline) / 1e6;
      this.app.step();
      const end = this.now();
      this.schedule.executed++;
      this.committed++;
      this.lastStepMs = Number(end - start) / 1e6;
      if (this.lastStepMs > 1000 / this.rate) this.overruns++;
      steps++;
      this.observe(end, this.debt(end));
      this.host.commitStep();
    }
    return { steps, alpha: 0 };
  };
}
