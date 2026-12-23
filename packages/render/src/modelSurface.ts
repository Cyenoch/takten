import type { Vec3 } from "@takten/math";

export interface ModelSurfaceOptions {
  /** Display interpolation in [0, 1], shared with the model and its socket hierarchy. */
  readonly alpha: number;
  /** Original material slot. Omit to sample the entire scene. */
  readonly slot?: string;
  /** One non-negative multiplier per selected triangle, in primitive, instance, triangle order. */
  readonly weights?: ArrayLike<number>;
  /** Defaults to world space. Use local for an emitter that supplies its own actor transform. */
  readonly space?: "world" | "local";
}

export interface ModelSurfaceLocation {
  /** Scoped to this actor, model generation and timeline. */
  readonly generation: symbol;
  readonly primitive: number;
  readonly instance: number;
  readonly triangle: number;
  /** Weights on the first two corners. The third receives 1 - u - v. */
  readonly u: number;
  readonly v: number;
}

export interface ModelSurfacePoint {
  readonly position: Readonly<Vec3>;
  readonly normal: Readonly<Vec3>;
}

/** One frozen pose for all births and views. Supply three independent samples in [0, 1). */
export interface ModelSurface {
  /** Pair with authored triangle coordinates once when binding them to this actor. */
  readonly generation: symbol;
  /** Launch freely from this pose. */
  detach(face: number, u: number, v: number): ModelSurfacePoint;
  /** Keep this location and pass it to at() on each subsequent pose. */
  attach(face: number, u: number, v: number): ModelSurfaceLocation;
  at(location: ModelSurfaceLocation): ModelSurfacePoint;
}
