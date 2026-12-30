# Design

## Context

P0 #11 · G1–G2 · REQ-031, REQ-032, PERF-009. BUG-008 and PAIN-008 cover text composition and diagnostics. PAIN-009 and PERF-010 track the subscription work in #24.

`packages/features/ui/src/widgets/follow.ts` projects through `View2D`, then uses `ui.onPlace`, parent-local conversion and paint offsets. `floatingNumbers.ts` already pools values with a target and merge window. Frostline's `battlefield.ts` adapts a projected hit to this planar API and `radar.ts` emits triangles for changing arcs.

## Goals / Non-Goals

Extend these controls and the retained drawing path. Use the published #10 view and existing socket samples. Keep map policy, distance visibility, gameplay sight and styling with the game. This slice uses current reactive bindings. #24 owns general scalar subscription APIs and #18 owns broader routing and responsive behavior.

## Decisions

### Public contracts and ownership

`@takten/ui` owns the TSX props, node lifetime, placement, feedback pool, vector geometry description and diagnostics. `@takten/text` supplies glyph metrics. `@takten/render` supplies the common `ViewRef` and `VisualPoint` types. A visual point is a literal Vec3 position or a World-tagged full entity reference with optional socket and local offset. Use the same declaration for surface and particle consumers. `@takten/graphics3d` provides the displayed drawable and socket samples through the spatial registration, keeping the planar UI graph free of a mandatory spatial implementation. `@takten/render-pixi` draws the result. `@takten/build` compiles literal paths for the same tool and game revisions.

Expose `setConcealed(node, concealed)` in `@takten/ui`. Update the node and invalidate its painted ancestors only on a visibility change. Reuse the same operation for tracked labels, shared transitions and timeline visibility. This keeps the layout box stable while allowing a stationary marker to disappear in a frame when no other paint changes.

Add the spatial branch to the existing `Follow` and `Offscreen` props. Preserve the existing child and indicator content functions and the optional planar discriminator. Merge the method into `FloatingNumbers<K>`. Merge diagnostic counters into the existing UI inspection report. The following shapes describe additions.

```ts
export interface Follow3DProps extends Omit<BoxProps, "position" | "sharedId"> {
  space: "3d";
  at: Reactive<VisualPoint | undefined>;
  view: () => View3D | undefined;
  origin?: { x: number; y: number };
  visible?: Reactive<boolean>;
}
export interface Offscreen3DProps extends Follow3DProps {
  inset?: number;
  onDirection?: (angle: number, distance: number) => void;
}
export interface FloatingNumber3D<K extends string> {
  space: "3d";
  at: VisualPoint;
  offset?: Readonly<Vec2>;
  value: number;
  look?: K;
  target?: WorldRef;
  view: ViewRef;
  occurrence: string | number;
}
export interface FloatingNumbersDelta<K extends string> {
  push3D(item: FloatingNumber3D<K>): void;
}
```

```ts
export type HudPath =
  | {
      kind: "arc" | "sector";
      cx: number;
      cy: number;
      outer: number;
      inner: number;
      start: number;
      sweep: Reactive<number>;
    }
  | { kind: "path"; d: string; fillRule?: "nonzero" | "evenodd" }
  | { kind: "polyline"; xy: Float32Array; closed: boolean };
export interface VectorProps extends Omit<BoxProps, "color"> {
  shape: HudPath;
  color: Reactive<number>;
  strokeWidth?: Reactive<number>;
  dash?: readonly [number, number];
  dashOffset?: Reactive<number>;
}
export declare function Vector(props: VectorProps): UiChild;
export interface UiDiagnosticsDelta {
  layouts: number;
  textMeasures: number;
  vectorRebuilds: number;
  vectorGeometryBytes: number; // CPU mesh arrays. RenderStats.uploadBytes covers device transfers.
  groupBytes: number;
  groups: readonly {
    nodeId: number;
    reason: string;
    width: number;
    height: number;
    format: string;
    bytes: number;
  }[];
}
export declare function iconPath(d: string, viewBox: Rect): IconShape;
```

### Place in one coordinate system

Resolve the explicit seat, camera World and destination generation at placement time. Sample the displayed transform or socket, applying the optional offset once. `projectUnclipped3D` distinguishes lateral clipping from invalid depth. Convert logical pixels and safe viewport bounds to UI units by dividing by the UI scale once. Use `toLocal` for the actual parent and the existing origin, paint and concealment mechanism. Inside shows the label. Outside intersects a ray from the view center with the inset usable rectangle, shrinking for marker extents and avoiding occluded rectangles through the current clearance logic. Hide if no valid placement exists. Report radians clockwise from +X and metre distance from the displayed eye. Missing anchors, suppressed visibility, near, far, behind and invalid results conceal both nodes. Read game-provided visibility during placement. Run sight queries outside layout.

