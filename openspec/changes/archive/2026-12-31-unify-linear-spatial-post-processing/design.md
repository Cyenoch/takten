# Design

## Context

P0 #05 · B1–B2 · REQ-004, REQ-005, BUG-002, BUG-005, PERF-005. Shared checks cover BUG-001 and BUG-004 with #04. PAIN-006 and PERF-008 cover the layout and writer used here, with wider hot-path adoption in #16.

The spatial device currently calls `transfer.encode` in `packages/backends/render-pixi/src/three/device.ts` before `src/post.ts` selects an interpretation from the quality profile. Once a bright pixel is clamped the next pass cannot recover it. `packages/render/src/post.ts` also resolves custom parameters against a camera with one `PostShader`. The existing graph already tracks readers and alias lifetimes.

## Goals / Non-Goals

Expose exactly one color transform per view, with enough information to reconstruct the actual visible surface. Reuse #04's device generation, lease, framebuffer and texture accounting. This change owns the post path and its writer. #06 supplies the lit program variant and #16 extends adoption of hot uniforms.

## Decisions

### Ownership and public contracts

`@takten/render` owns `PostShader`, `RenderTarget2D`, program metadata, layouts, graph planning and `RenderFrameDiagnostic`. `@takten/graphics3d` supplies `Environment3D`. `@takten/build` extends `compileProjectShaders` in `packages/tools/build/src/shaders/project.ts`. `@takten/render-pixi` executes on the shared Three.js 0.188.0 and PixiJS 8.23.0 device. The existing graph preserves held targets and last-reader lifetimes across both renderers. A separate post chain would have to infer them again.

Merge these fields into the existing component schemas and the rendered branch of `app.get(Render).spatial`. Names ending in `Delta` describe edits. Keep `PostShader.params` for inline values. `WorldRef` from core identifies `{ world: "game" | "presentation", entity: EntityId }`. Render's `ViewRef` adds `seat: number` and optional numeric texture `destination`. Resolve full IDs against the owning App, World instance and timeline.

```ts
export const PostShaderFields = {
  camera: eid(),
  stage: enumField(["scene", "display"], "scene"),
  order: i32(60),
  shader: u32(0),
  map: u32(0),
  enabled: bool(true),
  minQuality: u8(0),
  scale: f32(1),
};
export interface PostSource {
  stage: "scene" | "display";
  reads: readonly ("color" | "depth" | "inverseViewProjection")[];
}
export type PostProgram<U extends Uniforms> = ShaderDef<U> & {
  post: PostSource;
  sourceFile: string;
  wgsl: string;
};
export interface UniformWriter<U extends Uniforms> {
  set<K extends keyof U & string>(name: K, value: UniformValue<U[K]>): void;
  commit(): void;
  release(): void;
}
export interface SpatialRenderDelta {
  bindUniforms<U extends Uniforms>(owner: WorldRef, shader: ShaderDef<U>): UniformWriter<U>;
  resolution(camera: ViewRef, policy: ResolutionPolicy): void;
}
export type ResolutionPolicy =
  | { mode: "fixed"; scale: number; maxDpr: number; maxPixels: number }
  | {
      mode: "adaptive";
      minScale: number;
      maxScale: number;
      maxDpr: number;
      maxPixels: number;
      targetMs: number;
    };
export interface RenderTarget2DDelta {
  samples: 1 | 2 | 4;
}
export interface DepthInput {
  valid: boolean;
  depth: number;
  world: Readonly<Vec3>;
}
```

Default target samples to one. #06 widens the writer's shader argument in place. Child entries require a same-World camera reference and membership in its subtree. A null reference resolves only on the camera. Use the entry as parameter owner. The source and component must agree on stage. Sort eligible entries within stage by order, stable part identity and full ID, retaining declared built-in tie order. Prune idle or unread stages. Fuse only equal-resolution point operations without neighborhood reads or intermediate consumers.

### Follow the image to publication

