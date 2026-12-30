# Tasks

## 1. Edit one contour

- [x] 1.1 Implement path-linked ground profiles and a reversible tool preview. Document open hills, variable-width roads, closed banks and texture anchors using three fixtures.
- [x] 1.2 Generate edge and fill geometry at a quarter-unit error limit. Test sharp turns, joins, caps and winding, then reject a crossing without overwriting accepted assets.

## 2. Align gameplay surfaces

- [x] 2.1 Derive static collision and clearance-aware navigation from the reviewed contour. Probe normals and contact positions over seams and verify navigation offsets on supported physics backends.
- [x] 2.2 Move a control point and undo across a chunk seam. Compare all baked outputs after reload, including a failed bake and concurrent edit.

## 3. Play the terrain

- [x] 3.1 Run a character over the hill and onto the bank through zoom, quality changes and rollback. Capture seam-free traversal, stable landing steps and identical restored hashes.
