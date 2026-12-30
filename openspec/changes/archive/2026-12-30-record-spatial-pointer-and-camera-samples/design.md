# Design

## Context

P0 #10 · F1–F2 · REQ-027, REQ-028, PAIN-002. REQ-031 consumes the published projection in #11.

`packages/input/src/plugin.ts` samples in `beforeStep` and currently calls `requireView2D` on a candidate from `render.views`. `RenderApi.displayedViews` and `onPresented` already distinguish completed draws. Frostline's `rules.ts` derives aim from canvas center, pitch and foreshortening. The recorded inputs need to describe the actual shot, including local camera motion.

## Goals / Non-Goals

Use the published rig for visual queries and for one optional conversion at the input boundary. Preserve the existing two-dimensional action bytes when disabled. Gameplay selects the interpretation and validates aim. Touch release and routing changes in #18 must extend this same layout planner.

## Decisions

### Camera and projection

`@takten/core` supplies `WorldRef` with a game or presentation World tag and full entity ID from #02. `@takten/render` owns `ViewRef`, the projection result and `projectUnclipped3D`. `@takten/camera` owns the new notifier, `CameraShake` fields and methods on `app.get(LocalCamera)` and `app.get(Visibility)`. Delta names denote additions to the existing contracts. `Unsubscribe` is a zero-argument cleanup function.

```ts
export type ViewRef = WorldRef & { readonly seat: number; readonly destination?: number };
export const CameraShake3DDelta = {
  depthMetres: f32(10),
  maxDolly: f32(0),
  maxYaw: f32(0),
  maxPitch: f32(0),
};
export const VisibilityNotifier3D = defineComponent(
  "VisibilityNotifier3D",
  {
    x: f32(),
    y: f32(),
    z: f32(),
    hx: f32(0.5),
    hy: f32(0.5),
    hz: f32(0.5),
    mask: u32(0xffffffff),
  },
  { storage: "sparse", capacity: 1024 },
);
export interface CameraImpulse3D {
  target: ViewRef;
  trauma: number;
  kick: Readonly<Vec3>;
  roll: number;
  clock: "real" | "scaled";
}
export interface LocalCameraApiDelta {
  impulse3D(input: CameraImpulse3D): void;
}
export type VisibilityChange3D = { subject: WorldRef; view: ViewRef; visible: boolean };
export interface VisibilityApiDelta {
  visible3D(subject: WorldRef, view?: ViewRef): boolean;
  onChange3D(listener: (event: VisibilityChange3D) => void): Unsubscribe;
}
export type UnclippedProjection3D =
  | { kind: "inside" | "outside"; x: number; y: number; depth: number }
  | { kind: "behind" | "near" | "far" | "invalid" };
export declare function projectUnclipped3D(
  view: View3D,
  point: Readonly<Vec3>,
): UnclippedProjection3D;
```

Resolve `ViewRef` via `renderedView(app, ViewAddress)` using the actual World and camera, checking seat and destination. Retain World instance, complete ID, timeline generation and destination generation on long-lived bindings. Default canvas broadcasts exclude texture cameras. Preserve existing `shake`, `kick` and `impact` semantics on spatial cameras. A planar kick acts on camera right and up. A spatial kick adds local depth and roll in radians.

Sample interpolated targets, follow or orbit, transition, protect the shot, apply impulses, then constrain eye and near corners again. Use `VisualShake` physical DPI, bounded viewing distance, viewport short side and corner displacement caps. Convert perspective translation at target depth or `depthMetres` and orthographic translation using world span. Honor trauma cap and clock. Clear residual state immediately on reduced motion. Commit motion only through successful publication. Preparation, repeats of a paused scaled frame and held targets consume no extra scaled time.

Test all eight transformed local box corners against the final clip planes and layer mask. Account for enclosing boxes, near-plane intersections and nonuniform scales. Complete the frustum and box intersection for ambiguous edge cases. Keep geometry visibility independent of occlusion and gameplay sight. Track edges by full subject and view identity. OR the eligible canvas results for an omitted view. Explicitly addressed textures follow their published samples. Emit one exit on removal, rebuild silently on restore and detach subscribers on disposal. Report unclipped logical pixels with downward Y for front points within the depth interval. Existing `project3D` maps only inside to visible.

### Sampling and reader API

`@takten/platform` supplies raw events. `@takten/input` extends `defineActions` options, `InputLayout` and the `pointer` on both `readInput(app, controls)` and `playerInput`. The output-object forms fill caller storage only for matching tags and otherwise return false.

