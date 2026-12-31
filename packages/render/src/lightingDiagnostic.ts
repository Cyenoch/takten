import type { WorldRef } from "@takten/core";
import type { RenderFrameDiagnostic } from "./diagnostics";
import { LightClusters } from "./lightClusters";
import type { Projection3D, View3D } from "./view";

const { columns, rows, slices } = LightClusters;
const tiles = columns * rows;

/** Full identity in one captured frame. Domain 0 is game, 1 presentation, 2 transient. */
export interface SpatialLightId {
  readonly domain: number;
  readonly entity: number;
  /** For tracked particle lights, entity identifies the binding and birth the logical particle. */
  readonly birth?: number;
}

export function spatialLightId({ domain, entity, birth }: SpatialLightId): SpatialLightId {
  return birth === undefined ? { domain, entity } : { domain, entity, birth };
}

export function sameSpatialLight(a: SpatialLightId, b: SpatialLightId): boolean {
  return a.domain === b.domain && a.entity === b.entity && a.birth === b.birth;
}

/** An empty request records the light tables. Only a pixel request permits a replay. */
export interface SpatialLightingRequest {
  readonly pixel?: {
    readonly camera: number;
    readonly world: "game" | "presentation";
    readonly seat?: number;
    readonly target?: number;
    /** Physical pixel within this view, measured from the top left. */
    readonly x: number;
    readonly y: number;
    readonly light?: SpatialLightId;
    /** Read a reduced image of the selected local light's actual depth attachment. */
    readonly shadowMap?: boolean;
  };
}

type PixelRequest = NonNullable<SpatialLightingRequest["pixel"]>;

/** The caller can reuse its input while this frame is being submitted or read back. */
export function captureLightingPixel(pixel: PixelRequest): PixelRequest {
  return { ...pixel, light: pixel.light && spatialLightId(pixel.light) };
}

export function sameLightingView(
  a: Pick<PixelRequest, "world" | "camera" | "target" | "seat">,
  b: Pick<PixelRequest, "world" | "camera" | "target" | "seat">,
): boolean {
  return (
    a.world === b.world &&
    a.camera === b.camera &&
    a.target === b.target &&
    (a.seat ?? 0) === (b.seat ?? 0)
  );
}

export function sameLightingPixel(a: PixelRequest, b: PixelRequest): boolean {
  return (
    a === b ||
    (sameLightingView(a, b) &&
      a.x === b.x &&
      a.y === b.y &&
      Boolean(a.shadowMap) === Boolean(b.shadowMap) &&
      (a.light ? !!b.light && sameSpatialLight(a.light, b.light) : !b.light))
  );
}

/** Match the view and source before accepting a control, including after asynchronous readback. */
export function lightingPixelError(
  request: PixelRequest,
  report: RenderFrameDiagnostic,
  submitted?: PixelRequest,
): string | undefined {
  if (report.pixelError) return report.pixelError;
  if (submitted && !sameLightingPixel(submitted, request))
    return "This pixel request differs from the first observer's request for this frame";
  const views = report.spatial?.views.filter((view) => view.refreshed && view.lighting?.pixel);
  if (!views?.length) return "Requested pixel view was not refreshed";
  const view = views[0]!;
  const sample = view.lighting!.pixel!;
  if (
    views.length !== 1 ||
    !sameLightingView(request, view) ||
    request.x !== sample.x ||
    request.y !== sample.y ||
    (request.light && (!sample.light || !sameSpatialLight(request.light, sample.light)))
  )
    return "The rendered pixel, camera or light differs from the request";
  return undefined;
}

export interface SpatialLightDiagnostic extends SpatialLightId {
  readonly intensity?: number;
  readonly emitter?: string;
  readonly kind: "point" | "spot" | "directional" | "hemisphere" | "ambient" | "rectArea";
  readonly priority: number;
  readonly range?: number;
  readonly occlusion?: "optional" | "required";
  readonly decision:
    | "admitted"
    | "layer"
    | "disabled"
    | "invalid-direction"
    | "frustum"
    | "interior"
    | "range"
    | "budget"
    | "occlusion"
    | "unsupported";
  readonly shadow?:
    "mapped" | "baked" | "off" | "budget" | "disabled" | "unbounded" | "unsupported";
}

type ShadowWork = "reused" | "redrawn" | "empty" | "uncached";

