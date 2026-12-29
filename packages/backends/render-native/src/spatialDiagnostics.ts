import { IndoorSky3D, probeReference, type LightProbePlacement3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import type { NativeHostHandle } from "@takten/platform/native";
import {
  projectionSpan3D,
  spatialLightId,
  spotConeLimit,
  type RenderFrameDiagnostic,
  type RenderStats,
  type SpatialLightingCapture,
  type SpatialLightingRequest,
  type SpatialReceiverReference,
  type SpatialQualityDiagnostic,
  type View3D,
  type ViewCost,
  type ViewRef,
} from "@takten/render";

import {
  CAST_SUN,
  CMD_KIND_BEGIN_SPATIAL,
  CMD_KIND_DRAW_SPATIAL,
  CMD_KIND_END_SPATIAL,
  CMD_KIND_HOLD_SPATIAL,
  CMD_KIND_SET_RENDER_TARGET,
  CMD_STRIDE_WORDS,
  SHADOW_ONLY,
  STATIC_CASTER,
  type NativeBatchBuffer,
} from "./batch";
import type { NativeSpatialGpu, SpatialLight, SpatialLighting } from "./spatialGpu";
import type { LocalShadows } from "./spatialShadows";

type SpatialReport = NonNullable<RenderFrameDiagnostic["spatial"]>;
type ViewReport = SpatialReport["views"][number];

interface ViewRecord {
  surfaces?: ViewReport["surfaces"];
  skippedSceneInputs?: readonly string[];
  ref: ViewRef;
  offset: number;
  first: number;
  end: number;
  width: number;
  height: number;
  draws: number;
  drawn: number;
  triangles: number;
  quality?: SpatialQualityDiagnostic;
  postPasses: number;
  postBytes: number;
  lighting: SpatialLighting;
  capture?: SpatialLightingCapture;
  receiver?: {
    view: View3D;
    indoor?: Float32Array;
    volumes: LightProbePlacement3D[];
  };
}

function countBits(mask: number) {
  let count = 0;
  while (mask) {
    mask &= mask - 1;
    count++;
  }
  return count;
}

function unrefreshed(ref: ViewRef): ViewReport {
  return {
    camera: ref.entity,
    world: ref.world,
    seat: ref.seat,
    target: ref.destination,
    refreshed: false,
    draws: 0,
    instances: 0,
    triangles: 0,
  };
}

function reference(
  record: ViewRecord,
  sample: Float32Array,
  lamp?: SpatialLight,
): SpatialReceiverReference | undefined {
  const flags = sample[13]!;
  const request = record.capture?.pixel;
  if (!(flags & 1) || !request || !record.receiver) return;
  const { view, indoor, volumes } = record.receiver;
  const depth = sample[12]!;
  // Very distant geometry can exceed the half-precision replay attachment.
  // The RGB measurement is still valid when the point cannot be reconstructed.
  const normal = { x: sample[9]!, y: sample[10]!, z: sample[11]! };
  const norm2 = normal.x ** 2 + normal.y ** 2 + normal.z ** 2;
  if (!Number.isFinite(depth) || !Number.isFinite(norm2) || !norm2) return;
  const span = projectionSpan3D(view.projection, depth);
  const point = {
    x:
      (((request.x + 0.5) / record.width - 0.5) * span * view.viewport.width) /
      view.viewport.height,
    y: (0.5 - (request.y + 0.5) / record.height) * span,
    z: -depth,
  };
  const world = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, view.pose, point);
  const unlit = (flags & 4) !== 0;
  let skyVisibility;
  if (indoor && !unlit) {
    const m = view.pose;
    const { x, y, z } = normal;
    const offset = IndoorSky3D.surfaceOffset;
    skyVisibility = IndoorSky3D.visibility(indoor, {
      x: point.x + offset * (m.m00 * x + m.m10 * y + m.m20 * z),
      y: point.y + offset * (m.m01 * x + m.m11 * y + m.m21 * z),
      z: point.z + offset * (m.m02 * x + m.m12 * y + m.m22 * z),
    });
  }
  const geometric =
    sample.length === 17 ? { x: sample[14]!, y: sample[15]!, z: sample[16]! } : normal;
  // The 17-float replay preserves the shader depth. Its float32 rounding
  // interval still grows with distance. Project that interval along the
  // camera ray, excluding the orthographic offset that is independent of depth.
  const m = view.pose;
  const perspective = view.projection.kind === "perspective";
  const xError = perspective ? point.x : 0;
  const yError = perspective ? point.y : 0;
  const depthError =
    sample.length === 17
      ? {
          x: (m.m00 * xError + m.m01 * yError - m.m02 * depth) * 2 ** -24,
          y: (m.m10 * xError + m.m11 * yError - m.m12 * depth) * 2 ** -24,
          z: (m.m20 * xError + m.m21 * yError - m.m22 * depth) * 2 ** -24,
        }
      : undefined;
  const result: SpatialReceiverReference = {
    position: [world.x, world.y, world.z],
    normal: [normal.x, normal.y, normal.z],
    depth,
    skyVisibility,
    receiveShadow: (flags & 2) !== 0,
    material: unlit ? "unlit" : flags & 8 ? "custom" : "lit",
    probe: probeReference(
      volumes,
      world,
      normal,
      unlit ? "material" : undefined,
      geometric,
      depthError,
    ),
  };
  if (!lamp || (lamp.kind !== "point" && lamp.kind !== "spot")) return result;
  const p = lamp.pose;
  const x = p.m03 - world.x,
    y = p.m13 - world.y,
    z = p.m23 - world.z;
  const distance = Math.sqrt(x * x + y * y + z * z);
  const scale = 1 / Math.max(1e-10, distance);
  const chord = (x * scale - p.m02) ** 2 + (y * scale - p.m12) ** 2 + (z * scale - p.m22) ** 2;
  return {
    ...result,
    range: lamp.range && distance >= lamp.range ? "outside" : "inside",
    cone:
      lamp.kind === "spot"
        ? chord === 0 || Math.fround(chord) < spotConeLimit(lamp.angle!)
          ? "inside"
          : "outside"
        : undefined,
    facing: (x * normal.x + y * normal.y + z * normal.z) * scale,
  };
}

