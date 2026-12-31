# Design

## Context

P0 #09 · E1 · REQ-020, REQ-003, PAIN-005. PERF-004 applies to transparent batch ordering.

`packages/render/src/quality.ts` defines a low limit of 32 drawables. `packages/features/animation/src/vfx/spatial.ts` debits rigid copies and `packages/backends/render-pixi/src/three/particleOutputs.ts` spends the remainder against batches or individual copies. The units change with the submitting path. Two groups of 25 simple instances expose the mismatch.

## Goals / Non-Goals

Give common spatial bursts and continuous sources a short authoring path with the same sampling and admission rules as full programs. Use the existing program compiler for complex surface, field, volume, branching and multi-output work. Keep authoritative collisions in the game and physics systems.

## Decisions

### Public authoring and playback

`@takten/particles` owns `defineEffect3D`, the sparse presentation emitter, attribute generation, clocks, contacts and `app.get(Particles).burst3D`. `@takten/animation/vfx` owns composition, anchors, cues and overrides. `@takten/graphics3d` binds rows to spatial output. `@takten/render` owns shared quality limits and `@takten/render-pixi` records submissions. `@takten/build` checks and packages the selected executable profile. Merge `ParticleEffects3DDelta` into `ParticlesApi`.

Use #06's `BlendDelta` fields and `VisualPoint`. The common override is the particles-owned projection `Pick<BurstOptions, "sizeScale" | "speedScale" | "countScale" | "tint">`. Export that definition to VFX so the dependency continues from animation to particles. The particle contract must remain usable without the animation implementation.

```ts
export type CurveKeys = readonly (readonly [age: number, value: number])[];
export type ParticleVisual3D = BlendDelta &
  (
    | { kind: "billboard" | "plane"; texture: string }
    | { kind: "mesh"; model: string; slot?: string; lit: boolean }
    | { kind: "beam"; width: number; endAttribute: string; texture?: string }
    | { kind: "ribbon"; width: number; length: number; edgeAttribute: string; texture?: string }
  );
export type GroundMotion3D =
  | { kind: "none" }
  | { kind: "plane"; normal: Vec3; offset: number; restitution: number; friction: number }
  | { kind: "query"; radius: number; layers: number; restitution: number; friction: number };
export interface Effect3DRecipe {
  space: "spatial";
  seed: number;
  maximum: number;
  spawn: { kind: "burst"; count: number } | { kind: "rate"; perSecond: number };
  shape:
    | { kind: "point" }
    | { kind: "cone"; direction: Vec3; halfAngle: number }
    | { kind: "sphere"; radius: number };
  lifetime: readonly [number, number];
  speed: readonly [number, number];
  gravity: Vec3;
  drag: number;
  ground: GroundMotion3D;
  size: CurveKeys;
  opacity: CurveKeys;
  tint: number;
  outputs: readonly ParticleVisual3D[];
  priority: "impact" | "secondary" | "ambient";
}
export const ParticleEmitter3D = defineComponent(
  "ParticleEmitter3D",
  {
    effect: u32(),
    active: bool(true),
    seed: u32(),
    rateScale: f32(1),
    space: enumField(["world", "local"]),
    clock: enumField(["scaled", "real"]),
  },
  { storage: "sparse", capacity: 128 },
);
export declare function defineEffect3D(recipe: Effect3DRecipe): ParticleProgram;
export interface EffectAdmission {
  requested: number;
  admitted: number;
  culled: number;
  dropped: number;
  batches: number;
  draws: number;
  triangles: number;
  lights: number;
  trailPoints: number;
  work: number;
  bytes: number;
  reason?: string;
}
export interface ParticleEffects3DDelta {
  burst3D(
    handle: number,
    origin: VisualPoint,
    seed: number,
    overrides?: VfxOverride,
  ): { cancel(): void; readonly cost: EffectAdmission };
}
```

### Lower recipes to the existing program

