import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import type { Vec2, Vec3 } from "@takten/math";
import type { DisplayClass, PlatformApi } from "@takten/platform";
import type { SpatialRange, View2D, View3D, ViewRef } from "@takten/render";

import { SpatialCameras } from "./components";
import { LocalCamera } from "./layer";
import type { PendingOrbit, PendingShake3D } from "./rig3d";
import { NO_INSETS, type Insets, type Pose } from "./view";

export { LocalCamera };

/** A change of the shown camera that moves the picture over instead of cutting. */
export interface Blend {
  readonly seconds: number;
  /** Defaults to real time in 2D and the destination rig clock in 3D. */
  readonly clock?: "scaled" | "real";
  /** From 0 to 1 over the blend. Default: smoothstep. */
  readonly ease?: (t: number) => number;
}

export interface OrbitInput {
  /** Radians and world units, added on the next successful draw. */
  readonly yaw?: number;
  readonly pitch?: number;
  readonly distance?: number;
  readonly seat?: number;
  readonly destination?: number | "canvas";
}

export interface Subject3D {
  readonly world: World;
  readonly entity: EntityId;
  /** Complete physics body or collider IDs in the simulation World. */
  readonly exclude?: readonly EntityId[];
}

/** Targeted local impulse for a published spatial camera view. */
export interface CameraImpulse3D {
  readonly target: ViewRef;
  readonly trauma: number;
  readonly kick: Readonly<Vec3>;
  /** Local roll impulse in radians. */
  readonly roll: number;
  readonly clock: "real" | "scaled";
}

/** How hard something hits the view: trauma for `shake`, world units for `kick`. */
export interface ShakePreset {
  readonly trauma: number;
  readonly kick: number;
}

export interface VisualShake {
  /** Maximum translational displacement, in degrees of visual angle. */
  readonly offsetDegrees: number;
  /** Maximum displacement from roll at a viewport corner, in degrees of visual angle. */
  readonly rollDegrees: number;
  readonly deviceClass?: DisplayClass;
  readonly viewingDistanceCm?: number;
  readonly physicalDpi?: number;
}

export interface CameraMotionOptions {
  /** Clock for local follow, framing and shake. Default: scaled game time. */
  readonly clock?: "scaled" | "real";
  /** Maximum trauma for this camera, from 0 to 1. Default: 1. */
  readonly maxTrauma?: number;
}

/**
 * Starting points for a top-down arena whose view is about 360 units high. Ordinary hits do not shake: frequent shaking
 * tires and hides the warnings of attacks; they have hit-stop and flashes.
 */
export const SHAKES = {
  /** A heavy hit lands; kick away from the one who hit. */
  heavyHit: { trauma: 0.25, kick: 6 },
  /** Scale it by the distance, e.g. `1 - distance / radius`. */
  explosion: { trauma: 0.5, kick: 0 },
  /** The player is hurt; kick away from the hit. */
  hurt: { trauma: 0.35, kick: 6 },
  /** A boss falls, the last enemy of a wave. */
  finisher: { trauma: 0.7, kick: 10 },
} as const satisfies Record<string, ShakePreset>;

/**
 * What this device shows. In a network game every player sees their own part of one World: the choice, the following
 * and the shaking happen in presentation, like `AudioMixer.listenTo`, so the World and its hash stay the same everywhere.
 *
 * Call `shake`, `kick` and `impact` from `app.onceEvent`, which shows an event once even when a rollback runs its step
 * again. They must not be called from systems, which run again after a rollback.
 */