function pixel(host: NativeHostHandle, record: ViewRecord) {
  const { capture, lighting, offset } = record;
  const request = capture?.pixel;
  if (!request || !capture) return;
  const row = capture.selectedLight();
  if (request.light && !row) return;
  const source = row && capture.source(row);
  const index = lighting.lights.findIndex((lamp) => lamp === source);
  const lamp = lighting.lights[index];
  const read = host.bindings.readbackSpatialLighting;
  if (!read) {
    capture.unavailable("The native host has no linear lighting readback");
    return;
  }
  const sample = new Float32Array(record.receiver?.volumes.length ? 17 : 14);
  const result = read(host.ptr, offset, index >>> 0, request.x, request.y, sample);
  if (result !== 0) {
    capture.unavailable(result === 1 ? "The view was not submitted" : host.lastError());
    return;
  }
  capture.sample({
    light: row && spatialLightId(row),
    encoding: "linear",
    color: [sample[0]!, sample[1]!, sample[2]!],
    withoutLight: lamp && [sample[3]!, sample[4]!, sample[5]!],
    withoutShadow:
      row?.shadow === "mapped" || row?.shadow === "baked"
        ? [sample[6]!, sample[7]!, sample[8]!]
        : undefined,
    reference: reference(record, sample, lamp),
  });
}

