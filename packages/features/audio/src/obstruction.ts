import { detExp } from "@takten/math";
import { OPEN_LOWPASS } from "./acoustics";
import type { spatialAudio3D } from "./spatial3d";
import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import type { Physics2D } from "@takten/physics2d";
import type { Physics3D } from "@takten/physics3d";
import type { Obstruction } from "./components";
import type { Dimension, Location, Point } from "./spatial";

export interface ObstructionOptions {
  readonly planar?: typeof Physics2D;
  readonly spatial?: typeof Physics3D;
  readonly budget?: number;
  readonly maxAge?: number;
}

export interface Measurement {
  readonly status: "disabled" | "uncommitted" | "clear" | "blocked" | "deferred";
  readonly obstacle?: EntityId;
  readonly age?: number;
  readonly gain: number;
  readonly lowpassHz?: number;
}

export interface Probe {
  readonly dimension: Dimension;
  readonly at: Point;
  readonly location: Location;
  obstruction?: Obstruction;
  sample?: {
    key: string;
    frame: number;
    obstacle?: EntityId;
    provider: object;
    amount?: number;
    time: number;
  };
}

const disabled: Measurement = { status: "disabled", gain: 1 };
const uncommitted: Measurement = { status: "uncommitted", gain: 1 };

export class Obstructions {
  private frame = 0;
  private remaining = 0;
  private reserved = 0;
  private readonly budget: number;
  private readonly maxAge: number;
  private readonly rayDir = { x: 0, y: 0, z: 0 };
  private readonly rayHit;
  private readonly exclude: EntityId[] = [];
  private readonly filter: {
    layers: number | undefined;
    mask: number | undefined;
    sensors: false;
    exclude: EntityId[];
  } = { layers: undefined, mask: undefined, sensors: false, exclude: this.exclude };
  constructor(
    private readonly app: App,
    private readonly options: ObstructionOptions = {},
    private readonly spatialAudio?: typeof spatialAudio3D,
  ) {
    this.rayHit = spatialAudio?.createHitBuffer3D();
    this.budget = options.budget ?? 8;
    this.maxAge = options.maxAge ?? 4;
    if (
      !Number.isSafeInteger(this.budget) ||
      this.budget < 0 ||
      !Number.isSafeInteger(this.maxAge) ||
      this.maxAge < 0
    )
      throw new RangeError("[audio] obstruction budget and maxAge must be nonnegative integers");
    this.begin();
  }
  begin(reserved = 0) {
    this.reserved = reserved;
    this.frame++;
    this.remaining = this.budget;
  }

  releaseReservation() {
    this.reserved = 0;
  }

  available(dimension: Dimension) {
    return Boolean(dimension === "3d" ? this.options.spatial : this.options.planar);
  }

  measure(probe: Probe, now: number): Measurement {
    const {
      location: { listener, distance, gain },
      at,
      dimension,
      obstruction,
    } = probe;
    if (!obstruction || !listener || distance === 0 || gain === 0) {
      probe.sample = undefined;
      return disabled;
    }
    const {
      layers,
      mask,
      body,
      occludedGain,
      occludedLowpassHz = 0,
      occlusionSmooth = 0,
    } = obstruction;
    if (!(
      occlusionSmooth >= 0 &&
      Number.isFinite(occlusionSmooth) &&
      occludedLowpassHz >= 0 &&
      occludedLowpassHz <= 24000
    ))
      throw new RangeError("[audio] invalid occlusionSmooth or occludedLowpassHz");
    if (!(occludedGain >= 0 && occludedGain <= 1))
      throw new RangeError("[audio] occludedGain must be between 0 and 1");
    const planar =
      dimension === "2d" && this.options.planar ? this.app.get(this.options.planar) : undefined;
    const spatial =
      dimension === "3d" && this.options.spatial ? this.app.get(this.options.spatial) : undefined;
    const provider = planar ?? spatial;
    if (!provider) throw new Error(`[audio] configure ${dimension} physics for obstruction`);
    if (spatial ? spatial.stepIndex === undefined : this.app.stepIndex === 0) {
      probe.sample = undefined;
      return uncommitted;
    }
    const key = [
      this.app.timelineEpoch,
      this.app.world.restoreCount,
      this.app.hasPresentation ? this.app.presentation.restoreCount : 0,
      listener.world,
      listener.entity,
      listener.seat,
      listener.destination,
      listener.body,
      body,
      layers,
      mask,
    ].join("/");
    if (probe.sample?.key !== key || probe.sample.provider !== provider) probe.sample = undefined;
    if (this.remaining > this.reserved) {
      this.remaining--;
      this.exclude.length = 0;
      if (listener.body) this.exclude.push(listener.body);
      if (body) this.exclude.push(body);
      this.filter.layers = layers;
      this.filter.mask = mask;
      let obstacle: EntityId | undefined;
      if (spatial && "z" in listener) {
        this.rayDir.x = (at.x - listener.x) / distance;
        this.rayDir.y = (at.y - listener.y) / distance;
        this.rayDir.z = (at.z! - listener.z) / distance;
        const hit = this.rayHit!;
        obstacle = spatial.rayFirst(listener, this.rayDir, distance, hit, this.filter)
          ? hit.collider
          : undefined;
      } else if (planar) {
        obstacle = planar.raycast(listener.x, listener.y, at.x, at.y, this.filter)?.entity;
      }
      probe.sample = {
        key,
        provider,
        frame: this.frame,
        obstacle,
        amount: probe.sample?.amount,
        time: probe.sample?.time ?? now,
      };
    }
    const age = probe.sample ? this.frame - probe.sample.frame : undefined;
    const obstacle = age !== undefined && age <= this.maxAge ? probe.sample?.obstacle : undefined;
    const transmission =
      obstacle && spatial ? this.spatialAudio!.transmission(this.app.world, obstacle) : 0;
    const target = obstacle === undefined ? 0 : 1 - transmission;
    const sample = probe.sample;
    let amount = target;
    if (sample) {
      if (occlusionSmooth && sample.amount !== undefined && age! <= this.maxAge) {
        const decay = detExp(-Math.min(708, (now - sample.time) / occlusionSmooth));
        amount += (sample.amount - target) * decay;
        if (Math.abs(amount - target) < 1e-6) amount = target;
      }
      sample.amount = amount;
      sample.time = now;
    }
    return {
      status: age !== 0 ? "deferred" : obstacle === undefined ? "clear" : "blocked",
      age,
      obstacle,
      gain: occludedGain * amount + (1 - amount),
      ...(occludedLowpassHz &&
        amount && { lowpassHz: OPEN_LOWPASS + (occludedLowpassHz - OPEN_LOWPASS) * amount }),
    };
  }
}
