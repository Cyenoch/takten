import { Matrix4, Vector3 } from "three";
import type { ModelFrame, Vector } from "./index";

export interface PlantObservation {
  sample: number;
  time: number;
  phase: number;
  point: Vector;
  /** Applied world matrices, column-major. Omitting actor requests a trial translation. */
  actor?: readonly number[];
  supportMatrix?: readonly number[];
  occluded?: boolean;
}
export interface SpritePlant {
  socket: string;
  support: string;
  normal: Vector;
  axis?: Vector;
  trialTravel?: number;
  tolerance: number;
  condition: "straight" | "turn" | "collision" | "interrupted" | "uncertain" | "unknown";
  observations: readonly PlantObservation[];
}
type Camera = Pick<ModelFrame, "right" | "up" | "pixelsPerMeter">;
const vector = (v: Vector) => new Vector3(...v);
function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}
function measure(plant: SpritePlant, camera: Camera) {
  const { socket, support, observations, trialTravel, condition, tolerance } = plant;
  const normal = vector(plant.normal).normalize();
  if (!normal.lengthSq()) throw new Error(socket + ": zero support normal");
  const axis = plant.axis && vector(plant.axis).projectOnPlane(normal).normalize();
  if (axis && !axis.lengthSq()) throw new Error(socket + ": travel axis must be tangential");
  if (!observations.length) throw new Error(socket + ": no contact observations");
  const right = vector(camera.right),
    up = vector(camera.up);
  let origin: Vector3 | undefined;
  let baseline: { transform: Matrix4; phase: number } | undefined;
  let steady = true;
  const samples = observations.map(
    ({ sample, phase, time, point, actor, supportMatrix, occluded }) => {
      const frame = new Matrix4();
      if (supportMatrix) frame.fromArray(supportMatrix);
      if (!frame.determinant())
        throw new Error(socket + " sample " + sample + ": singular support");
      const p = vector(point);
      const relative = frame.clone().invert();
      if (actor) {
        relative.multiply(new Matrix4().fromArray(actor));
        baseline ??= { transform: relative.clone(), phase };
        if (axis && trialTravel !== undefined) {
          const expected = new Vector3()
            .setFromMatrixPosition(baseline.transform)
            .addScaledVector(axis, trialTravel * (phase - baseline.phase));
          const actual = new Vector3().setFromMatrixPosition(relative);
          if (
            actual.distanceTo(expected) > tolerance ||
            relative.elements
              .slice(0, 12)
              .some((value, i) => Math.abs(value - baseline!.transform.elements[i]!) > 1e-6)
          )
            steady = false;
        }
      }
      p.applyMatrix4(relative);
      if (!actor && axis && trialTravel !== undefined) p.addScaledVector(axis, trialTravel * phase);
      origin ??= p.clone();
      const delta = p.sub(origin);
      const height = delta.dot(normal);
      const tangent = delta.clone().projectOnPlane(normal);
      const world = delta.applyMatrix4(frame.setPosition(0, 0, 0));
      const dx = world.dot(right) * camera.pixelsPerMeter,
        dy = -world.dot(up) * camera.pixelsPerMeter;
      return {
        sample,
        time,
        phase,
        height,
        tangential: tangent.length(),
        along: axis ? tangent.dot(axis) : 0,
        projected: Math.sqrt(dx * dx + dy * dy),
        dx,
        dy,
        visible: !occluded,
      };
    },
  );
  type Sample = (typeof samples)[number];
  function peakOf(measure: (s: Sample) => number) {
    let peak = { value: 0, sample: samples[0]!.sample, time: samples[0]!.time };
    for (const s of samples) {
      const value = measure(s);
      if (Math.abs(value) > Math.abs(peak.value)) peak = { value, sample: s.sample, time: s.time };
    }
    return peak;
  }
  const peak = {
    tangential: peakOf((s) => s.tangential),
    height: peakOf((s) => s.height),
    projected: peakOf((s) => s.projected),
    residual: undefined as ReturnType<typeof peakOf> | undefined,
  };
  const first = samples[0]!,
    last = samples.at(-1)!;
  const coverage = {
    from: first.time,
    to: last.time,
    count: samples.length,
    visible: samples.filter((s) => s.visible).length,
  };
  const result = {
    socket,
    support,
    coverage,
    samples,
    peak,
    reason: undefined as string | undefined,
    suggestion: undefined as
      { travel: number; drift: number; agreeing: number; slopes: number } | undefined,
  };
  if (condition !== "straight") result.reason = condition;
  else if (!axis || trialTravel === undefined || !support)
    result.reason = "unknown travel or support";
  else if (!steady) result.reason = "applied movement differs from the straight trial";
  else if (new Set(samples.map((s) => s.time)).size < 4)
    result.reason = "fewer than four distinct times";
  else if (samples.length > 128) result.reason = "pairwise slope budget exceeded";
  else {
    const slopes = [];
    for (const [i, a] of samples.entries())
      for (const b of samples.slice(i + 1)) {
        if (b.phase <= a.phase || b.time <= a.time)
          throw new Error(socket + ": expected increasing unwrapped phase and time");
        slopes.push((b.along - a.along) / (b.phase - a.phase));
      }
    const drift = median(slopes);
    const agreeing = slopes.filter((s) => Math.abs(s - drift) <= tolerance).length;
    const offset = median(samples.map((s) => s.along - drift * s.phase));
    peak.residual = peakOf((s) =>
      Math.sqrt(
        Math.max(0, s.tangential ** 2 - s.along ** 2) + (s.along - offset - drift * s.phase) ** 2,
      ),
    );
    if (agreeing * 2 <= slopes.length) result.reason = "no strict majority of slopes";
    else
      result.suggestion = { travel: trialTravel - drift, drift, agreeing, slopes: slopes.length };
  }
  return result;
}

/** Compare only simultaneous contacts. Times and phases are unwrapped across the loop seam. */
export function measureSpriteContacts(plants: readonly SpritePlant[], camera: Camera) {
  const results = plants.map((p) => measure(p, camera));
  const conflicts = new Set<number>();
  const indices = results.map((row) => new Set(row.samples.map((s) => s.sample)));
  for (const [i, a] of results.entries())
    for (let j = 0; j < i; j++) {
      const b = results[j]!;
      if (!a.samples.some((s) => indices[j]!.has(s.sample))) continue;
      if (
        !a.suggestion ||
        !b.suggestion ||
        Math.abs(a.suggestion.travel - b.suggestion.travel) >
          Math.min(plants[i]!.tolerance, plants[j]!.tolerance)
      ) {
        conflicts.add(i);
        conflicts.add(j);
      }
    }
  for (const index of conflicts) {
    const row = results[index]!;
    row.suggestion = undefined;
    row.reason ??= "conflicting simultaneous contacts";
  }
  return results;
}
