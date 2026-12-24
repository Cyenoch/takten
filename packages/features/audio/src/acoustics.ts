import type { Vec3 } from "@takten/math";
import type { VoiceParams } from "./device";
import type { Measurement } from "./obstruction";
import type { Location, Point } from "./spatial";

export interface ElevationCue {
  readonly gain?: number;
  readonly pitch?: number;
  readonly lowpassHz?: number;
  readonly highpassHz?: number;
}

export interface AcousticProfile {
  /** Positive distances above and below the listener in metres. Defaults to one metre. */
  readonly aboveThreshold?: number;
  readonly belowThreshold?: number;
  readonly above?: ElevationCue;
  readonly below?: ElevationCue;
  /** Low-pass cutoff at the end of the attenuation range. */
  readonly airAbsorptionHz?: number;
  readonly hrtf?: boolean;
}

export interface Zone extends Vec3 {
  readonly entity: number;
  readonly priority: number;
  readonly radius: number;
  readonly blend: number;
  readonly reverbSend: number;
  readonly lowpassHz: number;
}

export const OPEN_LOWPASS = 22050;

export function checkProfile(path: string, profile: AcousticProfile) {
  const frequency = (value?: number) => value === undefined || (value >= 10 && value <= 24000);
  const { aboveThreshold = 1, belowThreshold = 1, airAbsorptionHz } = profile;
  if (!(
    aboveThreshold >= 0 &&
    belowThreshold >= 0 &&
    Number.isFinite(aboveThreshold + belowThreshold) &&
    frequency(airAbsorptionHz)
  ))
    throw new RangeError("[audio] " + path + ": invalid elevation thresholds or airAbsorptionHz");
  for (const cue of [profile.above, profile.below]) {
    if (!cue) continue;
    const { gain = 1, pitch = 1, lowpassHz, highpassHz } = cue;
    if (!(
      gain >= 0 &&
      pitch > 0 &&
      Number.isFinite(gain + pitch) &&
      frequency(lowpassHz) &&
      frequency(highpassHz)
    ))
      throw new RangeError(
        "[audio] " + path + ": invalid elevation gain, pitch or filter frequency",
      );
  }
}

function weight(zone: Zone, point: Point) {
  const dx = point.x - zone.x,
    dy = point.y - zone.y,
    dz = point.z! - zone.z;
  const depth = zone.radius - Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (depth <= 0) return 0;
  return zone.blend ? Math.min(1, depth / Math.min(zone.radius, zone.blend)) : 1;
}

/** One sample per logical cue, before choosing its layers. */
export function response(
  location: Location,
  at: Point,
  measurement: Measurement,
  volume: number,
  pitch: number,
  profile: AcousticProfile | undefined,
  zones: readonly Zone[],
): VoiceParams {
  const { listener, elevation, relative, gain, pan } = location;
  const cue = elevation === "level" ? undefined : profile?.[elevation];
  let send = 0;
  let tint = OPEN_LOWPASS;
  if (relative && listener && "z" in listener) {
    for (const zone of zones) {
      const amount = Math.max(weight(zone, at), weight(zone, listener));
      send += (zone.reverbSend - send) * amount;
      tint += ((zone.lowpassHz || OPEN_LOWPASS) - tint) * amount;
    }
  }
  const air = profile?.airAbsorptionHz;
  const cutoff = Math.min(
    tint,
    cue?.lowpassHz ?? Infinity,
    measurement.lowpassHz ?? Infinity,
    air && relative ? air + (OPEN_LOWPASS - air) * gain : Infinity,
  );
  return {
    volume: volume * gain * measurement.gain * (cue?.gain ?? 1),
    pitch: pitch * (cue?.pitch ?? 1),
    pan,
    ...(cutoff < OPEN_LOWPASS && { lowpassHz: cutoff }),
    ...(cue?.highpassHz && { highpassHz: cue.highpassHz }),
    ...(send && { reverbSend: send }),
    ...(profile?.hrtf && relative && { relative }),
  };
}