export interface LocalCameraApi {
  /**
   * The camera(s) drawn on this device's canvas; null draws every active one. Cameras into a `RenderTarget2D` still
   * draw. With `blend` on a single camera, the picture moves from what it showed to the new camera; a blend that is
   * going on is picked up where it is.
   */
  show(camera: EntityId | readonly EntityId[] | null, blend?: Blend): void;
  /** Override an authored subject, e.g. bind a presentation camera to a simulation body. */
  bind3D(camera: EntityId, subject: Subject3D | null): void;
  orbit(camera: EntityId, input: OrbitInput): void;
  /** Select a presentation range for this seat and output. Null restores the authored lens. */
  setRange3D(
    camera: EntityId,
    range: SpatialRange | null,
    address?: Pick<OrbitInput, "seat" | "destination">,
  ): void;
  /** Route pointer input to a single zero-based local player, or null for every player. */
  setSeat(camera: EntityId, seat: number | null): void;
  /** The sole camera selected with `show()`, or null when showing all or multiple cameras. */
  readonly camera: EntityId | null;
  /** The cameras selected with `show()`, or null when drawing every active camera. */
  readonly cameras: readonly EntityId[] | null;
  /**
   * Makes the chosen camera (or the sole shown camera when `camera` is omitted) follow `target` locally using its
   * `smoothing`, dead zone, look-ahead and bounds, without mutating `Camera2D.follow` or `Transform2D`. Pass null to
   * return to the camera's own transform.
   */
  follow(target: EntityId | null, camera?: EntityId): void;
  /**
   * What covers the edges of the canvas: the platform's `safeArea`, plus a HUD that is always there. Cameras show the
   * point they look at in the middle of the rest. Bounds go first: at the edge of the map it can still be covered.
   */
  insets: Insets;
  /**
   * Lets the insets cover what is outside the bounds instead of the edge of the map: the bounds keep only the part of
   * the view the insets leave free, so at the edge of the map the target comes out from under a HUD. Off by default.
   */
  insetsCoverOutside: boolean;
  /** Sets viewport-local insets for `camera` (or canvas-wide `insets` when `camera` is omitted); null clears them. */
  setInsets(insets: Insets | null, camera?: EntityId): void;
  /** Returns the viewport-local insets for `camera`, or canvas-wide `insets` when `camera` is omitted. */
  getInsets(camera?: EntityId): Insets;
  /** The player's setting for shake and kick, 0 to 1. */
  strength: number;
  /** Opts canvas cameras into visual-angle shake. Undefined uses CameraShake's world-unit limits. */
  visualShake: VisualShake | undefined;
  /** Sets a camera's local motion options. Pass null to restore the defaults. */
  setMotion(camera: EntityId, options: CameraMotionOptions | null): void;
  /**
   * Adds trauma, up to 1, to every camera with `CameraShake` that this device draws, or only to `camera`: in split
   * screen, the half of the player who was hit.
   */
  shake(trauma: number, camera?: EntityId): void;
  /** Raises trauma to at least this level without stacking successive requests. */
  raiseShake(trauma: number, camera?: EntityId): void;
  /** Pushes the pictures by this many world units; a spring brings them back in about 150 ms. */
  kick(dx: number, dy: number, camera?: EntityId): void;
  /** Pushes in world-axis directions by visual degrees on cameras with visualShake enabled. */
  kickDegrees(dx: number, dy: number, camera?: EntityId): void;
  /** `shake` and `kick` of a preset, scaled by `scale`. The kick goes along `direction`, which need not be normalized. */
  impact(preset: ShakePreset, options?: ImpactOptions): void;
  /** Applies a targeted local impulse to a specific spatial view (World, entity, seat, optional texture destination). */
  impulse3D(input: CameraImpulse3D): void;
  /**
   * The same for cameras that are entities of `app.presentation`. An entity id says nothing outside of its World, so
   * what is chosen here is looked up among the cameras of the game, and what is chosen there among the visuals.
   */
  readonly presentation: LocalCameraApi;
}

export interface ImpactOptions {
  readonly direction?: Vec2;
  /** E.g. `1 - distance / radius` for an explosion. Default 1. */
  readonly scale?: number;
  readonly camera?: EntityId;
}

/** Trauma and kick impulse not given to the cameras yet. */
export interface Pending {
  trauma: number;
  floor: number;
  x: number;
  y: number;
  angleX: number;
  angleY: number;
}

export const smoothstep = (t: number): number => t * t * (3 - 2 * t);

/** Peak of an impulse on a critically damped spring of this stiffness: 1/ω after the kick, e⁻¹ v/ω high. */
export const KICK_STIFFNESS = 40;