Feed typed recipes, editor sources and composition references through `defineEffect3D → compileParticleProgram → bindParticleProgram → bindParticles3D`. Keep the output mapping in the compiled program's renderer bindings. Resolve logical texture, model and slot references in the same asset closure. Add missing range or output metadata to the existing typed stages, preserving full program inputs. Map plane to oriented quad and billboard to camera-facing quad. Bind lit or unlit rigid mesh primitives by model and slot. Validate beam endpoints and ribbon edges against initialized spatial vector attributes. Unsupported attribute generation names the exact field and requires a complete program.

Require positive integral capacity and bounded counts, a finite nonnegative rate, finite ordered speed (m/s) and positive lifetime (seconds) ranges, nonnegative sphere radius and drag, valid directions and plane normals, and cone half-angle in [0, π] radians. Size and opacity keys have strictly increasing normalized ages with linear interpolation. Opacity is in [0,1]. Reject malformed sources before allocating a play. Apply birth overrides at the existing burst boundary. A burst uses its supplied seed. A continuous emitter uses its bound seed with the recipe seed as the stable stream input. Sample by emitter identity and birth ordinal with visual RNG isolated from `world.rng`.

Run the existing program tick once per play. Respect local versus world space, scaled versus real clock, active state and rate scale. Apply gravity in m/s² and exponential drag per second, then advance to the earliest plane crossing or read-only #07 sweep. Apply restitution along the normal and friction along the tangent, integrate the remaining interval under the declared work bound, and emit contact then death in traversal order. Charge queries separately. Use tick-specific history or an authored offline alternative for replay. Missing required history yields a located failure. Never apply an impulse to simulation bodies.

### Admit and report the actual work

Replace `effectLimits.drawables` with distinct live instance and batch limits. Low, medium and high allow 256, 512 and 1,024 copies and respectively 32, 64 and 128 compatible batches. Keep the other tier limits in `quality.ts`. Low allows 16,384 triangles, two lights, 16,384 trail points, two scene captures, 8 MiB of programs and 262,144 work units per tick. Preserve separate field storage and bounded history. Each controlled play continues to account for its own history.

Reserve existing live occupancy once. Order competing births by impact, secondary, ambient, then playback, layer and ordinal. Redistribute an admitted simultaneous ring evenly over its full angle. Count rows once for shared outputs and account for each output's real primitive, light, strip, capture and byte costs. Plan compatible batches after view-local order and culling using #06. A split transparent span charges another batch. Record actual draws and submitted triangles per view, attributing shared draws once. Keep live, culled and rejected counts distinct. For a birth cohort, requested equals admitted plus dropped. Culling hides an admitted row in a view without refunding its live slot. Report the limiting resource and layer, and distinguish estimates from missing GPU timing. Release once on cancellation, expiry, owner loss or scope disposal.

### Execution and recovery

Web, WeChat and Douyin use WebGL2 with preallocated CPU columns and instanced output. Start each GLSL fragment with `precision highp float;` first or immediately after the version line. Browser WebGPU may select an existing qualified resident plan. Required interactions survive every declared fallback. Headless checks validate references, profile bounds and history without opening a device. Keep device creation in the `buildApp` Effect scope and ticks and draws synchronous. Restore invalidates obsolete plays and resumes from valid recorded samples. Device loss rebinds the current sample, with no new random draws, duplicated cues or changes to simulation hashes.

## Risks / Trade-offs

A batch estimate made before sorting can undercount transparent runs. Reconcile the actual per-view plan against available capacity before submission. A cheaper representation can lose interaction. Reject a profile missing a required contact or live endpoint.

## Migration Plan

**Subtraction ledger.** Replace drawable-based reservations in `RenderApi.effectUsage`, VFX admission, `drawableShare` consumers, backend output, previews and reports with the shared units. Retire duplicate burst pools and copy-count preclamps in migrated sources. Preserve the existing full program, history, volume and compute routes. Rebuild typed recipes, profile data, fixture expectations and diagnostics together.

Drive the new 25 + 25 encounter in a dedicated standalone 3D emitter example. Exercise the six actions in the renderer’s `pixels/fixtures/encounter` through the normal playback path. Compare the simultaneous fire and lightning layers against their isolated samples and compare event counts with headless playback. Keep accepted assets until the new generation passes target builds, replay and reset. Revert to the #04/#06-compatible profile, compiler, renderer and example data as a unit if costs or observable playback diverge.
