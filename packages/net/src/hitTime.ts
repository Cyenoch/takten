import { v2 } from "@takten/math";

export interface ViewTime {
  readonly tick: number;
  readonly fraction: number;
}

export interface HitDecision extends ViewTime {
  readonly reason: "requested" | "clipped" | "estimated" | "latest" | "server";
}

export type ViewEvidence =
  | { readonly kind: "server" | "unavailable" }
  | {
      readonly kind: "measured";
      readonly requested: ViewTime | undefined;
      readonly rttMs: number;
      readonly bufferMs: number;
      readonly waitMs: number;
      readonly jitterP95Ms: number;
    };

function validView({ tick, fraction }: ViewTime) {
  return (
    Number.isSafeInteger(tick) &&
    tick >= 0 &&
    Number.isInteger(fraction) &&
    fraction >= 0 &&
    fraction < 256
  );
}

/** Approve one view for the whole action, relative to the last completed step. */
export function selectHitTime(
  latestTick: number,
  earliestTick: number,
  stepRate: number,
  evidence: ViewEvidence,
): HitDecision {
  if (
    !Number.isSafeInteger(earliestTick) ||
    earliestTick < 0 ||
    !Number.isSafeInteger(latestTick) ||
    latestTick < earliestTick
  ) {
    throw new RangeError(`[net] invalid committed interval ${earliestTick}..${latestTick}`);
  }
  if (!Number.isSafeInteger(stepRate) || stepRate <= 0) {
    throw new RangeError(`[net] invalid step rate ${stepRate}`);
  }
  const latest = { tick: latestTick, fraction: 0, reason: "latest" } as const;
  if (evidence.kind !== "measured") {
    return evidence.kind === "server" ? { ...latest, reason: "server" } : latest;
  }
  const { requested, rttMs, bufferMs, waitMs, jitterP95Ms } = evidence;
  if (
    !Number.isFinite(rttMs) ||
    !Number.isFinite(bufferMs) ||
    !Number.isFinite(waitMs) ||
    !Number.isFinite(jitterP95Ms)
  )
    return latest;

  const stepMs = 1000 / stepRate;
  const expected = v2.clamp(rttMs + bufferMs + v2.clamp(waitMs, 0, 3 * stepMs), 0, 200);
  const delta = v2.clamp(stepMs + jitterP95Ms, 17, 40);
  // Work in age units, so earlier ties round up. Never scale an absolute tick.
  const units = (ms: number) => (ms * stepRate * 256) / 1000;
  const youngest = Math.ceil(units(Math.max(0, expected - delta)));
  const oldest = Math.min(
    12 * 256,
    (latestTick - earliestTick) * 256,
    Math.floor(units(Math.min(200, expected + delta))),
  );
  if (youngest > oldest) return latest;

  const age =
    requested && validView(requested)
      ? (latestTick - requested.tick) * 256 - requested.fraction
      : -1;
  const selected = v2.clamp(age < 0 ? Math.round(units(expected)) : age, youngest, oldest);
  const steps = Math.ceil(selected / 256);
  return {
    tick: latestTick - steps,
    fraction: steps * 256 - selected,
    reason: age < 0 ? "estimated" : selected === age ? "requested" : "clipped",
  };
}