function depthWork(
  capture: SpatialLightingCapture,
  local: LocalShadows,
  batch: NativeBatchBuffer,
  view: ViewRecord,
  stats: Uint32Array,
) {
  const stages = ["initial", "projection", "static", "dynamic", "resource"];
  const commands = batch.commandsU32;
  for (const { first, count, size, light } of local.projections) {
    const mask = ((1 << count) - 1) << first;
    const stationary = new Set<number>();
    const moving = new Set<number>();
    let draws = 0;
    for (let at = view.first; at < view.end; at += CMD_STRIDE_WORDS) {
      if (commands[at] !== CMD_KIND_DRAW_SPATIAL) continue;
      const flags = commands[at + 5]!;
      const faces = (flags >>> 8) & mask;
      if (!faces) continue;
      const fixed = (flags & STATIC_CASTER) !== 0;
      const owners = fixed ? stationary : moving;
      draws += countBits(faces & stats[fixed ? 2 : 3]!);
      const instance = commands[at + 2]!;
      const end = instance + commands[at + 3]!;
      for (let i = instance; i < end; i++) {
        const low = batch.uboData[i * 16 + 14]! >>> 5;
        const high = batch.uboData[i * 16 + 15]! >>> 2;
        owners.add(low | (high << 16));
      }
    }
    const status = (casters: number, redrawn: number) => {
      if (!casters) return "empty";
      if (local.forceFull) return "uncached";
      return mask & redrawn ? "redrawn" : "reused";
    };
    const reason = local.forceFull
      ? "disabled"
      : stages.filter((_, i) => mask & stats[5 + i]!).join(", ") || undefined;
    capture.shadow({
      domain: light.domain,
      entity: light.entity,
      size,
      faces: count,
      near: light.shadowNear,
      far: light.range,
      static: status(stationary.size, stats[2]!),
      dynamic: status(moving.size, stats[3]!),
      staticCasters: stationary.size,
      dynamicCasters: moving.size,
      draws,
      composites: countBits(mask & stats[4]!),
      bytes: (count + countBits(mask & stats[16]!)) * size * size * 4,
      reason,
    });
  }
}

/** Record only the batch accepted by the host. A second glyph pass replaces
 * pending observations and a screenshot never publishes another frame. */
export class SpatialDiagnostics {
  readonly views: ViewRecord[] = [];
  readonly held: ViewRef[] = [];
  readonly costs: ViewCost[] = [];
  private readonly stats = new Uint32Array(18);

  constructor(
    readonly request?: SpatialLightingRequest,
    readonly particleOutputs?: SpatialReport["particleOutputs"],
  ) {}

