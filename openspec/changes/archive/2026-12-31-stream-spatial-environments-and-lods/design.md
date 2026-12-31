# Design

## Context

P1 #16 extends B2, B4 and B5 (REQ-006, REQ-007, REQ-008, REQ-009 and PERF-008). Four existing behaviors determine the design.

- `packages/assets/src/model3d.ts` exposes `bounds: null`. A missing bound cannot justify rejecting geometry.
- `packages/scene/src/loading.ts` collects scene dependencies eagerly. `byPath` in `packages/assets/src/registry.ts` starts a load. Its ordinary `retain` follows replacements, and `advance` validates and swaps individual values. A deferred level needs explicit admission and a reader of an earlier picture needs that exact generation.
- `packages/backends/render-pixi/src/backend.ts` and `src/three/frame.ts` prepare current views. With no spatial views, that path can finish without exercising any spatial draw. `packages/tools/build/src/runtime/loadFiles.ts` also permits ordinary optional load failures.
- `packages/backends/audio-webaudio/src/effects.ts` can trim a decoded buffer while its sound handle remains loaded. `packages/features/audio/src/sounds.ts` keeps alternate clip selection and variation history in the mixer.

## Goals / Non-Goals

Support simultaneous close and distant views whose combined exact geometry exceeds the selected resident budget. Keep a complete base available, refine independently and expose which work was actually prepared. Only presentation data streams. Existing simulation assets, fixed-step systems, physical geometry, navigation, authoritative queries and replay compatibility follow their own plans. Camera paths, thresholds, prefetch hints and the choice of required sets belong to the project.

## Decisions

### Extend the existing owners