Capture the displayed world hit point when the event arrives. Reproject this fixed point each frame. Deduplicate by timeline, complete view identity and occurrence before merging by that view, full target identity, look and configured time window. Include World instance and entity generation. Untargeted events never merge. Use the existing bounded pool. Prefer evicting the oldest entry among the lowest-priority looks and expose the decision in inspection. Bound occurrence memory to the retained playback window. Invalidate samples on branch or restore and suppress replayed presentation deliveries. Dispose placement and reactive subscriptions with their mount.

Apply the optional offset in layer units after projecting the captured point. Reuse the pool's finite placement search with the bounds of the enlarged, outlined digits and their vertical travel. Check a growing total again when it needs more room. The layer owns those animated bounds and the active set for each view. Generic clipping middleware handles one anchor and its container, and force layout would move earlier hits during their lifetime. Let the game supply reserved screen rectangles for the current view in UI units. Apply the same clearance calculation as offscreen indicators to every candidate on every reprojection. Hide a value until there is room when the entire view is reserved.

The once-event listener reconciles delivery identities before dispatch. For a merged total keep each rollback-aware contribution with its delivery, captured point and time. Rebuild the total and deduplication keys from surviving deliveries on restore. A changed first contribution also changes the anchor. When a correction spans frames, exclude unclaimed contributions until the listener reclaims them. Reuse their original timestamps. A slot with only unclaimed contributions can be recycled when the pool is full. Expiry, slot reuse and timeline changes discard the corresponding history.

### Retain geometry and measure the right cost

For filled paths, bound intersection candidates by the edges' overlapping ranges and scan only active edges between consecutive vertices or crossings. Keep both winding rules and the existing span, band and byte limits. Reuse coincident corners within each mesh chunk while preserving triangle order across chunk boundaries. The UI owns this numeric geometry for both tooling and render backends.

Use a shared quad with analytic coverage for arcs, sectors, radial fills and dashed arcs. Angles are clockwise radians and zero differs from a complete turn. Require finite coordinates, 0 ≤ inner ≤ outer and valid UI-unit stroke and dash lengths. Update sweep, paint and dash phase in instance storage. Key tessellated geometry by source geometry, fill rule, stroke joins and scale error bucket. Replace a changed polyline buffer as a geometry revision. Split on index or buffer limits in draw order. Apply ancestor transforms and rounded clips to rendered geometry and inspection just as for `Drawing`.

Compile literal SVG path data with bounded command and segment budgets. Accept absolute and relative M, L, H, V, C, S, Q, T, A and Z. Report source character, command and exceeded budget. Use the public PixiJS 8.23.0 `GraphicsPath` constructor (`pixi.js/lib/scene/index.d.ts:89` and `lib/scene/graphics/shared/path/GraphicsPath.d.ts:55`) as a tool-side path input. Verify relative commands, winding, holes and clipping against the numeric output before selecting tessellation. Only bounded numeric geometry reaches runtime and headless inspection. Exclude DOM parsing and private imports. Fit the view box uniformly into a 24 by 24 stroke icon with maximum chord error 0.125 UI units. Use `Vector` for fills and holes. Add individually selectable direction, aim, ammunition, pack, map and sound strokes to the existing icons.

### Text and group isolation

For a fixed-width, nonwrapping label reuse layout only with proven stable external dimensions, line height, baseline, font fallback, clipping and ellipsis. Account for intrinsic dependencies and auto-sized ancestors. Otherwise remeasure and invalidate actual dependents. Ordinary glyph changes refresh paint. Compose shadow and glyph coverage first and multiply the combined premultiplied result by group opacity once. Keep an isolated group for complex blur or inter-glyph overlap when a single coverage evaluation is insufficient. Record node, reason and bytes. Explicit cascade retains per-item multiplication.

### Runtime and restore

Web, WeChat and Douyin use WebGL2. Fragments begin with `precision highp float;` at the first line or immediately after `#version 300 es`. Match analytic edge widths on opt-in browser WebGPU. Use the actual UI canvas density independent of world resolution. Device recovery rebuilds retained buffers from the current geometry. Resource setup lives in the `buildApp` Effect scope. Frame placement reads committed samples synchronously, never mutating gameplay. Store interaction state in the existing UI snapshot adapter and resample derived anchors after restore. Keep inspector counters out of simulation hashes.

## Risks / Trade-offs

A small layout box can hide geometry crossing a clip. Inspect transformed geometry against the final clips. Group opacity can darken an overlap when applied twice. Compare against isolated references and report every retained offscreen allocation.

## Migration Plan

**Subtraction ledger.** Replace the synthetic planar view and single-hit display in Frostline's `battlefield.ts` with spatial placement and occurrence-aware feedback. Adopt the current multi-hit event source when present. Replace repeated arc tessellation in `radar.ts` and cooldown displays with retained vectors. Keep gameplay information choices, map projection and styling local. Preserve general `Drawing` for arbitrary meshes. Exercise corresponding planar labels and counters in Lampwright and Eggsplode.

Update TSX declarations, compiled literal paths, preview, inspection, pixel fixtures and guides together. If projection, clipping or opacity evidence fails, restore the #10-compatible UI, renderer, compiled paths, TSX sources and matching UI snapshot fixtures at the same generation.
