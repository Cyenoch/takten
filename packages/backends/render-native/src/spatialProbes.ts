import type { App } from "@takten/core";
import {
  ProbeBindings,
  probeOffsetError,
  probeSamplingWGSL,
  volumeRows,
} from "@takten/graphics3d/probe-bindings";
import type { QualityTier, SpatialLightingCapture } from "@takten/render";
import type { NativeSpatialGpu } from "./spatialGpu";
import type { Visibility } from "./spatialVisibility";

interface Buffer {
  readonly handle: number;
  readonly bytes: number;
}

export class SpatialProbes {
  private readonly pages: ProbeBindings<Buffer>;
  private uploaded = 0;

  constructor(
    private readonly app: App,
    gpu: Pick<NativeSpatialGpu, "uploadProbes" | "destroyProbes">,
  ) {
    this.pages = new ProbeBindings(
      (data) => {
        const handle = gpu.uploadProbes(data);
        this.uploaded = data.byteLength;
        return { handle, bytes: data.byteLength };
      },
      (page) => gpu.destroyProbes(page.handle),
    );
  }

  get selection() {
    return this.pages.selection;
  }

  beginFrame() {
    this.pages.beginFrame();
  }

  view(projection: Visibility, tier: QualityTier, alpha: number, capture?: SpatialLightingCapture) {
    this.selection.collect(this.app, projection.view, alpha, tier, capture);
    const count = this.selection.volumes.length;
    this.uploaded = 0;
    const page = count ? this.pages.bind() : undefined;
    if (capture) {
      capture.cost.probeBytes = page?.bytes ?? 0;
      capture.cost.probeUploadBytes = this.uploaded;
    }
    if (!page) return undefined;
    // NativeSpatialGpu copies this prefix to the current view's command rows immediately.
    return { handle: page.handle, rows: this.pages.table.subarray(0, 4 + count * volumeRows * 4) };
  }

  dispose() {
    this.pages.dispose();
  }
}

export const probeWGSL = /* wgsl */ `
@group(1) @binding(12) var<storage, read> tkProbeData: array<vec4f>;
${probeSamplingWGSL("storage")}

fn tkProbeIrradiance(base: u32, instance: u32, offset: vec3f, normal: vec3f, geometric: vec3f) -> vec3f {
  let count = u32(tkRow(base).x);
  let origin = tkPose(instance)[3];
  let origins = rows[u32(tkRow(instance + 3u).x) + 11u];
  let residual = tkRow(origins.w + instance / 4u - origins.y).xyz;
  for (var i = 0u; i < count; i++) {
    let at = base + 1u + i * ${volumeRows}u;
    let high = vec3f(tkRow(at).w, tkRow(at + 1u).w, tkRow(at + 2u).w);
    let low = vec3f(tkRow(at + 3u).w, tkRow(at + 4u).w, tkRow(at + 5u).w);
    // Complete the whole-cell subtraction before combining the residuals.
    let cells = floor(origin * 0.25) - high;
    let delta = round(cells) * 4.0 + (residual - low) + offset;
    let q = vec3f(dot(tkRow(at).xyz, delta), dot(tkRow(at + 1u).xyz, delta), dot(tkRow(at + 2u).xyz, delta));
    let box = tkRow(at + 6u);
    if (any(abs(q) > 0.5 * box.xyz)) { continue; }
    let basis = mat3x3f(tkRow(at + 3u).xyz, tkRow(at + 4u).xyz, tkRow(at + 5u).xyz);
    let margin = abs(offset) * ${probeOffsetError};
    let error = margin * mat3x3f(abs(tkRow(at).xyz), abs(tkRow(at + 1u).xyz), abs(tkRow(at + 2u).xyz));
    return tkProbeSample(q, normalize(normal * basis), geometric * basis, error, box, tkRow(at + 7u));
  }
  return vec3f(0);
}`;
