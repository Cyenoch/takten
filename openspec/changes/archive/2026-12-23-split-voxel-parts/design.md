# Design

## Context

The ordered voxel recipe already separates occupied cells, geometric owners and final paint. Whole-part motion bindings drive the delivery mesh. Assets can contain 2²¹ cells and at most 512 parts. Both the Bun command host and the browser editor must compute the same result.

## Goals / Non-Goals

Support selection-aware, grid-aligned cuts at arbitrary integer positions, with independently editable pieces. Arbitrary-angle surface surgery, simulation-time fracture and automatic joint placement are outside this operation.

## Decisions

- `@takten/voxel` owns one `split` edit. Resolve the selection against the starting revision and partition only the chosen owner's cells. Retain the original recipes. Append the removal to the source and insert child additions immediately after it. Reuse the cell editor's inverse transforms, shape masks, replay comparison, protection and budgets. A triangle plane split would discard interior swatches and require reconstructing ownership and operation order. A second sparse volume adds conversion work to a bounded dense grid.
- Record each marked cut as matching local planes on its two sides. The identity travels with the parts. A second split carries forward existing boundaries, and a copy gets independent identities. This prevents incidental contact between unrelated surfaces on the same axis from acquiring a line. The fields are optional in v1 sources.
- Derive the six contact bits of each cell from matching transformed planes and physical adjacency. The viewport shades edges in its existing instanced draw. The model and animation tools consume the same contacts through the atlas. Only affected texture directions need finer samples. The existing partition mesher owns side walls.
- The project command inherits bindings from each split source in the same draft as the model. Revision checks, save and history remain shared with other voxel edits. The game runtime consumes the standard compiled model.
- The editor converts equal divisions or explicit positions to the same integer cuts. Its preview uses the public edit path and keeps the current model authoritative until confirmation.

## Risks / Trade-offs

- Large solid selections can produce redundant runs. Store exact boxes for rectangular strokes, retain runs for irregular regions and check the established source and work limits.
- Fine lines consume atlas space. Collapse identical rows or columns where possible and enforce the delivery budget. Keep the original swatch at every cell center.
- A cut freezes the selected cells' current paint in their new recipes. Artists can edit those children directly. Existing operations and IDs remain available on the source.