| Owner                                          | Responsibility and interface                                                                                                                                                                                                               |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@takten/scene` and `@takten/commands`         | Resolve and edit spatial declarations through #02 `compile-scene-presentation-bindings`. Preserve its stable parts, visits and ownership.                                                                                                  |
| `@takten/build` and `@takten/media`            | Derive the index, terrain, dependency groups, target variants and typed references from a single snapshot. Use the existing importers and package reports.                                                                                 |
| `@takten/assets`                               | Admit and cancel work, retain exact versions, enforce shared limits and publish complete generations.                                                                                                                                      |
| `@takten/camera` and `@takten/render`          | Resolve the local range and final lens, publish views and rays, plan passes and collect frame diagnostics.                                                                                                                                 |
| `@takten/graphics3d` and `@takten/render-pixi` | Define visual components and select geometry, zones and lighting. The backend executes on the shared device using #04 `retain-spatial-view-resources`, #05 `unify-linear-spatial-post-processing` and #06 `add-lit-surfaces-and-cutaways`. |
| `@takten/particles` and `@takten/audio`        | Supply the selected #09 `compile-spatial-emitter-recipes` programs and sound pool members. Their existing providers own executable resources and output lifetimes.                                                                         |

Use the installed renderer's instanced geometry and frustum tests. Its distance selector writes child visibility (`three@0.188.0/src/objects/LOD.js`, `update`), which cannot represent simultaneous color, shadow and held selections. The `@loaders.gl/tiles-3d` traversal offers screen error and a soft byte target with overflow (v5.0.11, `docs/modules/tiles-3d/api-reference/tileset-3d.md`, lines 122–134). It would require a second owner for reservations across scene bindings, held picks, sound buffers and submitted device work. Effect 4.2.0 `ScopedCache` evicts by entry capacity and expiry (`node_modules/effect/src/ScopedCache.ts`). Extend the existing asset registry and retained graph with byte reservations and version pins so each dependency has one loader and one retry policy.

### Compile stable chunks and exact surfaces

Register presentation-only `VisibilityRange3D`, `Terrain3D`, `Fog3D` and `Sky3D` through graphics authoring. Resolve authored chunk IDs, memberships, stream groups, convex interior volumes, boundary surfaces and planar convex opening polygons by stable occurrence and part. An opening joins two distinct zones or a zone and the exterior. Validate finite geometry, winding, containment on the shared boundary, unique IDs and references before accepting edits. Resolve defaults, prefab overrides and layer names once. Keep derived bounds and groups out of source documents.

Key a static chunk by layout, resolved occurrence path and authored chunk ID. Sort members by resolved part and imported instance index. Union the eight transformed corners of each level's local box, including displacement envelopes and seam strips. Derive bounds from validated geometry under the full affine basis. Use one owner for a spanning occurrence and deduplicate query hits. Refit moved parts and affected ancestors before selection even if marked static. Unknown or unbounded deformation takes the conservative individual path. Candidate groups carry primitive, slot, layer and sampling compatibility, with final grouping after selection.

Retain ranged model placements in the presentation World. Check the current entity generation, visible layers, range columns, propagated affine matrix, shadow flags, resource generation and device residency on each display pass. Reuse an unchanged placement only when its material and pose are independent of a live override or driver. A pose provider can enumerate all potential contributors, including actors, pending drivers and broken attachments, from its existing World queries. Sample every model for a provider without that guarantee. Rebuild affected chunk bounds and reach when membership, order or a placement changes. Keep dependency reads in encounter order even for offscreen draws.

Use ECS membership for eligibility and compare the live numeric columns with their previous values by slot. A direct column write can change any of these inputs between passes. Validate the full entity handle and decoded scene selector before reusing a slot. Invalidate a changed placement before preparing replacements so a failed sample cannot hide a later edit. Check shared model residency by loaded generation and keep per-instance skeleton ownership. Determine edge shadow attachment layout from all assigned layers before filtering or culling.

For a retained model made entirely of batchable rigid opaque parts, prepare each part's world sphere and instance matrix on its first color-only selection. The placement owns these values. Recheck every part against the current frustum and refresh the batch key when the effective cutaway mark changes, including changes to projector receivers. Keep the original part order. Evaluate casters, finer meshes, deformed parts and mixed hierarchies through normal per-view selection. Compare instance data at its actual batch offset to preserve upload ranges when cameras reorder the visible set.

For each camera, the distance to a chunk's union box bounds the nearest member distance from below. Reject the whole chunk only when color is impossible for every member and all eligible casters are out of reach. Use the largest color distance and the largest caster distance separately. Color includes its endpoint, shadow reach excludes its endpoint and zero on a member means unlimited reach. The camera's receiver fade does not constrain offscreen caster positions.

`Model3D.source` identifies the exact level. `VisibilityRange3D` supplies near and far distances in meters (zero far disables that cutoff), a separate caster fade interval, a stream group, a level set and fractional hysteresis. The set names successively cheaper authored meshes, optional shadow meshes, nondecreasing geometric deviation in meters, increasing minimum distances, a pixel tolerance and minimum residence in successful refreshes. Preserve pivots, required openings, slot mappings, coverage and pose bindings. Default to the exact mesh. Reject incompatible declarations, nonfinite or negative distances and errors, nonpositive tolerances, reversed ranges and fractional frame counts.

Store successful distance and slot checks in the project bake cache. Each entry covers a selected scene and tolerance, both converted descriptors and their named resource bytes, and the loaded verifier and Three version. Placements share the result. A failure reports the current placement and never publishes a cache entry. Decode geometry only on misses.

Check error in both directions against the exact surface. For example, bounding the distances of all three corners of a triangle to one opposing triangle bounds the entire patch by convexity. Subdivide uncertain patches within the build work limit or require a certified wider bound. Include stitched edges in the check. Protect named openings independently of geometric tolerance. Never feed a display level back to exact export, collision, navigation or surface sampling.

Index the original transformed triangles of each material slot with the Three.js octree during certification. Query a patch expanded by the authored tolerance before running the distance tests. Limit subdivision of the index because large floors can overlap many cells. Keep the exact two-way test and split uncertain patches even when every corner is close to a different triangle.

For `Terrain3D` reuse the centered heightfield topology in `packages/tools/build/src/collisionSurface.ts`. Quantize once, index `i = x * (rows + 1) + z` and split each cell between `i + 1` and `i + rows + 1`. Keep the full shared boundary row and normals derived from the same adjacent samples at every level. Triangulate the transition strip to that row including corners. Rebuild both sides of a changed boundary together. A visual-only project consumes the same surface format without the solver. Sample linear weight maps, normalize nonnegative weights, select layer one at zero sum and tile color and normal maps in world meters. Support two layers on the low profile and four on higher profiles, with explicit baked alternatives for excess layers.

### Resolve one view sample

Expose `horizonVisibility` to spatial shader code. Supply the active view's start depth and reciprocal fade span only to programs that read it. Evaluate the same smooth fade as the built-in horizon using the fragment's forward view depth. A zero reciprocal keeps unbounded views fully visible. A refractive surface can attenuate its premultiplied color and coverage together to reveal the already fogged opaque scene.

Add the following selection to `LocalCameraApi` and its presentation counterpart. The World comes from that API. Use the same seat and destination addressing as `orbit`. A null range restores the authored lens and environment values.

```ts
import type { EntityId } from "@takten/ecs";

