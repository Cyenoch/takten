# Design

## Context

B1 and B4 cover BUG-001, BUG-003, BUG-004, PERF-004, PERF-005 and PERF-007. `packages/render/src/graph.ts` already assigns alias slots and `packages/backends/render-pixi/src/pool.ts` pools transient textures. The backend's `three/device.ts` already borrows some render textures. Trace the actual allocation sites using change 01 before attributing framebuffer churn. `three/instances.ts` sizes new batches from current membership and `three/scene.ts` derives view work from visible instances.

## Goals / Non-Goals

Keep resources alive precisely while in use and retain bounded idle capacity. Own the resource side of the color boundary. Change 05 owns pass ordering, exposure, HDR thresholds and sample selection. Change 16 owns streaming, geometric LOD and shadow ranges.

## Decisions

### Describe resources once

`@takten/render` extends its graph descriptors and existing `RenderFrameDiagnostic`. Share the following counts with change 01. `@takten/graphics3d` defines actor and texture semantics, `@takten/assets` supplies source revisions, and `@takten/render-pixi` owns the physical resources on the shared Three.js 0.188.0 and PixiJS 8.23.0 device.

```ts
type ColorEncoding = "linear" | "srgb" | "data";
type TargetFormat = TransientTextureFormat | "r8unorm" | "depth24plus" | "depth24plus-stencil8";
type TextureUse = "attachment" | "sample" | "copySrc" | "copyDst";
interface ViewAttachment {
  width: number;
  height: number;
  format: TargetFormat;
  samples: 1 | 2 | 4;
  usage: readonly TextureUse[];
  encoding: ColorEncoding;
  alpha: "opaque" | "straight" | "premultiplied" | "none";
}
interface TextureAsset {
  role: "baseColor" | "emissive" | "normal" | "mask" | "environment" | "data";
  encoding: ColorEncoding;
  alpha: ViewAttachment["alpha"];
}
interface ResourceCounts {
  created: number;
  released: number;
  live: number;
  peak: number;
  estimatedBytes: number;
}
interface ViewCost {
  view: { world: "game" | "presentation"; entity: EntityId; seat: number; destination?: number };
  hdr: boolean;
  physicalWidth: number;
  physicalHeight: number;
  samples: number;
  passes: number;
  draws: number;
  instances: number;
  triangles?: number;
  resolves: number;
  opaqueCopies: number;
  intermediateBytes: number;
  reasons: readonly string[];
}
interface RenderResources {
  deviceGeneration: number;
  targets: ResourceCounts;
  framebuffers: ResourceCounts;
  materials: ResourceCounts;
  skeletons: ResourceCounts;
  textures: ResourceCounts;
  buffers: ResourceCounts;
  views: readonly ViewCost[];
}
interface ResidencyPolicy {
  maxDormantActors: number;
  maxDormantBytes: number;
  idleFrames: number;
  maxLoads: number;
  uploadBytesPerFrame: number;
}
type ActorState = "loading" | "resident" | "dormant" | "evicted" | "released";
interface BatchStats {
  key: string;
  capacity: number;
  instances: number;
  draws: number;
  reallocations: number;
  uploadedBytes: number;
  fallback?: string;
}
```

Expose the policy through spatial renderer configuration and batch statistics alongside existing spatial view diagnostics. Keep unavailable GPU-resident submission counts explicitly unavailable where the backend cannot observe them. Maintain physical resource identity separately from public camera references.

### Use graph lifetime and device completion

Trace draw, post, publication, sample and refresh with allocation site, owner, readers and generation. Cull unused destinations and validate producer order, feedback and cycles before scheduling, retaining the existing same-destination drawable exclusion. Pool by device generation, complete attachment descriptor, resolution, filtering and mip levels. Alias only disjoint live ranges. Key WebGL2 framebuffer reuse by actual attachment identities, generation, faces, layers, mips and sample counts. Matching dimensions alone allow the wrong image. Browser WebGPU applies the same lifetime to texture views.

Move each version through `free → writing → published → retired → free` or disposal. Retain the published picture for skipped `everyFrames` updates, pending picks and submitted reads. Reuse backing only after conflicting reads retire and a failed write can be handled safely. Otherwise obtain a free version. Publish only complete writes. Roll back unfinished allocations, retain a valid earlier version where available and signal unavailability otherwise. Retire via backend completion without a synchronous GPU wait. Invalidate all old-generation reads on device loss, recreate the latest complete descriptions and refresh held targets once. Restore viewport, scissor, depth, blend, winding and clear state at every renderer handoff.

Share a compatible same-device color texture, preserving independent sampler state. Cache necessary trim, rotation, orientation or premultiplication conversion by source revision, region and role in eight-bit storage. Reuse conversion scratch. Decode color and emissive once, preserve raw masks, normals and depth, and tag published display textures with premultiplied sRGB. Keep HDR environment prefilter charges separate. A 4096-square RGBA8 base is 64 MiB. Report mips, depth, resolve, samples, older in-flight versions and temporary storage independently.

### Retain actors and instance capacity

Key actors by World instance, full ID, model revision, selected scene and device generation. Invalidate abandoned timeline work on restore. Union all active camera and shadow demands before dormancy. Stop hidden submission, skin uploads and view-only sampling. Preserve the logical animation clock and binding. Under pressure evict only unreferenced dormant entries by last use and full ID with a stable World tie break. Free private skeletons and retain shared geometry and materials through their last reader. Source replacement, destruction and device retirement release the corresponding generation. Low-tier starting limits are 64 dormant actors, 8 MiB, 120 idle frames, two loads and 2 MiB uploaded per frame. Stage large assets while loading.

Group per view and pass by primitive, layer, shader variant, material layout, texture and sampler, depth, blending, face and shadow state. Use instance columns for supported variable parameters and retain full pick IDs. Group opaque and masked draws freely when compatible. Globally order transparent draws by view depth and stable identity before combining adjacent compatible runs, including additive draws. Record individual fallback for incompatible skinning, shear, reflected winding or multipass surfaces. Grow to the next power of two. Allow shrinking only after 120 consecutive frames at or below half capacity. Bound idle materials by bytes and age.

## Risks / Trade-offs

Retaining too much can hide leaks. Compare steady churn with post-disposal baselines, use device evidence for warmed targets and keep render work presentation-only. Web, WeChat and Douyin use WebGL2. Browser WebGPU is opt-in. Custom fragment shaders begin with `precision highp float;` immediately after any version directive. Headless inspection requires no device. Effect owns device and load scopes during `buildApp`, with synchronous draws and zero simulation writes.

## Migration Plan

Replace proven per-refresh allocations, premature disposal of referenced versions, visibility-driven teardown and exact-count instance churn in the existing backend. Retire corresponding Frostline visual pools after bound placements and visibility parity are proven with change 02. Keep gameplay visibility and collision policy in the game. Validate existing planar composition, mixed views and Eggsplode's affected shared target path. Revert graph descriptors, backend and consuming diagnostics together to the previous matched generation after draining leases. Recreate resources from the accepted asset revision.