/** Per-camera presentation state maintained outside the simulation World. */
export interface CameraLocalState {
  seat?: number;
  subject?: Subject3D;
  orbit?: PendingOrbit;
  shakeRevision: number;
  queued?: PendingShake3D;
  staged?: PendingShake3D;
  range?: { destination: number | "canvas"; value: SpatialRange };
  target: EntityId | null;
  motion: CameraMotionOptions | undefined;
  insets: Insets | undefined;
  /** Where the followed view is, once it has started. */
  centre: Vec2 | undefined;
  /** Where the target was in the last frame. */
  last: Vec2 | undefined;
  /** What this camera showed last frame, before shaking. */
  shown?: { pose: Pose; view: View2D };
  blend?: Blend & { from?: CameraLocalState["shown"]; from3D?: View3D; t: number };
}

export class LocalChoice implements LocalCameraApi {
  insets: Insets = NO_INSETS;
  insetsCoverOutside = false;
  strength = 1;
  private visual: VisualShake | undefined;
  private shownCameras: readonly EntityId[] | null = null;
  private readonly perCamera = new Map<EntityId, CameraLocalState>();
  /** For every camera under null, for one under its entity. */
  readonly pending = new Map<EntityId | null, Pending>();
  private visuals: LocalChoice | undefined;
  private readonly root: LocalChoice;

  constructor(
    private readonly app: App,
    readonly platform?: PlatformApi,
    private readonly world = app.world,
    root?: LocalChoice,
  ) {
    this.root = root ?? this;
  }

  get presentation(): LocalChoice {
    return (this.visuals ??= new LocalChoice(
      this.app,
      this.platform,
      this.app.presentation,
      this.root,
    ));
  }

  get visualShake(): VisualShake | undefined {
    return this.visual;
  }

  set visualShake(value: VisualShake | undefined) {
    if (value) {
      for (const key of ["offsetDegrees", "rollDegrees"] as const) {
        if (!(value[key] >= 0 && value[key] < 90)) {
          throw new Error(`[camera] visualShake.${key} must be in [0, 90)`);
        }
      }
      for (const key of ["viewingDistanceCm", "physicalDpi"] as const) {
        const n = value[key];
        if (n !== undefined && !(Number.isFinite(n) && n > 0)) {
          throw new Error(`[camera] visualShake.${key} must be finite and positive`);
        }
      }
    }
    this.visual = value && { ...value };
  }

  get camera(): EntityId | null {
    return this.shownCameras?.length === 1 ? (this.shownCameras[0] ?? null) : null;
  }

  get cameras(): readonly EntityId[] | null {
    return this.shownCameras;
  }

  stateOf(camera: EntityId): CameraLocalState | undefined {
    return this.perCamera.get(camera);
  }

  stateFor(camera: EntityId): CameraLocalState {
    let state = this.perCamera.get(camera);
    if (!state) {
      state = {
        shakeRevision: 0,
        target: null,
        motion: undefined,
        insets: undefined,
        centre: undefined,
        last: undefined,
        shown: undefined,
        blend: undefined,
      };
      this.perCamera.set(camera, state);
    }
    return state;
  }

  forget(camera: EntityId): void {
    this.perCamera.delete(camera);
    this.pending.delete(camera);
  }

  clearMotion(): void {
    this.pending.clear();
    for (const state of this.perCamera.values()) resetShake(state);
  }

  clearShown(): void {
    for (const state of this.perCamera.values()) state.shown = undefined;
  }

  resetTransient(): void {
    for (const state of this.perCamera.values()) {
      state.blend = undefined;
      state.orbit = undefined;
      state.shown = undefined;
      state.centre = undefined;
      state.last = undefined;
    }
    this.clearMotion();
  }

  bind3D(camera: EntityId, subject: Subject3D | null): void {
    const state = this.stateFor(camera);
    if (state.subject?.world !== subject?.world || state.subject?.entity !== subject?.entity) {
      state.orbit = undefined;
      resetShake(state);
    }
    state.subject = subject ?? undefined;
  }

  orbit(camera: EntityId, input: OrbitInput): void {
    const state = this.stateFor(camera);
    if (input.seat !== undefined && state.seat !== undefined && input.seat !== state.seat) return;
    if (this.world.hasResource(SpatialCameras))
      this.world.getResource(SpatialCameras).orbit(this.app, camera, state, input);
  }