export interface SpatialRange {
  readonly far: number;
  readonly horizonStart: number;
  readonly horizonEnd: number;
  readonly shadowFadeStart: number;
  readonly shadowDistance: number;
  readonly shadowStrength: number;
}

export interface LocalCameraDelta {
  setRange3D(
    camera: EntityId,
    range: SpatialRange | null,
    address?: { readonly seat?: number; readonly destination?: number | "canvas" },
  ): void;
}
```

Use finite forward depths with `0 < near < far`, `0 <= horizonStart < horizonEnd <= far`, `0 <= shadowFadeStart < shadowDistance <= far` and strength in [0,1]. Zero strength disables shadows. A reach ending before the near plane has no receivers. Validate the tuple atomically. Apply it to the destination lens before blending. Blend compatible ranges from the last displayed sample using the shot's weight and clock. Retarget from the last successful result. Cut on incompatible projection, World, seat or destination. Resolve the final protected eye and near plane with #10 camera motion before planning.

Publish the effective far value once in `View3D.projection`. Keep the other effective fields with that view sample. Use it for clip planes, range tests, inverse projection, shadow receivers, fog and `screenRay3D`. Forward depth is distinct from ray length. Divide clip depths by the ray's forward cosine, including off-axis samples. Use `onPresented` to commit range and detail history with the picture. Held and failed writes preserve the previous valid sample. Resizing or losing a destination invalidates the sample until refreshed. #10 records the last displayed ray, and its geometric notifications keep their frustum semantics.

### Choose geometry per view and pass

Sample displayed poses once in `app.frame`. Retain selection by World instance, full camera and occurrence IDs, visit, timeline, seat, destination and device generations, pass and source revision. Test the full bound against frustum, layers and authored visibility range. Use #05's actual world raster, excluding UI and post scales. Measure detail distance to the closest point of the world bound. Transform local deviation to a conservative world error `e` with an upper bound on the affine linear scale, including shear. Let `H` be raster height and `span` the vertical projection span at unit depth.

- Orthographic error is `H * e / span`.
- For perspective bound the projection over the error-expanded box. With nearest forward depth `z` and maximum lateral radius divided by `z` equal to `q`, use `H * e * sqrt(1 + q*q) / (span * z)`. Use the larger axis scale if raster rounding differs. Request exact detail when the box touches the near plane or contains the eye.
- Initially request the coarsest level satisfying both distance and error. Refine immediately on a violated limit. Coarsen only after minimum residence, with distance at least `minimum * (1 + h)` and error at most `tolerance * (1 - h)`. Use `0 <= h < 1`, default 0.1. Track thresholds against requested detail so late arrivals cannot drive oscillation. Retain outer-band demand within the configured idle and byte limits.

Use a complete compatible finer level, prior level or always-resident base while waiting. Expose any temporary tolerance excess with its cause. Group per pass by the selected geometry revision and #04 compatibility, preserving #06 global transparent order, winding, slot overrides and individual fallbacks. Carry the full source and displayed identity through compaction. A pick reads the published level, pose, instance mapping and cutaway coverage. Exact inspection explicitly acquires the source. Retire stale hits after replacement. Reset histories on teleport, reparent, new visit, rewind and device change.

### Traverse openings before rejecting interior draws

For each selected level, certify that opaque boundary geometry covers each zone face outside its declared openings. Use conservative coverage under the current layer mask, material, animation and #06 cutaway. A masked, moving, missing or clipped boundary that may expose more area opens that area for traversal. Unknown coverage admits the affected zone. A closed opening needs a present opaque seal. Reevaluate after any relevant change.

Start in every zone intersecting the eye or near-plane footprint, including exterior space when applicable. Traverse each two-way portal from its incident side. Clip its polygon against the incoming viewing volume and near plane, propagate the surviving window using perspective planes or parallel orthographic planes and union coverage across paths. Revisit a zone when the window grows. Suppress only fully covered windows. At ambiguous intersections or a traversal limit, admit all potentially reachable candidates and record the reason. Test straddling members against every touched space. Keep exterior surfaces visible through each exit. Light rejection requires its influence to be confined to excluded space. Never infer enclosure from height, distance, the first camera or unloaded contents.

### Select lighting, shadows and atmosphere

Extend `Light3D` with hemisphere ground color, depth bias, normal bias in meters, hard or 3×3 / 5×5 percentage-closer filtering, cascade count, split weight and texel alignment. Respect masks and `Environment3D.shadows`. Keep the existing low-tier default of disabled shadows (`src/three/lights.ts`). An explicitly qualified low profile permits one 1024-square cascade and four local lights. Medium permits two cascades and eight lights. High permits four cascades with up to sixteen local lights per screen and depth cluster. Rank by priority, projected contribution and stable identity. Count #09 lights within both their effect allowance and the shared lighting limit, attributing each allocation once.

Select visible receivers first. Sweep their bounds toward the light within its shadow volume and retain intersecting casters even outside the camera or an unvisited interior. Use light-projected texel error for independent shadow meshes and honor #06 keep or match coverage. Keep light-space `Light3D.shadowFar` separate from view reach. Split the receiver interval from near to `end = shadowDistance`. For a perspective split fraction `t`, interpolate between uniform depth and `near * (end / near)^t` by the authored split weight in [0,1]. Use uniform orthographic splits, a 5% overlap and a fixed extent per split during translation. Snap the light-space center to the effective texel pitch. Include filter margins.

Fade receiver attenuation by `shadowStrength * (1 - smoothstep(shadowFadeStart, shadowDistance, depth))`. A finite per-caster `shadowFar` applies a second smooth fade over its authored final distance band using the nearest point of its bound. Use stable coverage in the filtered shadow pass so a farther caster can contribute behind a fading one. Skip zero influence and disabled intervals before evaluation. Use separate pass lists for incompatible view settings.

Keep `Sky3D` image, yaw, intensity and fog choice separate from `Environment3D` lighting. For `Fog3D` integrate nonnegative density along the fragment ray. Distance mode uses constant density after start, height mode integrates from the eye and combined mode integrates height density after start. Height density is `density * exp(-falloff * (y - baseY))`. Use the continuous constant limit for horizontal rays and zero falloff. Handle zero density directly and saturate the integral at opaque extinction before exponential overflow. Mix by `1 - exp(-opticalDepth)`. With horizon fade, smoothly bring the result to the sampled sky or fog background across the declared forward-depth interval. Apply at each surface depth after lighting and before #05 scene effects, Bloom and exposure. Preserve premultiplied coverage, additive emission semantics and clear alpha. A transparent target without sky coverage keeps its empty pixels. Reuse #05 typed writers for atmosphere, cascade and terrain parameters with one dirty commit per view. No extra low-tier volume pass is needed.

### Admit demand and publish complete versions

The index contains dependency paths and byte bounds. Keep optional levels outside eager `sceneAssets` resolution, `playedByCode` and startup waits. Streamed presentation bindings resolve a selected model handle only after admission. Preserve ordinary scene preparation, standalone prefab loading and all `inSteps` dependencies. Pin a complete low-cost representation for every mandatory chunk before revealing the environment. A missing or oversized base fails preparation with its source and budget. A distant request can therefore become a close view before a single finer byte arrives.

Collect all refreshing view and shadow requests before spending budget. Union shared keys, including current preparation holds. Order mandatory coverage first, then required preparation, visible and shadow detail, then project hints and neighboring chunks. Use largest error excess then stable group ID for ties. Reuse #04's `maxLoads` and `uploadBytesPerFrame` across all groups, with explicit budgets for resident source bytes, device bytes and staging bytes. Keep #04 actor limits and mixer decode limits under their owners. Preflight the peak including old and new resources, pending loads, uploads, preparation scratch and retired readers. Charge each physical allocation once in its domain. Label estimated device costs and reject unbounded requests. Reserve before starting work. Split oversized transfers or return a capacity error with required and available amounts.

The asset registry interns each model path and owns its current load generation. The Pixi loader uses one Effect semaphore per registration. Each distinct request waits for a permit before package preparation, descriptor I/O, byte reservations or decoding. The permit covers the whole load attempt. A burst can exceed the active load count by any number of waiting models. Releasing the final speculative reader interrupts its wait.

The registry's Effect dispatcher schedules one turn for new requests. Each loader can read the strongest remaining demand, including transitive references discovered during loading. Pixi uses `Semaphore.takeIfAvailable` and a `Deferred` in the original request fiber. On admission it selects the highest current priority, largest error excess and then the lexically first path. `acquireUseRelease` removes cancelled waiters and returns a held permit after cleanup. This lets a second camera promote a pending source and lets a closing scope withdraw its priority.

Effect 4.2.0 `PartitionedSemaphore` rotates between partitions and `TxPriorityQueue` maintains insertion-time order. Both would require extra bookkeeping when a pending reader changes priority. A promise queue would also have to preserve the lifetime of the Effect transfer. For example, [p-queue cancellation](https://github.com/sindresorhus/p-queue#signal) can free an active slot while its operation still owns decoded data. Keeping the semaphore with the model loader preserves its cancellation and reservation lifetime.

During view preparation, traverse the current scene to discover required uploads. Spend subsequent transfer slices on the loading actors, sharing the staged source and image identities of the current device between the displayed scene and temporary scenes. Disposing a temporary scene releases its own view resources. A device loss discards the transfer history. Stop on cancellation, replacement or a newer frame using the same scene. Sample the live scene again before compiling so removals, new actors and changed sources are reflected in the prepared view. Normal presentation continues to admit resources once per frame. Every resumed preparation checks the device's slice number after yielding. If another preparation or a live frame has already opened the next slice, they share its remaining bytes. An ordinary model may claim one empty slice for a single oversized transfer. Streamed bases and declared preparations fail an indivisible oversized transfer with the required and available bytes. Detail stays on the base. A source or storage refusal becomes eligible again when the failed reservation fits.

The Pixi model loader declares `AssetLoader.interruptibleReload` because it takes ownership of late image and parser results before handling interruption. The registry tracks those replacements by handle, so releasing or superseding one cancels its queued work. Other loaders finish replacements and unload stale results. Active readers keep using the published source until a validated replacement reaches the frame boundary.

Use the existing package loader, retry rules, asset dependencies and load generations. Share work by logical source, selected representation and revision. Track a scoped interest per consumer, including speculative requests. Cancel the last unused request, interrupt supported work and quarantine noninterruptible results until disposal, keeping their reservations charged. Evict only unpinned idle entries in last-use then stable source order. Defer optional detail under pressure. Revoke affected readiness before forced reclamation. Preserve active readers through device completion.

Stage each connected replacement privately, including changed neighbors, materials, textures, bindings and device uploads. Extend the registry's existing replacement validation to the complete group. Check every consumer, source revision, request generation, visit, timeline and device before publishing. At `AssetRegistry.advance` atomically change the active group reference after all checks pass. Keep the old generation pinned for held targets, picks and submitted reads. A failure or superseded completion releases only candidate resources. Rebind surviving #02 caller and persistent owners before closing scene leases. Reconstruct from committed identities after rollback. On device loss, invalidate outstanding device work, rebuild the newest complete base and refresh held destinations once before resuming their cadence.

`AssetRegistry.reloadGroup` accepts installed roots and includes all active regions of each image. Record the revision and load generation of external dependencies. Capture the render timeline, device generation, renderer and quality when staging begins. During `advance`, inspect only the groups ready when the frame began. Check every member and the shared observer, install all candidates, then retire old values. A reentrant edit can supersede a ready group. Its successor waits for a later frame. A failing shared observer reports the group and revision independently of file completion order.

In the editor, installed model levels and their source share the same proposed animation libraries. A new edit to any pending member supersedes that family. Evicted display-only entries drop their cached generation and resolve the current revision on the next visible visit. Models with gameplay clips or machines retain their startup obligations.

Presentation work reads only the committed simulation sample in frame callbacks. Keep all demand, residence, LOD history, visibility, preparation and asynchronous completion state outside the simulation Arena. Never consume simulation randomness, trigger a scene transition, change collision or navigation, or write back to simulation in response to these decisions. Recorded input bytes remain authoritative on replay.

### Prepare declared variants without entering a scene

Let the project export `preparationSets` from its authoring entry. Each named set lists existing model scenes, material slot and program combinations, particle programs and outputs, and sound paths. Extend the snapshot compiler and typed project module generation in `packages/tools/build/src/projectTypes.ts`. Deliver selected recipes alongside the presentation index and bind their IDs during provider setup. Generate `prepareVariants(app, name)` in the opt-in `@project/presentation` entry with a literal union of set names. Its only runtime role is to compose public operations from the selected owners under one scope. This keeps device providers out of game code and prevents reverse imports from assets or render into audio and particles.

The declarations below and the range declaration form one TypeScript module. Merge the deltas into the existing interfaces, retaining the current `Render.prepare(onProgress?)` signature. Assets owns the common preparation result and typed failure, render and audio own their respective evidence and the generated entry combines them.

```ts
import type { AssetLoadError, NoLoaderError } from "@takten/assets";
import type { AudioOutput } from "@takten/audio";
import type { App } from "@takten/core";
import type { GpuBackend, QualityTier } from "@takten/render";
import type { Effect, Scope } from "effect";

