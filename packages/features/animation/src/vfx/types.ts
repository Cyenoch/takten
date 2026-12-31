import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import type { Affine3D } from "@takten/math";
import type { SpatialOverrides } from "@takten/particles";
import type { TimelineTrackDoc } from "../timeline";
import type { VfxDefinitions, VfxUse } from "./library";
import type { VfxProgramOutput, VfxProgramSource } from "./profile";

export const VFX_SUFFIX = ".vfx.json";
export type VfxSpace = "planar" | "spatial";
export type VfxParticleSource = { readonly recipe: string } | { readonly particle: string };
export type VfxSpatialSource = import("@takten/render").BlendOptions &
  (
    | {
        readonly model: string;
        readonly scene?: string;
        readonly slot?: string;
        readonly texture?: string;
        readonly alphaMode?: "opaque" | "mask" | "blend";
      }
    | { readonly plane: string; readonly alphaMode?: "opaque" | "mask" | "blend" }
    | { readonly billboard: string | VfxFlipbook }
  );
/** Frames divide a layer's half-open lifetime into equal intervals. */
export interface VfxFlipbook {
  readonly frames: readonly string[];
  readonly portableOnly?: boolean;
  /** Compiled square side in world units, retained when the build strips the review. */
  readonly worldSize?: number;
  readonly review?: {
    readonly file: string;
    readonly sha256: string;
    readonly source: string;
    readonly pitch: number;
    /** Full orthographic span of the square capture, before layer and anchor scaling. */
    readonly height: number;
  };
}
export interface VfxRing {
  readonly kind: "ring";
  readonly count: number;
  readonly radii: readonly [number, number];
  readonly phase?: number;
  readonly jitter?: number;
  readonly stagger?: number;
  readonly radial?: boolean;
}
export const VFX_CHANNELS = [
  "x",
  "y",
  "z",
  "pitch",
  "yaw",
  "roll",
  "scale",
  "scaleX",
  "scaleY",
  "scaleZ",
  "opacity",
  "cutoff",
  "tint",
] as const;
export type VfxChannel = (typeof VFX_CHANNELS)[number];
export interface VfxLayer {
  readonly id: string;
  readonly source: VfxParticleSource | VfxSpatialSource | VfxProgramSource;
  readonly material?: VfxUse;
  readonly start: number;
  readonly duration: number;
  readonly placement?: VfxRing;
  readonly countScale?: number;
  readonly keys?: Partial<Record<VfxChannel, TimelineTrackDoc<number | string>["keys"]>>;
}
export type VfxValue = number | boolean | string | readonly number[];
export type VfxValues = Readonly<Record<string, VfxValue>>;
export interface VfxField {
  readonly type: "number" | "boolean" | "color" | "vec2" | "vec3" | "vec4";
  readonly min?: number;
  readonly max?: number;
}
export interface VfxEvent {
  readonly duration: number;
  readonly capacity: number;
  readonly fields: Readonly<Record<string, VfxField>>;
}
export interface VfxDoc {
  readonly uniforms?: Readonly<Record<string, VfxUse>>;
  readonly definitions?: VfxDefinitions;
  readonly formatVersion: 2;
  readonly space: VfxSpace;
  readonly layers: readonly VfxLayer[];
  readonly lifetime?: { readonly kind: "sustained"; readonly tail: number };
  readonly onAnchorLoss?: "cancel" | "drain";
  readonly parameters?: Readonly<Record<string, VfxField & { readonly default: VfxValue }>>;
  readonly events?: Readonly<Record<string, VfxEvent>>;
}
export type VfxOverride = SpatialOverrides;
export interface VfxOptions {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly seed: number;
  readonly clock?: "real" | "scaled";
  readonly layer?: number;
  readonly zIndex?: number;
  readonly placementScale?: number;
  /** Layer IDs in a planar effect or spatial recipe layers in the selected profile. */
  readonly overrides?: Readonly<Record<string, VfxOverride>>;
}
export type VfxAnchor = { readonly world: World; readonly entity: EntityId } & (
  | { readonly socket?: string; readonly bone?: never }
  | { readonly bone: string; readonly socket?: never }
);
export interface VfxStartOptions extends VfxOptions {
  readonly anchor?: VfxAnchor;
  readonly parameters?: VfxValues;
}
export interface VfxOccurrence {
  readonly name: string;
  readonly key: number | string;
  readonly step: number;
  readonly occurrence: number;
  /** Local seconds. Omit for a contact at the current playhead. */
  readonly time?: number;
  readonly values: VfxValues;
  /** Optional world contact, transformed into the anchor's local frame at contact. */
  readonly point?: readonly [number, number, number];
}
export interface VfxEventSample extends VfxOccurrence {
  readonly time: number;
  readonly age: number;
  readonly localPoint?: readonly [number, number, number];
}
export type VfxState = "running" | "held" | "draining" | "retired";
export interface VfxSample {
  /** Rolling checkpoints and input events, using the same size estimates as admission. */
  readonly estimatedHistoryBytes?: number;
  readonly uniforms: Readonly<Record<string, number>>;
  readonly age: number;
  readonly real: number;
  readonly scaled: number;
  readonly state: VfxState;
  readonly anchor: Readonly<Affine3D>;
  readonly parameters: VfxValues;
  readonly events: readonly VfxEventSample[];
  readonly costs: readonly VfxCost[];
  readonly quality: import("@takten/render").QualityTier;
  readonly revision: number;
}
export interface VfxInstance {
  readonly sourceRevisions: readonly VfxSourceTrack[];
  readonly state: VfxState;
  readonly age: number;
  readonly sample: VfxSample;
  hold(): void;
  resume(): void;
  stop(): void;
  cancel(): void;
  setParameters(values: VfxValues): void;
  send(event: VfxOccurrence): "accepted" | "duplicate" | "expired" | "unavailable" | "full";
  /** Read the captured play without moving the game timeline or emitting callbacks. */
  inspect(seconds: number): VfxSample;
}
export interface VfxCost {
  /** Position of a single unanchored planar recipe in world units. */
  readonly origin?: readonly [number, number];
  /** Local age of a planar recipe with live windows, relative to its first scheduled birth. */
  readonly activeSeconds?: number;
  /** Recipe batch updates, independent of how many cameras submit the result. */
  readonly updates?: number;
  readonly execution?: "compute" | "cpu";
  readonly reserved?: number;
  readonly allocatedBytes?: number;
  readonly workPerTick?: number;
  readonly queries?: number;
  readonly revisionBytes?: number;
  readonly trailPoints?: number;
  readonly omittedTrails?: number;
  readonly id: string;
  readonly requested: number;
  readonly admitted: number;
  readonly particles: number;
  readonly dropped: number;
  readonly reason?: string | undefined;
  /** Null when geometry is measured per view and cannot be attributed to this layer. */
  readonly triangles: number | null;
}
export interface VfxPreview {
  sample(seconds: number, muted?: ReadonlySet<string>): void;
  readonly costs: readonly VfxCost[];
  cancel(): void;
}
/** One program copy in a cycle. Tick rows follow the declared order of source names. */
export interface VfxSourceTrack {
  readonly origin: number;
  readonly layer: string;
  readonly copy: number;
  readonly names: readonly string[];
  readonly ticks: readonly (readonly string[])[];
}
export interface VfxTrace {
  readonly sourceRevisions?: readonly VfxSourceTrack[];
  readonly anchors?: readonly {
    readonly time: number;
    readonly position: readonly [number, number, number];
    readonly rotation?: readonly [number, number, number, number];
  }[];
  readonly events?: readonly (VfxOccurrence & { readonly time: number })[];
  readonly parameters?: VfxValues;
}
/** A project-owned presentation fixture for an effect applied to an existing subject. */
export interface VfxSubject {
  /** A planar scene may own its cameras, lighting and texture producers in both Play and inspection. */
  readonly stage?: {
    readonly layers: import("@takten/render").Layers;
    readonly plugins: readonly import("@takten/core").Plugin[];
    readonly options: (parameters: VfxValues) => Omit<VfxOptions, "seed">;
  };
  readonly contributions: readonly string[];
  /** Contributions that render in isolation without scene color or live interactions. */
  readonly bakeable?: readonly string[];
  /** Report each submitted contribution as true, or give its omission reason for this sample. */
  mount(
    app: App,
  ): (
    sample: VfxSample,
    muted: ReadonlySet<string>,
    shaders: ReadonlyMap<string, import("./shader").VfxShader>,
  ) => Readonly<Record<string, true | string>>;
  hit?(
    sample: VfxSample,
    origin: import("@takten/math").Vec3,
    direction: import("@takten/math").Vec3,
  ): Pick<VfxOccurrence, "values" | "name" | "point"> | undefined;
}
export interface VfxParticleId {
  readonly layer: string;
  readonly copy: number;
  readonly cycle: number;
  readonly id: number;
}
export interface VfxInspection extends VfxPreview {
  /** Length of the compiled timeline in seconds, including staggered copies. */
  readonly duration: number;
  /** Resolve backend draw identities against the currently sampled copies. */
  contributions(
    frame: import("@takten/render").FrameSubmissions,
  ): Readonly<Record<string, true | string>>;
  readonly sourceRevisions: readonly VfxSourceTrack[];
  readonly current: VfxSample;
  particle(identity: VfxParticleId): ReturnType<import("@takten/particles").ProgramView["inspect"]>;
}
export interface SpatialPose extends Record<VfxChannel, number> {
  visible: boolean;
}
export interface SpatialCopy {
  readonly entity: EntityId;
  update(pose: SpatialPose, anchor?: Readonly<Affine3D>, phase?: number): void;
  release(): void;
  readonly triangles: number;
}
export interface SpatialOutput {
  bindRecipe?(
    view: import("@takten/graphics3d").ParticleRows3D,
    outputs: readonly import("@takten/particles").ParticleVisual3D[],
    layer: number,
  ): () => void;
  bindProgram?(
    view: Pick<
      import("@takten/particles").ProgramView,
      "emitter" | "priority" | "count" | "worldPosition" | "value"
    >,
    output: Omit<VfxProgramOutput, "opacity"> & { readonly opacity?: number | string },
    layer: number,
  ): () => void;
  sampleAnchor?(anchor: VfxAnchor, alpha?: number): Affine3D | undefined;
  readonly quality: import("@takten/render").QualityTier;
  /** The play must retire before a replacement model can draw against stale geometry costs. */
  captureModels(layers: readonly VfxLayer[]): () => boolean;
  readonly rejection?: string | undefined;
  validateLayer(layer: number, file: string): void;
  validate(source: VfxSpatialSource, file: string): void;
  create(source: VfxSpatialSource, layer: number): SpatialCopy | undefined;
}
export type SpatialFactory = (app: App) => SpatialOutput;
