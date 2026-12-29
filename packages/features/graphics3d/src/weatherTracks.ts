import type { Pose3D, Vec3 } from "@takten/math";
import { smoothstep } from "@takten/tween";
import { decalPose3D } from "./decalPose";
import { supportAt3D, type Support3D, type SupportHit3D } from "./support";
import type { SurfaceWeather3D } from "./weather";
import type { PrecipitationGround3D } from "./precipitation";

export type WeatherTrack3D =
  | {
      readonly kind: "print";
      readonly pose: Pose3D;
      readonly depth: number;
      readonly strength: number;
    }
  | {
      readonly kind: "splash";
      readonly point: Readonly<Vec3>;
      readonly age: number;
      readonly strength: number;
      readonly water: boolean;
    };

interface Step {
  readonly time: number;
  readonly id: string;
  readonly point: Readonly<Vec3>;
  readonly track: WeatherTrack3D;
}

const depth = 0.12;

/** Presentation history for the last eight contacts. Clear when switching scene or timeline. */
export class WeatherTracks3D {
  private readonly steps: Step[] = [];
  private supports?: readonly Support3D[];
  private spaces?: PrecipitationGround3D["spaces"];

  clear() {
    this.steps.length = 0;
    this.supports = undefined;
    this.spaces = undefined;
  }

  step(time: number, hit: SupportHit3D, surface: SurfaceWeather3D, facing: number) {
    const water = hit.kind === "water";
    if (!water && !surface.snow && !surface.puddle) return;
    const point = { ...hit.point };
    const track: WeatherTrack3D =
      !water && surface.snow > surface.puddle
        ? { kind: "print", pose: decalPose3D(hit, depth, facing), depth, strength: surface.snow }
        : { kind: "splash", point, water, age: 0, strength: water ? 1 : surface.puddle };
    if (this.steps.length === 8) this.steps.shift();
    this.steps.push({ time, id: hit.id, point, track });
  }

  sample(
    time: number,
    snowCover: number,
    { supports, spaces }: Pick<PrecipitationGround3D, "supports" | "spaces">,
  ): readonly WeatherTrack3D[] {
    const tracks: WeatherTrack3D[] = [];
    let count = 0;
    for (const step of this.steps) {
      const { track } = step;
      const age = time - step.time;
      if (age < 0 || (track.kind === "print" ? age >= 14 || !snowCover : age >= 0.36)) continue;
      if (this.supports !== supports || this.spaces !== spaces) {
        const { x, y, z } = step.point;
        if (track.kind === "print" && spaces?.cover(x, y + 0.001, z)) continue;
        const support = supportAt3D(supports, x, z, { water: true, maxY: y + 0.01 });
        if (support?.id !== step.id || Math.abs(support.point.y - y) > 0.01) continue;
      }
      this.steps[count++] = step;
      if (track.kind === "splash") {
        tracks.push({ ...track, age });
      } else {
        const strength = Math.min(snowCover, track.strength) * (1 - smoothstep(5, 14, age));
        tracks.push({ ...track, strength });
      }
    }
    this.supports = supports;
    this.spaces = spaces;
    this.steps.length = count;
    return tracks;
  }
}