```ts
export type WorldPointer3DOptions =
  { mode: "ray" } | { mode: "plane"; plane: { point: Readonly<Vec3>; normal: Readonly<Vec3> } };
export interface DefineActionsDelta {
  worldPointer3D?: true | WorldPointer3DOptions;
}
export interface InputLayoutDelta {
  readonly worldPointer3D: number;
}
export type Pointer3DSample =
  | { kind: "absent" | "noView" | "outside" | "miss" }
  | { kind: "ray"; ray: ScreenRay3D }
  | { kind: "point"; position: Readonly<Vec3> };
export interface PointerReaderDelta {
  worldPointer3D(): Pointer3DSample;
  ray3D(out: { origin: Vec3; direction: Vec3; near: number; far: number }): boolean;
  point3D(out: Vec3): boolean;
}
```

`true` selects a ray. Validate finite planes and nonzero normals at definition time. Use a deterministic normalized normal with canonical sign and signed plane distance for the signature, normalizing negative zero. Select the seat's last eligible canvas view with `viewAt(render.displayedViews, x, y, seat)`, respecting unassigned shared views and half-open bounds. Route UI capture first. Absent, cancelled or captured pointers are `absent`. No published eligible view or a winning planar view gives `noView`. A pointer outside eligible viewports gives `outside`. Never fall through a planar inset. If both pointer options are active, run only the matching dimensional conversion and clear inactive bytes. Preserve the existing v4 path for planar-only games.

Use `screenRay3D` with the published pose, aspect, logical position and clip planes. Orthographic rays offset the origin. Perspective rays start at the eye. For plane mode call `intersectPlane3D` and report `miss` on parallel, rear or clipped intersections. A physics consumer starts at origin plus direction times near and queries length far minus near. Displayed mesh picks retain their frame token and must become explicit recorded commands before influencing gameplay.

### Exact per-seat record

Extend `packages/input/src/layout.ts` after deltas and optional planar W at the next four-byte boundary. Disabled means offset −1, zero added bytes and v4. Enabled means a v5 signature containing the existing ordered action descriptors, player count, planar presence, spatial mode and canonical plane. Keep little-endian addressing relative to the seat's actual byte window.

| Offset | Ray mode, 36 bytes                           | Plane mode, 16 bytes   |
| ------ | -------------------------------------------- | ---------------------- |
| 0      | 0 absent, 1 noView, 2 outside, 3 miss, 4 ray | 0 through 3 or 5 point |
| 1–3    | Zero                                         | Zero                   |
| 4–15   | Origin xyz, float32                          | Position xyz, float32  |
| 16–27  | Direction xyz, float32                       | Outside block          |
| 28–35  | Near then far, float32                       | Outside block          |

Zero inactive payloads every sample. Normalize negative zero on write. Validate representability after float32 conversion. `isValidInput` checks size, tag against mode, padding, finite values, inactive bytes, 0 ≤ near < far and absolute squared-length error ≤ 0.0001. Check layout signatures at history, injection and transport boundaries before accepting a block. Authoritative games additionally validate legal origin, distance and direction against their own rules.

### Replay and runtime

Live sampling finishes in `beforeStep` before `@takten/replay` captures in `first`. `@takten/net` and `@takten/server` move seat blocks using the same stride and signature. Replay, correction, headless execution and read-only scrub consume recorded bytes without reprojection. Suspend live sampling across history operations. Drop pending device samples and motion on seek, teleport, reparent, re-entry and generation changes. Use fixed-step math from `@takten/math` in gameplay. Different displayed shots may produce different live input. Equal bytes must reproduce equal hashes.

Keep ES2022 game code independent of host APIs. Web, WeChat and Douyin target WebGL2, with optional browser WebGPU. Use logical dimensions throughout and require `precision highp float;` first or immediately after a version line in any generated validation fragment. Host listeners live inside the `buildApp` Effect scope. Projection and input loops are synchronous.

## Risks / Trade-offs

A stale view can look valid after slot reuse. Include both World and timeline generations in publication and invalidate pending input before restoring. A projection converted through quantized canvas coordinates can miss the original hit. Sample the routed logical position before packing the independent planar pixel fields.

## Migration Plan

**Subtraction ledger.** Replace Frostline's pointer-only center, pitch and grenade projection calculations with the recorded ray and explicit gameplay planes. Retain stick aiming, assist, range limits, trigger policy and local cursor display. Remove forced affine conversion on mixed views. Adapt authoring, editor inspection, CLI/MCP injection, replay, history, server handshakes and fixtures in one revision. Verify unchanged v4 users in Lampwright and applicable Eggsplode input paths.

Re-record opted-in baselines and version affected snapshots. Fail mismatches with expected and supplied signatures and a re-recording route before applying state. Revert at #02 by restoring the matching game, input planner, clients, server, recordings and checkpoints as one release.