export interface SpatialShadowTileDiagnostic {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly guard: number;
  readonly reason?: string;
  readonly draws: number;
  readonly copiedBytes: number;
}

export interface SpatialShadowDiagnostic extends SpatialLightId {
  readonly size: number;
  readonly faces: number;
  /** One entry per cascade, spot or point-light face, in projection order. */
  readonly tiles?: readonly SpatialShadowTileDiagnostic[];
  readonly near?: number;
  readonly far?: number;
  readonly static: ShadowWork;
  readonly dynamic: ShadowWork;
  readonly reason?: string;
  readonly staticCasters?: number;
  readonly dynamicCasters?: number;
  readonly draws?: number;
  readonly composites?: number;
  /** Reserved texels of this light in the active atlas, at four bytes per texel. */
  readonly bytes?: number;
}

export interface SpatialProbeDiagnostic {
  readonly entity: number;
  readonly source?: string;
  readonly decision:
    | "admitted"
    | "layer"
    | "disabled"
    | "degenerate"
    | "frustum"
    | "missing"
    | "budget"
    | "unsupported";
  readonly validCount?: number;
  readonly count?: number;
  readonly intensity?: number;
}

/** Missing measurements are unavailable. Timings only include explicitly instrumented work. */
export interface SpatialLightingCost {
  buildCpuMs?: number;
  uploadBytes?: number;
  tableBytes?: number;
  /** Static probe coefficient and visibility tables, excluding per-view placement uniforms. */
  probeBytes?: number;
  probeUploadBytes?: number;
  /** Union of shadow render passes including depth-only blits. Excludes native copies and forward shading. */
  shadowGpuMs?: number;
  compositeGpuMs?: number;
  compilations?: number;
  /** Physical active and cached depth storage for this view. */
  shadowBytes?: number;
  shadowUploadBytes?: number;
  shadowDraws?: number;
  shadowTriangles?: number;
  compositeBytes?: number;
}

interface ClusterSnapshot {
  readonly words: number;
  readonly masks: readonly number[];
  /** Each bit maps to an index in lights, or -1 for an unused slot. */
  readonly slots: readonly number[];
  readonly depthScale: number;
  readonly depthBias: number;
}

type Triple = readonly [number, number, number];

/** A geometric reference at a camera ray intersection, kept distinct from GPU color. */
export interface SpatialReceiverReference {
  readonly owner?: WorldRef;
  readonly position: Triple;
  readonly normal: Triple;
  readonly depth: number;
  readonly material: "unlit" | "lightmap" | "lit" | "custom";
  readonly receiveShadow: boolean;
  readonly range?: "inside" | "outside";
  readonly cone?: "inside" | "outside";
  readonly facing?: number;
  readonly skyVisibility?: number;
  readonly probe?: {
    readonly entity: number;
    readonly weights: readonly number[];
    readonly irradiance: Triple;
    readonly skipped?: "material" | "limit";
  };
}

/** Observations of the same rendered pixel with the admitted set held fixed. */
export interface SpatialLightingSample {
  readonly light?: SpatialLightId;
  readonly encoding: "linear" | "srgb";
  readonly color: Triple;
  readonly withoutLight?: Triple;
  readonly withoutShadow?: Triple;
  readonly reference?: SpatialReceiverReference;
  /** Top-down linear depth previews, near = 255, far or clear = 0. */
  readonly shadowMap?: {
    readonly size: number;
    readonly faces: readonly (readonly number[])[];
  };
}

export type SpatialLightingPixel = {
  readonly x: number;
  readonly y: number;
  readonly light?: SpatialLightId;
} & (
  | { readonly status: "pending" }
  | { readonly status: "unavailable"; readonly reason: string }
  | (SpatialLightingSample & {
      readonly status: "measured";
      /** Candidates at the geometric reference depth, or across the whole tile on a miss. */
      readonly region?: {
        readonly column: number;
        readonly row: number;
        readonly slice?: number;
        /** Indices in this view's lights array. */
        readonly candidates: readonly number[];
      };
      readonly contribution?: Triple;
      /** Ratio of linear luminance deltas when a positive unshadowed response was measured. */
      readonly visibleFraction?: number;
    })
);

const pending = new WeakMap<SpatialLightingPixel, Promise<void>>();

/** Await requested readbacks before serializing a captured frame. */
export async function settleSpatialLighting(diagnostic: RenderFrameDiagnostic): Promise<void> {
  for (const { lighting } of diagnostic.spatial?.views ?? []) {
    if (lighting?.pixel?.status === "pending") await pending.get(lighting.pixel);
  }
}