  setRange3D(
    camera: EntityId,
    range: SpatialRange | null,
    address: Pick<OrbitInput, "seat" | "destination"> = {},
  ): void {
    const state = this.stateFor(camera);
    if (address.seat !== undefined && state.seat !== undefined && address.seat !== state.seat)
      return;
    if (this.world.hasResource(SpatialCameras))
      this.world
        .getResource(SpatialCameras)
        .setRange(camera, state, range, address.destination ?? "canvas");
  }

  setSeat(camera: EntityId, seat: number | null): void {
    if (seat !== null && (!Number.isInteger(seat) || seat < 0)) {
      throw new Error(`[camera] entity ${camera}: seat must be a nonnegative integer or null`);
    }
    const state = this.stateFor(camera);
    if (state.seat !== (seat ?? undefined)) {
      state.orbit = undefined;
      resetShake(state);
      state.range = undefined;
    }
    state.seat = seat ?? undefined;
  }

  show(camera: EntityId | readonly EntityId[] | null, blend?: Blend): void {
    if (blend && !(blend.seconds > 0 && Number.isFinite(blend.seconds))) {
      throw new Error(`[camera] a blend needs seconds > 0, got ${blend.seconds}`);
    }
    let next: readonly EntityId[] | null;
    if (camera === null) {
      next = null;
    } else if (Array.isArray(camera)) {
      if (camera.length === 0) {
        throw new Error(
          "[camera] show([]) needs at least one camera; pass null to show all active cameras",
        );
      }
      next = [...new Set(camera)];
    } else {
      next = [camera as EntityId];
    }
    const prevSingle = this.camera;
    const prevShown = prevSingle !== null ? this.perCamera.get(prevSingle)?.shown : undefined;
    const keep = next === null ? null : new Set(next);
    for (const [id, state] of this.perCamera) {
      state.blend = undefined;
      if (keep === null || !keep.has(id)) {
        state.centre = undefined;
        state.last = undefined;
      }
    }
    this.shownCameras = next;
    if (next?.length === 1 && blend)
      this.stateFor(next[0]!).blend = { ...blend, from: prevShown, t: 0 };
  }

  follow(target: EntityId | null, camera?: EntityId): void {
    const targetCamera = camera ?? this.camera;
    if (targetCamera === null) {
      if (target !== null) {
        throw new Error(
          "[camera] follow() moves the camera chosen with show(); choose one first or pass a camera",
        );
      }
      for (const state of this.perCamera.values()) {
        state.target = null;
        state.centre = undefined;
        state.last = undefined;
      }
      return;
    }
    const state = this.stateFor(targetCamera);
    state.target = target;
    state.last = undefined;
    if (target === null) state.centre = undefined;
  }

  setInsets(insets: Insets | null, camera?: EntityId): void {
    if (camera === undefined) {
      this.insets = insets ?? NO_INSETS;
      return;
    }
    if (insets === null) {
      const state = this.perCamera.get(camera);
      if (state) state.insets = undefined;
      return;
    }
    this.stateFor(camera).insets = insets;
  }

  getInsets(camera?: EntityId): Insets {
    if (camera === undefined) return this.insets;
    return this.perCamera.get(camera)?.insets ?? NO_INSETS;
  }

  setMotion(camera: EntityId, options: CameraMotionOptions | null): void {
    const cap = options?.maxTrauma;
    if (cap !== undefined && !(cap >= 0 && cap <= 1)) {
      throw new Error(`[camera] maxTrauma must be in [0, 1], got ${cap}`);
    }
    if (options) this.stateFor(camera).motion = { ...options };
    else {
      const state = this.stateOf(camera);
      if (state) state.motion = undefined;
    }
  }

  private pendingFor(camera: EntityId | undefined): Pending {
    if (camera !== undefined && this.world.hasResource(SpatialCameras)) {
      const spatial = this.world.getResource(SpatialCameras);
      if (this.world.isAlive(camera) && this.world.has(camera, spatial.component)) {
        return spatial.impulse(this.app, camera, this.stateFor(camera)).legacy;
      }
    }
    const key = camera ?? null;
    let pending = this.pending.get(key);
    if (!pending)
      this.pending.set(key, (pending = { trauma: 0, floor: 0, x: 0, y: 0, angleX: 0, angleY: 0 }));
    return pending;
  }

