# @takten/voxel

This package reads and edits opaque, grid-aligned models in the browser and in Bun. Configure `@takten/media/models` in a spatial project to register the `.voxel` data kind and its `voxel.edit` command. Open the model from the Content Browser. A scene refers to `assets/models/lamp.voxel` as `models/lamp.voxel` in `Model3D.source`.

## Make a lantern

```ts
import { createVoxel, editVoxel, evaluateVoxel, pickVoxel, voxelTopology } from "@takten/voxel";

const model = editVoxel(createVoxel(), {
  changes: [
    {
      kind: "insert",
      part: "body",
      op: {
        id: "case",
        action: "add",
        color: "slate",
        shape: { kind: "box", min: [12, 0, 12], max: [20, 12, 20] },
      },
    },
    {
      kind: "paint",
      select: { bounds: { min: [13, 2, 19], max: [19, 10, 20] } },
      color: "gold",
    },
  ],
  guards: { clearances: [{ min: [12, 12, 12], max: [20, 16, 20] }] },
});
const grid = evaluateVoxel(model);
const panel = pickVoxel(grid, [16.5, 6.5, 32], [0, 0, -1]);
const { solids, faces } = voxelTopology(grid);
```

The panel uses `gold`, with `body/case` as its solid owner. The case has 768 cells and 512 exposed unit faces. Pass `{ file, create: model }` to `voxel.edit` to create it if absent. To move the entire case and its paint, pass `{ file, changes: [{ kind: "move", part: "body", by: [1, 0, 0] }] }`. A project session checks `expectedDependencies` against the reviewed SHA-256 digests of project-relative inputs. A null value requires absence. Use a session revision for the edit itself.

## Coordinates and replay

- Call `readVoxel(raw, file)` at the JSON boundary. The canonical v1 source holds the size, meters per cell, pivot, palette, ordered parts and delivery profile. New models have 32 cells per axis, 0.05 m cells and pivot `[16, 0, 16]`. Local meters equal `(corner - pivot) * cellSize`. Y is up and the front camera looks down −Z.
- Points use XYZ. Boxes include `min` and exclude `max`. Lines include both endpoints. A run stores `[z, y, xStart, xEndExclusive]`. Runs are sorted, non-overlapping and local to their operation. A signed basis such as `[-2, 1, 3]` maps a local corner to `[-y, x, z]` before the part offset and parent transform.
- Stable IDs start with an ASCII letter and use up to 64 letters, digits, periods, underscores or hyphens. Each part follows its parent in `order`. Each operation ID is unique inside its part. An add fills air. Paint and cut address their own part or an earlier `target`. Repetition uses `{ count: [3, 1, 1], stride: [4, 0, 0] }`. A mirror such as `{ x: 5.5 }` reflects cell centers across the local plane after repetition.
- Grid indexing is `x + X * (y + Y * z)`. Air has zero in all three arrays. Other values index `swatches[cells[i] - 1]`, `operations[owners[i] - 1]` and `operations[writers[i] - 1]`. Treat grids as immutable. `replayVoxel(previous, nextDocument)` rebuilds affected 16³ regions and returns dirty boxes for rendering, including neighbors across region edges. Recompute connectivity and sealed air on the full grid.

## Edit recipes

The [schemas](src/schema.ts) describe the command inputs. Use `voxel.inspect` with `topic: "schema"` and an action such as `"move"` for the project-specific payload. The [authoring entry](src/authoring.ts) registers the command. Generic document writes also use the reader and prior-document lock checks.

- Make a gate by adding a plank with `repeat`. Use `detach` with a zero-based XYZ occurrence index and a new operation ID to revise a single plank. On a mirrored axis with count N, indices 0 through N−1 select originals and N through 2N−1 select their reflections. With a single X mirror, `[1, 0, 0]` selects the reflection. For separately named slats use `duplicate`, then `distribute` along one axis. `trim` includes recipe extents, the pivot and delivery regions.
- Use `selectVoxel` for a solid, connected patch, owner, writer, operation, swatch, bounds or explicit runs. Combine masks with `combineVoxelSelections`. Capture with `voxelRuns` or `voxelStamp` before committing. Optional `select.expectedDigest` comes from `voxelSelectionDigest(size, mask)` and checks selected positions within a reviewed revision. A null sample in `voxelStroke` starts a new path.
- Use `shell` at thickness one on a 5³ box to leave 98 solids. `fill` from the center restores its 27 enclosed cells. Exterior air requires explicit bounds. `voxelExtrusion` measures the legal signed face edit before applying `extrude`. An inset uses negative depth.
- Use `swatch` for all users of one role, `remap` for a selected patch and `merge` to rewrite hidden uses too. `ramp` creates 2–16 new roles with channel-wise sRGB interpolation. `voxelPalette` exports the versioned palette subset. `voxelColors` returns display order for image exchange. The media host owns PNG decoding and encoding.
- `within` checks all edits including removals, ownership and writer changes. `protectParts` checks recipes, resolved transforms, colors and exposed faces. `contacts` measures shared faces and `clearances` requires empty boxes. `preserveSilhouette` checks axis masks. Unlock a part or swatch in a separate edit.

## Swatch materials and corner shading

