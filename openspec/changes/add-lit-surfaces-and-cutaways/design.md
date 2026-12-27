# Design

## Context

P0 #06 · B3–B4 · REQ-001, REQ-002, REQ-003, PERF-004, PERF-005. Shared ownership covers PAIN-006 for material binding and BUG-003 and PERF-007 for retained actors.

`packages/features/graphics3d/src/components.ts` defines `Surface3D` as a full material. `packages/render/src/contract.ts` also allows a rendered-only shader override. Frostline binds crust this way and uses another camera for roof removal. A second picture cannot supply the main view's surviving depth or pick coverage.

## Goals / Non-Goals

Represent author intent directly on entities and reuse #04's resources and #05's linear graph. This change owns coverage and ordering within each view. The game chooses marked groups, points of interest and tactical visibility. Asset streaming and LOD policy stay with #16.

## Decisions

### Owners and public contract

`@takten/graphics3d` owns the components and their authoring metadata. `@takten/render` owns shader descriptors, shared blend values and the rendered `SpatialRender` methods. `@takten/build` reflects managed surface entries with `compileProjectShaders`. `@takten/render-pixi` implements them in the existing per-view preparation, instancing and pick passes. `@takten/animation/vfx` and `ParticleMaterial3D` consume the common blend contract.

Merge `Surface3DDelta` into `Surface3D` and `CutawayRenderDelta` into `app.get(Render).spatial` after narrowing to `kind: "rendered"`. Use the same #05 `bindUniforms<U>(owner: WorldRef, shader: ShaderDef<U> | SurfaceProgram<U>): UniformWriter<U>`. Render owns `VisualPoint`, a union of `{ kind: "point", position: Readonly<Vec3> }` and `{ kind: "entity", source: WorldRef, socket?: string, offset?: Readonly<Vec3> }`. Resolve it against displayed transforms and socket samples. `ViewRef` selects the camera's World, full entity ID, seat and optional texture destination.

```ts
export type BlendName = "normal" | "add" | "multiply" | "screen" | "erase" | "subtract";
export const Surface3DDelta = {
  uvScaleX: f32(1),
  uvScaleY: f32(1),
  uvOffsetX: f32(),
  uvOffsetY: f32(),
  wrapU: enumField(["clamp", "repeat", "mirror"]),
  wrapV: enumField(["clamp", "repeat", "mirror"]),
  blend: u8(0),
  sourceAlpha: enumField(["straight", "premultiplied"]),
  polygonOffsetFactor: f32(),
  polygonOffsetUnits: f32(),
  shader: u32(0),
};
export const SurfaceOverride3D = defineComponent(
  "SurfaceOverride3D",
  {
    slot: shortString(64),
    fields: u16(0),
    tint: u32(0xffffff),
    opacity: f32(1),
    roughness: f32(1),
    metalness: f32(0),
    emission: f32(1),
    cutoff: f32(0.5),
  },
  { storage: "sparse", capacity: 256 },
);
export type SurfaceProgram<U extends Uniforms> = {
  name: string;
  sourceFile: string;
  sourceHash: string;
  uniforms: U;
  lighting: "unlit" | "pbr";
  reads: readonly ("map" | "normal" | "opaqueColor" | "depth")[];
  fragment: string;
  wgsl: string;
};
export interface SurfaceSample {
  baseColor: Vec3;
  opacity: number;
  normal: Vec3;
  roughness: number;
  metalness: number;
  emissive: Vec3;
}
export const Decal3D = defineComponent("Decal3D", {
  texture: u32(),
  width: f32(1),
  height: f32(1),
  depth: f32(0.25),
  receiverMask: u32(0xffffffff),
  normalCos: f32(0.2),
  order: i32(),
  tint: u32(0xffffff),
  opacity: f32(1),
  blend: u8(0),
});
export const Cutaway3D = defineComponent("Cutaway3D", {
  group: u32(1),
  mode: enumField(["dither", "clip", "stencil"]),
  feather: f32(0.1),
  minCoverage: f32(0),
  shadow: enumField(["keep", "match"]),
});
export interface CutawayFocus {
  at: VisualPoint;
  groups: number;
  radiusPixels: number;
  fadeSeconds: number;
}
export interface CutawayRenderDelta {
  setCutaway(view: ViewRef, ...foci: (CutawayFocus | undefined)[]): void;
}
export interface BlendDelta {
  blend?: BlendName;
  sourceAlpha?: "straight" | "premultiplied";
}
```

### Resolve one surface per slot

Resolve the imported material or full component first. A sparse override follows slot resolution. An empty slot affects all eligible slots and a named slot must match exactly. Bits 0 through 5 select tint, opacity, roughness, metalness, emission and cutoff. Tint, opacity and emission multiply inherited values. Other selected values replace them. Preserve all unspecified textures, UVs, morphs, normals and skinning. A queue change requires explicit alpha mode. Keep variable tint, fade and cutoff in instance attributes.