function luminance([red, green, blue]: Triple): number {
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

function difference(a: Triple, b: Triple): Triple {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export interface SpatialLightingDiagnostic {
  /** The displayed view included helpers. Pixel inspections use a clean baseline. */
  readonly overlay?: true;
  readonly width: number;
  readonly height: number;
  readonly projection: Projection3D;
  readonly mode?: "auto" | "clustered" | "direct";
  readonly directReason?: "dense" | "few";
  readonly exposure?: number;
  readonly clearAlpha?: number;
  readonly nativeMaterialLightLimit?: number;
  readonly lightLimit?: number;
  readonly shadowLimit?: number;
  readonly lights: readonly SpatialLightDiagnostic[];
  readonly shadows: readonly SpatialShadowDiagnostic[];
  readonly atlas?: {
    readonly size: number;
    /** Allocated texels, including the guard on each side. */
    readonly usedTexels: number;
    readonly guard: number;
    readonly samplers: number;
  };
  readonly probes: readonly SpatialProbeDiagnostic[];
  readonly clusters?: ClusterSnapshot;
  readonly skippedProbeMaterials?: number;
  readonly cost: Readonly<SpatialLightingCost>;
  readonly pixel?: SpatialLightingPixel;
}

/** One refreshed view. Renderer identities never leave the capture or enter its JSON report. */
export class SpatialLightingCapture {
  private readonly indices = new Map<object, number>();
  private readonly skipped = new Set<object>();
  readonly cost: SpatialLightingCost = {};
  readonly pixel: SpatialLightingRequest["pixel"];
  readonly report: {
    -readonly [K in keyof SpatialLightingDiagnostic]: SpatialLightingDiagnostic[K];
  } & {
    lights: SpatialLightDiagnostic[];
    shadows: SpatialShadowDiagnostic[];
    probes: SpatialProbeDiagnostic[];
  };

  constructor(
    view: View3D,
    target: number | undefined,
    width: number,
    height: number,
    { pixel }: SpatialLightingRequest,
    world: "game" | "presentation" = view.cameraWorld ? "presentation" : "game",
  ) {
    this.report = {
      width,
      height,
      projection: { ...view.projection },
      lights: [],
      shadows: [],
      probes: [],
      cost: this.cost,
    };
    if (pixel && sameLightingView(pixel, { camera: view.camera, seat: view.seat, world, target })) {
      const requested = captureLightingPixel(pixel);
      const { x, y, light } = requested;
      this.report.pixel = {
        x,
        y,
        light,
        status: "unavailable",
        reason: "No pixel readback for this view",
      };
      if (
        Number.isInteger(x) &&
        Number.isInteger(y) &&
        x >= 0 &&
        y >= 0 &&
        x < width &&
        y < height
      ) {
        this.pixel = requested;
      } else {
        this.unavailable("Pixel outside the captured view");
      }
    }
  }

  unavailable(reason: string): void {
    if (!this.report.pixel) return;
    const { x, y, light } = this.report.pixel;
    this.report.pixel = { x, y, light, status: "unavailable", reason };
  }

  sample(measurement: SpatialLightingSample | Promise<SpatialLightingSample>): void {
    if (!this.pixel) return;
    const { x, y, light } = this.pixel;
    if ("then" in measurement) {
      const reading: SpatialLightingPixel = { x, y, light, status: "pending" };
      this.report.pixel = reading;
      pending.set(
        reading,
        measurement.then(
          (sample) => {
            if (this.report.pixel === reading) this.sample(sample);
          },
          (cause: unknown) => {
            if (this.report.pixel === reading)
              this.unavailable(cause instanceof Error ? cause.message : String(cause));
          },
        ),
      );
      return;
    }
    if (light && measurement.light && !sameSpatialLight(light, measurement.light)) {
      this.unavailable("The selected light changed during readback");
      return;
    }
    const { color, withoutLight, withoutShadow, encoding } = measurement;
    if ([color, withoutLight, withoutShadow].some((rgb) => rgb && !rgb.every(Number.isFinite))) {
      this.unavailable("Non-finite pixel readback");
      return;
    }
    const contribution = withoutLight && difference(color, withoutLight);
    const unshadowed =
      encoding === "linear" && withoutLight && withoutShadow
        ? luminance(difference(withoutShadow, withoutLight))
        : 0;
    const { clusters, projection } = this.report;
    const { column, row } = lightingTile(this.report, x, y);
    const slice =
      clusters && measurement.reference
        ? LightClusters.depthSlice(
            measurement.reference.depth,
            projection.kind === "orthographic",
            projection.near,
            clusters.depthScale,
            clusters.depthBias,
          )
        : undefined;
    this.report.pixel = {
      x,
      y,
      status: "measured",
      ...measurement,
      light: light ?? (measurement.light && spatialLightId(measurement.light)),
      region: {
        column,
        row,
        slice,
        candidates: lightingCandidates(this.report, column, row, slice),
      },
      ...(contribution && { contribution }),
      ...(contribution &&
        unshadowed > 0 && { visibleFraction: luminance(contribution) / unshadowed }),
    };
  }

  limits(lights: number, shadows: number): void {
    this.report.lightLimit = lights;
    this.report.shadowLimit = shadows;
  }

  light(key: object, row: SpatialLightDiagnostic): void {
    this.indices.set(key, this.report.lights.push(row) - 1);
  }

  source(id: SpatialLightId): object | undefined {
    for (const [key, index] of this.indices) {
      const row = this.report.lights[index]!;
      if (id === row || (sameSpatialLight(row, id) && (id.domain !== 2 || id.birth !== undefined)))
        return key;
    }
    return undefined;
  }

  /** Keep untracked particle rows addressable only by an automatic choice in this submission. */
  selectedLight() {
    const light = this.pixel?.light;
    if (light?.domain === 2 && light.birth === undefined) {
      this.unavailable("Particle light has no stable birth ID");
      return;
    }
    const row = this.report.lights.find((entry) =>
      light
        ? sameSpatialLight(entry, light)
        : entry.decision === "admitted" && (entry.kind === "point" || entry.kind === "spot"),
    );
    if (light && row?.decision !== "admitted") {
      this.unavailable(row ? "Light excluded: " + row.decision : "Light missing in this view");
      return;
    }
    return row;
  }

  shadow(row: SpatialShadowDiagnostic): void {
    this.report.shadows.push(row);
  }

  probe(row: SpatialProbeDiagnostic): void {
    this.report.probes.push(row);
  }

  skipProbeMaterial(material: object): void {
    this.skipped.add(material);
    this.report.skippedProbeMaterials = this.skipped.size;
  }

  probeSkipped(material: object): boolean {
    return this.skipped.has(material);
  }

  clusters(
    {
      words,
      masks,
      depthScale,
      depthBias,
    }: Pick<LightClusters, "words" | "masks" | "depthScale" | "depthBias">,
    slots: readonly (object | undefined)[],
  ): void {
    this.report.clusters = {
      words,
      masks: Array.from(masks.subarray(0, (tiles + slices) * words)),
      slots: Array.from(slots, (key) => (key && this.indices.get(key)) ?? -1),
      depthScale,
      depthBias,
    };
  }
}

/** The center of a physical view pixel, in top-down tile coordinates. */
export function lightingTile({ width, height }: SpatialLightingDiagnostic, x: number, y: number) {
  return {
    column: Math.floor(((x + 0.5) * columns) / width),
    row: rows - 1 - Math.floor(((height - y - 0.5) * rows) / height),
  };
}

/** Top-down tile coordinates. Directly evaluated locals bypass the masks. */
export function lightingCandidates(
  { lights, clusters }: SpatialLightingDiagnostic,
  column: number,
  row: number,
  slice?: number,
): number[] {
  const possible: number[] = [];
  const binned = new Set(clusters?.slots);
  if (clusters) {
    const { masks, words, slots } = clusters;
    const tile = (rows - 1 - row) * columns + column;
    for (let slot = 0; slot < slots.length; slot++) {
      const index = slots[slot]!;
      if (index < 0) continue;
      const word = slot >>> 5;
      const xy = masks[tile * words + word]!;
      const z = slice === undefined ? -1 : masks[(tiles + slice) * words + word]!;
      if (xy & z & (1 << (slot & 31))) possible.push(index);
    }
  }
  for (const [index, light] of lights.entries()) {
    if (
      light.decision === "admitted" &&
      (light.kind === "point" || light.kind === "spot") &&
      !binned.has(index)
    )
      possible.push(index);
  }
  return possible;
}