  finish(
    host: NativeHostHandle,
    gpu: NativeSpatialGpu,
    batch: NativeBatchBuffer,
    frame: RenderStats,
    presented: boolean,
  ): SpatialReport {
    const views: ViewReport[] = [];
    let instances = 0;
    const bytes = new Float64Array(5);
    const resident = host.bindings.spatialTargetBytes?.(host.ptr, bytes);
    if (resident !== undefined && resident < 0)
      throw new Error("[render-native] spatial target bytes: " + host.lastError());
    for (const record of this.views) {
      const { ref, capture, offset, lighting, width, height } = record;
      let { draws, triangles } = record;
      const stats = this.stats;
      const result = host.bindings.spatialShadowStats?.(host.ptr, offset, stats);
      if (result !== undefined && result < 0)
        throw new Error("[render-native] shadow statistics: " + host.lastError());
      const refreshed = presented || ref.destination !== undefined;
      if (result === 1 || (result === undefined && !refreshed)) {
        frame.draws -= draws;
        frame.vertices -= triangles * 3;
        frame.drawn -= record.drawn;
        views.push(unrefreshed(ref));
        continue;
      }
      let count = 0;
      let reads = 0;
      let sunDraws = 0;
      let jump = 0;
      for (let at = record.first; at < record.end; at += CMD_STRIDE_WORDS) {
        if (batch.commandsU32[at] === CMD_KIND_END_SPATIAL) jump = batch.commandsU32[at + 4]!;
        if (batch.commandsU32[at] !== CMD_KIND_DRAW_SPATIAL) continue;
        const flags = batch.commandsU32[at + 5]!;
        if (!(flags & SHADOW_ONLY)) {
          count += batch.commandsU32[at + 3]!;
          reads |= flags & 96;
        }
        if (flags & CAST_SUN) sunDraws++;
      }
      instances += count;
      const sun = lighting.shadowResolution ?? 0;
      let passes = 2 + Number(!!sun) + Number(!!reads) + record.postPasses;
      if (result === 0) {
        const preparation = stats[17]!;
        draws += preparation;
        triangles += preparation;
        passes += preparation;
        frame.draws += preparation;
        frame.vertices += preparation * 3;
      }
      let depthBytes = sun * sun * 4 + width * height * (reads & 64 ? 8 : 4);
      let outlineBytes = 0;
      if (jump) {
        passes += 1 + (31 - Math.clz32(jump));
        depthBytes += width * height * 4;
        outlineBytes = width * height * (jump === 1 ? 4 : 8);
      }
      const local = lighting.localShadows;
      if (local && result === 0) {
        const shadowDraws = stats[10]! + stats[11]!;
        const shadowTriangles = stats[12]!;
        draws += shadowDraws;
        triangles += shadowTriangles;
        frame.draws += shadowDraws;
        frame.vertices += shadowTriangles * 3;
        // A mixed face uses two render passes. Restoring a static-only
        // face after its last dynamic caster leaves is just a depth copy.
        const mixed = local.forceFull ? 0 : countBits(stats[2]! & stats[3]!);
        const restored = countBits(stats[4]! & ~(stats[2]! | stats[3]!));
        passes += stats[0]! - countBits(stats[1]!) + mixed - restored;
        depthBytes += stats[13]!;
        if (capture) {
          capture.cost.shadowDraws = shadowDraws;
          capture.cost.shadowTriangles = shadowTriangles;
          capture.cost.shadowBytes = stats[13]!;
          capture.cost.compositeBytes = stats[14]!;
          capture.cost.shadowUploadBytes = stats[15]! + local.projections.length * 16;
          depthWork(capture, local, batch, record, stats);
        }
      }
      if (capture && sun) {
        const lamp = capture.report.lights.find(
          ({ kind, shadow }) => kind === "directional" && shadow === "mapped",
        );
        if (lamp)
          capture.shadow({
            domain: lamp.domain,
            entity: lamp.entity,
            size: sun,
            faces: 1,
            static: "uncached",
            dynamic: "uncached",
            draws: sunDraws,
            bytes: sun * sun * 4,
          });
      }
      if (capture?.pixel && this.request?.pixel) pixel(host, record);
      // The target switch already counts the first composite. The host
      // splits the destination at every spatial pass and resumes 2D after it.
      frame.passes += passes - 1;
      const commands = batch.commandsU32;
      const previous = commands[record.first - CMD_STRIDE_WORDS];
      if (
        record.first &&
        previous !== CMD_KIND_SET_RENDER_TARGET &&
        previous !== CMD_KIND_HOLD_SPATIAL
      )
        frame.passes++;
      if (
        record.end < batch.commandCount * CMD_STRIDE_WORDS &&
        commands[record.end] !== CMD_KIND_BEGIN_SPATIAL &&
        commands[record.end] !== CMD_KIND_SET_RENDER_TARGET
      )
        frame.passes++;
      this.costs.push({
        view: ref,
        hdr: true,
        samples: 1,
        physicalWidth: width,
        physicalHeight: height,
        draws,
        instances: count,
        triangles,
        passes,
        resolves: 0,
        opaqueCopies: countBits(reads),
        intermediateBytes:
          depthBytes + width * height * (reads & 32 ? 17 : 9) + outlineBytes + record.postBytes,
        depthBytes,
        reasons: [],
      });
      views.push({
        camera: ref.entity,
        world: ref.world,
        seat: ref.seat,
        target: ref.destination,
        lighting: capture?.report,
        quality: record.quality,
        surfaces: record.surfaces,
        captures: Number(!!reads),
        skippedSceneInputs: record.skippedSceneInputs,
        instances: count,
        draws,
        triangles,
        refreshed,
      });
    }
    for (const ref of this.held) views.push(unrefreshed(ref));
    if (presented && bytes[4]) {
      // A single presentation triangle resolves all cameras and screen layers.
      frame.passes++;
      frame.draws++;
      frame.vertices += 3;
    }
    frame.targetBytes = bytes[0]!;
    frame.textureBytes = resident === undefined ? gpu.textureBytes : bytes[3]!;
    return {
      views,
      particleOutputs: this.particleOutputs,
      instances,
      geometryBytes: gpu.geometryBytes,
      textureBytes: frame.textureBytes,
      targetBytes: bytes[0]! + bytes[1]! + bytes[2]!,
    };
  }
}
