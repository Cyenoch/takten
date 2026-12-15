export type Shape =
  | { kind: "circle"; radius: number }
  | { kind: "box"; halfWidth: number; halfHeight: number }
  | { kind: "capsule"; halfLength: number; radius: number }
  | { kind: "polygon"; points: number[] };

export interface Material {
  friction?: number;
  restitution?: number;
  density?: number;
  kinematic?: boolean;
  vx?: number;
  vy?: number;
}

export interface EngineOptions {
  gravity: number;
  sleep: boolean;
  maxEntities?: number;
}

/** One world. Pixels, y down, 32 per metre, 60 steps per second, 4 sub-steps. Ids count from 0. */
export interface Simulation {
  /** x, y, angle, vx, vy, angular velocity per body; `read` updates those that may have moved. */
  readonly poses: ArrayLike<number>;
  read(): void;
  addBox(x: number, y: number, halfWidth: number, halfHeight: number, material?: Material): number;
  removeBox(id: number): void;
  addBody(x: number, y: number, shape: Shape, material?: Material): number;
  addRevolute(a: number, b: number, x: number, y: number): void;
  setVelocity(body: number, vx: number, vy: number): void;
  step(): void;
  /** x0, y0, x1, y1 per ray; the fraction of each replaces its x0. */
  castRays(rays: Float32Array): void;
  snapshot(): Uint8Array;
  restore(snapshot: Uint8Array): void;
}

export type Engine = (options: EngineOptions) => Simulation;

export const UNITS_PER_METER = 32;
export const SUBSTEPS = 4;
export const STEP_RATE = 60;

export const FRICTION = 0.5;