export interface AssetGroup {
  readonly id: string;
  readonly revision: string;
  readonly roots: readonly { readonly asset: string; readonly path: string }[];
}

export interface RenderVariant {
  readonly kind: "model" | "material" | "particle";
  readonly id: string;
  readonly revision: string;
}

export type RenderProof = RenderVariant & {
  readonly backend: GpuBackend;
  readonly deviceGeneration: number;
  readonly tier: QualityTier;
  readonly passes: readonly string[];
};

export interface SoundProof {
  readonly kind: "sound";
  readonly handle: number;
  readonly revision: string;
  readonly output: Exclude<AudioOutput["path"], "silent">;
  readonly outputGeneration: number;
}

export type PreparationState<A> =
  | { readonly kind: "ready"; readonly evidence: A }
  | { readonly kind: "invalidated"; readonly reason: string };

export interface PreparationFailure {
  readonly _tag: "PreparationFailure";
  readonly subject: string;
  readonly reason: "capacity" | "blocked" | "capability" | "invalidated" | "execution";
  readonly detail: string;
  readonly cause?: unknown;
}

export type Preparation<A> = Effect.Effect<
  { inspect(): PreparationState<A> },
  AssetLoadError | NoLoaderError | PreparationFailure,
  Scope.Scope
>;

export interface AssetsDelta {
  prefetch(group: AssetGroup): Preparation<readonly number[]>;
}