  shake(trauma: number, camera?: EntityId): void {
    checkTrauma(trauma);
    this.pendingFor(camera).trauma += trauma;
  }

  raiseShake(trauma: number, camera?: EntityId): void {
    checkTrauma(trauma);
    const pending = this.pendingFor(camera);
    pending.floor = Math.max(pending.floor, trauma);
  }

  kick(dx: number, dy: number, camera?: EntityId): void {
    // The velocity whose spring peaks at (dx, dy).
    const speed = KICK_STIFFNESS * Math.E;
    const pending = this.pendingFor(camera);
    pending.x += dx * speed;
    pending.y += dy * speed;
  }

  kickDegrees(dx: number, dy: number, camera?: EntityId): void {
    if (!this.visualShake) throw new Error("[camera] kickDegrees requires visualShake");
    if (!(Number.isFinite(dx) && Number.isFinite(dy))) {
      throw new Error("[camera] kickDegrees needs finite displacements");
    }
    const pending = this.pendingFor(camera);
    pending.angleX += dx * KICK_STIFFNESS * Math.E;
    pending.angleY += dy * KICK_STIFFNESS * Math.E;
  }

  impact(preset: ShakePreset, { direction, scale = 1, camera }: ImpactOptions = {}): void {
    this.shake(preset.trauma * scale, camera);
    const length = direction ? Math.hypot(direction.x, direction.y) : 0;
    if (direction && length > 0) {
      const push = (preset.kick * scale) / length;
      this.kick(direction.x * push, direction.y * push, camera);
    }
  }

  impulse3D(input: CameraImpulse3D): void {
    checkTrauma(input.trauma);
    if (
      !Number.isFinite(input.kick.x) ||
      !Number.isFinite(input.kick.y) ||
      !Number.isFinite(input.kick.z)
    ) {
      throw new RangeError("[camera] impulse3D kick must have finite x, y, z components");
    }
    if (!Number.isFinite(input.roll)) {
      throw new RangeError(`[camera] impulse3D roll must be finite, got ${input.roll}`);
    }
    if (input.clock !== "real" && input.clock !== "scaled") {
      throw new Error(`[camera] impulse3D clock must be "real" or "scaled"`);
    }
    const { target } = input;
    if (target.world !== "game" && target.world !== "presentation") {
      throw new Error(`[camera] impulse3D target.world must be "game" or "presentation"`);
    }
    if (!Number.isInteger(target.seat) || target.seat < 0) {
      throw new RangeError(
        `[camera] impulse3D target.seat must be a nonnegative integer, got ${target.seat}`,
      );
    }
    if (
      target.destination !== undefined &&
      (!Number.isFinite(target.destination) || target.destination <= 0)
    ) {
      throw new RangeError(
        `[camera] impulse3D target.destination must be a positive texture handle, got ${target.destination}`,
      );
    }
    if (target.world === "presentation" && !this.app.hasPresentation) return;
    const owner = target.world === "presentation" ? this.root.presentation : this.root;
    const ownerWorld = target.world === "presentation" ? this.app.presentation : this.app.world;
    if (!ownerWorld.isAlive(target.entity) || !ownerWorld.hasResource(SpatialCameras)) return;
    const spatial = ownerWorld.getResource(SpatialCameras);
    if (
      !ownerWorld.has(target.entity, spatial.component) ||
      (owner.stateOf(target.entity)?.seat ?? 0) !== target.seat ||
      spatial.destination(target.entity) !== (target.destination ?? "canvas")
    )
      return;
    const pending = spatial.impulse(this.app, target.entity, owner.stateFor(target.entity))[
      input.clock
    ];
    const speed = KICK_STIFFNESS * Math.E;
    pending.trauma += input.trauma;
    pending.x += input.kick.x * speed;
    pending.y += input.kick.y * speed;
    pending.z += input.kick.z * speed;
    pending.roll += input.roll * speed;
  }
}

function resetShake(state: CameraLocalState) {
  state.shakeRevision++;
  state.queued = undefined;
  state.staged = undefined;
}

function checkTrauma(trauma: number): void {
  if (!(Number.isFinite(trauma) && trauma >= 0)) {
    throw new RangeError(`[camera] trauma must be finite and nonnegative, got ${trauma}`);
  }
}