Apply UV scale and offset before sampling with the declared axis wraps. Preserve derivatives and isolate rotated atlas entries and their mips. A lit entry writes linear base color, opacity, normalized tangent-space normal, roughness and metalness, with scalar material fractions in [0,1] and nonnegative emission. Ordinary lighting, shadows, fog and exposure follow. Restrict opaque color reads to the frozen stage. Reject self-reads. Select authored simplified variants for constrained targets or name the violated sampler or variant budget.

### Project decals and cut one view

Reconstruct receiver positions from opaque depth. Transform into the decal box, project along local −Z, test layer, receiver mask, extents and facing cosine, then derive UVs. Apply decals by order and stable identity to surface channels before shading. A forward profile must explicitly select a lit overlay or clipped geometry with acceptable channel semantics. Bias affects depth comparison only. Use a bounded expiring pool of footprint instances sharing texture and parameter storage.

Replace all foci for one view in one call. Ignore absent entries and clear the view when none remain. Accept nonzero signed or unsigned 32-bit integers and store their unsigned bit patterns. Reject invalid or overlapping group masks before replacing the previous set. Track fade progress by mask so reordering or losing one focus leaves every other fade intact. Project each focus once per view. Check surface membership against every submitted mask before merging instances, including masks whose focus is behind the camera. Only projected foci need separate coverage. Report ambiguous membership before drawing.

For marked meshes intersecting the requested groups, reject bounds outside the focus circle, then compare focus and fragment depth in that view. Clip only foreground fragments inside the radius. Evaluate feather and minimum coverage using presentation seconds, a hard test, a stable screen threshold or a stencil with an explicit dither alternative. Store a single coverage sample for depth prepass, color and displayed picks. A removed fragment exposes the next object. Held targets retain that sample. Keep intact shadows by default. For `match` evaluate the same focus cut in the shadow pass and isolate incompatible view parameters. Restore coverage on missing or behind-eye focus, scene replacement or explicit clearing.

### Preserve transparent order and coverage

Use `BlendMode` values 0 through 5 from `packages/render/src/material.ts`. Normalize straight and premultiplied sources to linear premultiplied RGB S and coverage a. For destination D and coverage b use the following equations.

| Mode     | RGB                   | Coverage   |
| -------- | --------------------- | ---------- |
| normal   | S + D(1−a)            | a + b(1−a) |
| add      | S + D                 | a + b(1−a) |
| multiply | S·D + S(1−b) + D(1−a) | a + b(1−a) |
| screen   | S + D − S·D           | a + b(1−a) |
| erase    | D(1−a)                | b(1−a)     |
| subtract | max(D−S, 0)           | a + b(1−a) |

Plan a readable destination version for equations the target cannot express directly, or fail that combination. Keep erase local to the view. Mask writes depth at cutoff. Transparent objects test depth without writing. Sort them back to front with stable ID ties before merging adjacent compatible spans, including additive draws. Bucket opaque and mask work by primitive, variant, static layout, sampler, depth, blend, facing and shadow state. Use #04's retained Three.js 0.188.0 `InstancedMesh` storage, preserving full pick IDs and recording individual submissions for incompatible skinning, shear, winding and two-sided passes.

### Execution and lifetime

Web, WeChat and Douyin use WebGL2 with `precision highp float;` first or directly after the GLSL version line. Browser WebGPU is opt-in. Headless audits validate bindings, limits and stage reads offline. Create device state in the `buildApp` Effect scope. Synchronous frame code reads committed state and writes presentation data only. Key overrides by World instance, full identity, model and device generation. Restore invalidates focus interpolation, pending picks and obsolete writers. Release resources after the last consumer. Coverage and quality never affect simulation hashes.

## Risks / Trade-offs

Transparent overlap can split batches. Preserve reference pixels and explain each split in diagnostics. Material replacement during a held target needs the old generation through its last reader. Version the binding with the published image.

## Migration Plan

**Subtraction ledger.** Migrate `examples/frostline/src/outpost.ts`, `examples/vfx/src/shield.ts` and `casts.ts`, effect bindings, preview providers and `packages/backends/render-pixi/pixels` to component shader handles, map, clock and writer bindings. Remove `setMaterial` and `clearMaterial` and their override tables after that conversion. Replace the auxiliary camera, aperture disc and repeated alpha material changes in `cutaway.ts` with tagged roofs and canopies. Use decals for suitable footprints while keeping gameplay and weather policy local.

Version and migrate the authoring registry, model and scene references, tools, shaders, generated declarations and fixtures atomically. Check shared blend consumers in planar games. Roll back to the #05 generation with its matching programs, documents, backend and game callers if any depth, pick or compositing reference fails.