export interface RenderDelta {
  prepare(
    request: { readonly variants: readonly RenderVariant[] },
    onProgress?: (fraction: number) => void,
  ): Preparation<readonly RenderProof[]>;
}

export interface AudioMixerDelta {
  prepareSounds(handles: readonly number[]): Preparation<readonly SoundProof[]>;
}

export type PrepareVariants<Name extends string> = (
  app: App,
  name: Name,
) => Preparation<{
  readonly set: Name;
  readonly revision: string;
  readonly variants: readonly (RenderProof | SoundProof)[];
}>;
```

1. Resolve the selected set against the captured target manifest. Variant IDs index concrete recipes with source and dependency digests, model scene, mesh attributes, instance layout, slot, material program and static defines, particle output, passes, lighting, cutaway, target format, samples and profile. Include reachable alternatives explicitly, with reasons. Reject missing or ambiguous keys. Only selected combinations enter the delivery graph.
2. `app.get(Assets).prefetch` admits the group, retains its source versions and awaits `Assets.whenLoaded(handles)` including transitive dependencies. Returned handles follow root order. Recheck residency and intended revisions after the wait, since a waiter can follow a replaced handle or settle on release. A source lease certifies file readiness only. For staged reloads, qualify private candidate values directly before scheduling the swap. Initial preparation can finish before the first frame. Never wait for an unpublished swap from inside its own preflight.
3. `app.get(Render).prepare({ variants })` resolves the same recipes and pipeline keys used in normal submission. Exercise actual upload, compile, link, pipeline creation, representative offscreen draw or dispatch, resolve and dependent reads, including requested depth, shadow and pick variants. Use isolated scratch on the active device, preserve bindings and wait asynchronously for validation and completion. Retain the resulting resources. Count completed units, yield through existing warmup scheduling and divide transfers into bounded work slices even before the frame loop starts. A missing device, stale generation or empty live scene cannot short-circuit declared work. Preserve ordinary startup progress through the first successful draw.
4. Reuse #09's compiled particle program and output bindings. Validate sources and prepare selected CPU or compute work with private scratch. Keep live slots, ticks, seeds, contact history, event routes and play clocks untouched. Use the mixer to expand `others` without selecting a clip. `app.get(AudioMixer).prepareSounds` pins each decoded buffer or verified host equivalent on the current output. Check actual buffer residency, host unlock, suspension and capability. Report a blocked request promptly for required host interaction. A file-only stream or silent trace cannot prove audible readiness. Retain active loop recovery priority.
5. Install cleanup in the `buildApp` Effect scope and the caller's shorter scope before starting interruptible work. Hold the caller scope through use. Scope closure or fiber interruption cancels pending work. Propagate failures with set, variant, backend, source, pass and cause. Preserve interruption as cancellation. Clean up unsuccessful set acquisitions immediately. Recheck all proofs together before completing. `inspect()` returns current evidence or a terminal invalidation reason. Source or profile changes, loss of a resource, device or output change, owner exit and scope closure invalidate affected leases. Reacquire before relying on readiness again. Shared work survives other consumers' cancellation.

Keep configuration, build audits and headless inspection device-free. Register providers through existing layers. Frame selection, publication and step paths remain synchronous and Effect-free. Use WebGL2 on Web, WeChat and Douyin, with opt-in browser WebGPU. Start every custom GLSL fragment with `precision highp float;` at byte zero or directly after the version line. Preserve feature stripping and existing planar preparation.

## Risks / Trade-offs

- Optimizations can hide visible content → Compare each sample with individual uncapped draws using the same level, clock, range, layers, shadow policy, lighting and resolution. Separately compare projected error against the exact source. Record conservative fallbacks and tolerance excesses.
- Overlapping generations can exceed budget → Reserve simultaneous peaks and refuse optional replacements before displacing coverage. Record cap, reservation, resident, retiring and released bytes in #01 diagnostics. Keep measured counts separate from estimates.
- Drivers can defer executable work → Pair a cold control with first-use and repeat traces for each declared path. Require zero first-use compilation, linking, pipeline creation, blocking asset transfers and sound decoding. Record every transition, CPU intervals and available GPU times. Missing evidence cannot substantiate a pass.

## Migration Plan

1. Land after #04–#06. Integrate #02 identities, #09 output metadata and #10 displayed samples through their owning interfaces. Update authoring, generated types, provider implementations, previews and CLI and MCP checks together. Version changed document formats and migrate affected declarations in one undoable transaction.
2. Adopt a neutral standalone 3D fixture with a non-square heightfield, four adjoining tiles, repeated meshes, two linked enclosures and an offscreen caster. Move opposing cameras between a high overview and the interior while a third target holds a picture. Delay a texture and one level across a seam, reverse view order and replace the device. Replace ad hoc visibility filters, duplicate level loads and per-frame environment packing in migrated callers. Check shared planar startup, offline inspection and mixed views.
3. On a reference mismatch, stop new requests, close outstanding scopes, drain readers and restore the last matched compiler, manifests, sources, providers and generated declarations together. Rebuild presentation bindings from committed state and requalify the restored generation.