1. Resolve ordered targets before their consumers. Keep viewport, scissor, clear, layers and history local. Reject cyclic or undefined dependencies. A frozen portrait and its pick retain the last successful lease. Restore state at every renderer handoff.
2. Decode color and emissive maps once. Preserve numeric normals, masks and depth. Carry linear-sRGB premultiplied RGB and linear coverage through opaque, local and transparent work. Only freeze completed opaque color before the first reader. Unbind depth for sampling or supply one readable copy keyed by generation, destination, view, stage, frame and size.
3. Feed the linear attachment directly to scene passes, then Bloom threshold and blur. Use RGBA16F on high only after render, filter and blend qualification. Linear RGBA8 clips above one. Report `hdrUnavailable` and require an authored alternate threshold or layer for HDR-dependent effects, failing mandatory HDR at build or device selection. Apply camera exposure and neutral or ACES mapping once. Reject a second mapping in `ColorAdjust`.
4. Run display-linear operations, then unassociate, transfer RGB to sRGB and reassociate, returning zero for zero coverage. Fuse transfer into the last eligible writer even with no custom effect. Dither before low-precision output quantization. Publish premultiplied sRGB with metadata. Decode that association in reverse when sampling a display target back into a linear view. Respect existing planar source encoding and screen UI compositing.

### Compile and bind once

Managed `.shader.wgsl` entries expose `source(uv)` in stage space, `sceneDepth(uv)` in [0,1] and `worldPosition(uv)` as `DepthInput`. Reflect reachable reads, shared std140/WGSL offsets, limits and source mappings into both variants. Reject planar depth, incomplete entries, feedback and layout overflow with source coordinates. Use the drawn subviewport and orientation. For top-left UV use x = 2u − 1, y = 1 − 2v. Undo reversed depth per metadata, use z = 2d − 1 for GL or d for WebGPU, multiply by the actual inverse view-projection matrix and divide by w. Clear samples, missing geometry and near-zero w are invalid.

At bind validate owner, shader revision, types, slots and block size. Use the existing `setUniforms` and `GlobalShaderParams` layouts with reusable typed storage. Coalesce dirty ranges and publish atomically at commit. Idle commits upload zero bytes. Release, entity removal, shader replacement, timeline or device replacement invalidate the writer. Validate layouts offline without a GPU.

### Budget physical pixels independently

For logical w by h use `min(canvasDpr, maxDpr, sqrt(maxPixels / (w * h))) * scale`. Clamp scale to the configured interval within (0,1], round dimensions down to valid sizes of at least one pixel and respect device edges. Default low, medium and high caps are respectively 1, 1.5 and 2 DPR and 1.0, 2.1 and 4.2 million pixels. Post entries multiply the resulting size by their own scale. Named targets use their fixed physical size. UI uses the real canvas ratio.

Adaptive mode lowers scale by 1/16 after eight consecutive samples above 110% of target and raises it by 1/16 after 60 below 80%. Reset streaks after adjustment and cool down for 30 frames. Exclude warmup, paused, unfocused and background frames. Use completed GPU timings or label the CPU render proxy. Select the largest supported sample count at or below the request within memory limits. Resolve color once before sampling. Require matching depth coverage, a declared single-sample depth prepass or a downgrade to one sample. Report actual pixels, samples, resolves, copies, peak bytes and reasons through #04.

### Execution boundary

Web, WeChat and Douyin use WebGL2. Opt-in browser WebGPU uses the same graph and explicit depth route. Generated fragments start with `precision highp float;` at byte zero or immediately after `#version 300 es` and its newline. Build and headless inspection stay device-free. Acquire resources inside the `buildApp` Effect scope. Frame work is synchronous and reads committed state only. On restore drop stale histories and republish the current sample. Adaptive decisions never enter simulation or replay hashes.

## Risks / Trade-offs

Low-end quantization is most visible near black. Compare encoded values with a half-step linear bound there and ordinary 3/255 tolerance elsewhere. A failed preparation releases unpublished leases and retains the previous complete output or reports unavailability.

## Migration Plan

**Subtraction ledger.** Replace the early spatial encode and quality-based reinterpretation with the final graph writer. Replace camera-only custom lookup and per-frame parameter packing with entry bindings. Exercise world-space depth reconstruction and a single output transfer with the split-view roof and highlight fixtures. Keep planar effects on their declared transfer contract. #06 retires the aperture camera.

Version authoring entries, migrate camera documents and post sources in one command transaction, regenerate shader exports, fixtures and docs, and run the renderer, editor, CLI and MCP audit paths. Verify shared planar effects with the post-effect fixtures and Afterglow. Revert at the last #04-compatible generation by restoring renderer, source documents, compiled programs, target descriptors and any affected checkpoint baselines together.