Use a hex color for matte paint, or give a palette entry a surface finish. The `swatch` edit accepts either form in its `color` field. For example, a metal lamp case and a glowing panel can share one mesh and one material.

```json
{
  "palette": {
    "case": { "color": "#776655", "roughness": 0.3, "metalness": 0.9 },
    "panel": { "color": "#FFD97D", "emissive": "#FFD97D", "emissiveIntensity": 2 },
    "ink": "#182234"
  },
  "delivery": { "mode": "exact", "ambientOcclusion": { "enabled": true, "strength": 0.6 } }
}
```

Roughness and metalness range from 0 to 1 and default to 1 and 0 respectively. Emission defaults to black with a nonnegative intensity of 1. Palette JSON preserves the full swatches. PNG strips carry the base colors. Corner occlusion is opt-in. Its strength ranges from 0 to 1 and defaults to 1 when enabled. Check delivery costs after enabling it, since shaded corners can split a large face into smaller patches.

The surface pass samples the [eight neighbors in front of each face](https://0fps.net/2013/07/03/ambient-occlusion-for-minecraft-like-worlds/) within the same moving part group. Keeping those samples in the indexed mesher preserves shared seam vertices, chart placement and joint boundaries. The `ao-mesher` package emits a custom byte stream for its own shader, which lacks these authoring and export bindings.

## Split a panel

Cut a painted panel into four touching sections. Each cut is a grid corner along the chosen axis, in model coordinates. For example, the following cuts divide a panel covering X = 4 through 27 into four six-cell sections.

```ts
import { createVoxel, editVoxel } from "@takten/voxel";

const panel = editVoxel(createVoxel(), {
  changes: [
    {
      kind: "brush",
      part: "body",
      action: "add",
      color: "sand",
      shape: { kind: "box", min: [4, 6, 9], max: [28, 11, 23] },
    },
    {
      kind: "split",
      part: "body",
      axis: "x",
      cuts: [10, 16, 22],
      pieces: ["door1", "door2", "door3", "door4"],
    },
  ],
});
```

The original part groups the four children. Moving `body` moves them together. Move `door2` to open just one section. Supply `select` to divide a region and leave its frame on the source. Only cells owned by the chosen part move to the children. Each piece takes its current paint and inherits the source's joint assignment in a project edit. Assign different joints to animate the pieces independently.

Provide one fresh ID per section and strictly increasing integer positions. Each section must contain at least one selected cell. In a project, each section inherits the original part’s joint. IDs claimed by a motion binding, including bindings to a removed part, are reserved. An invalid edit leaves the model and its rig intact.

A fine contact line marks matching cut faces where they touch. Set `crease: false` for a continuous surface. Both options keep the same silhouette and cell count. The shaded and albedo previews and PNGs include the lines. A pick returns the original cell color. Moving or reflecting a neighbor can remove visible marks, so the edit must respect locks and bounds on both sides.

## Pose a hand

```ts
import { createVoxel, editVoxel, evaluateVoxel, voxelHand, voxelHandConflict } from "@takten/voxel";

const doc = { ...createVoxel(), cellSize: 0.01 };
const hand = voxelHand({ side: "right", wrist: [8, 8, 16], color: "sand", accent: "clay" });
const conflict = voxelHandConflict(evaluateVoxel(doc), hand);
if (conflict) throw new Error(JSON.stringify(conflict));
const model = editVoxel(doc, { changes: hand.changes });
```

The wrist is a grid corner. The template faces −Z with +Y up, palms down and thumbs forward. Its right hand reaches 19 cells along +X and its left hand along −X. For a +Z-facing biped, rotate the hand and its joint pivots half a turn around the wrist’s Y axis. The four fingers span ten cells across Z and meet along marked contact faces. At 0.01 m per cell the reach is 19 cm. Check placement before applying the batch to an existing model because regular adds skip occupied cells.

Use `hand.joints` in parent order to bind the palm, three segments for each finger and two for the thumb. Each entry provides a part ID, its parent ID when present and a pivot in absolute grid coordinates. The palm ID defaults to `rightHand` or `leftHand`. Supply `prefix` to name another hand. Moving `rightHand.index.proximal` also moves `rightHand.index.intermediate` and `rightHand.index.distal` through the ordinary part hierarchy.

## Limits and ownership

Source input is limited to 2 MiB of UTF-8, 1–256 cells per axis and at most 2²¹ cells across the grid, 255 swatches, 512 parts and 4,096 operations. Replay charges all repetitions, reflections and bounding boxes before expansion, up to 2²¹ instances and 2²⁵ cell tests. Requests accept up to 64 guards. Exact delivery is the default. Set `mode: "fit"` with an explicit triangle, geometry or texture ceiling to permit constrained reduction.

A 256 × 128 × 64 grid holds as many cells as a 128³ cube. Each takes 10 MiB for the three primary arrays. Direct indexing lets the editor replay ownership, cuts and paint and pick the original cell after surface merging. Sparse volume libraries such as OpenVDB address large, sparsely populated volumes. VOX stores indexed colors and positions. Takten also needs the ordered recipe, stable operation IDs, geometric ownership and last writer to restore a covered layer. The package uses Effect Schema at input boundaries, the command session for history, the tween color mixer for ramps and the math package for selection fingerprints. Surface generation has its own `@takten/voxel/mesh` entry. The media host owns encoded model files and publication.
