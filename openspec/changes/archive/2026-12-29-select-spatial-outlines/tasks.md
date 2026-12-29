# Tasks

## 1. Shared ownership and import

- [x] 1.1 Register and document Outline3D and its authoring hints. Verify hierarchy, removal, storage, view-independent selection, validation and generated references.
- [x] 1.2 Preserve named parts on imported nodes, primitives and merged ranges. Verify valid and malformed deliveries, indexed and nonindexed streams, multi-primitive instances and replacement diagnostics.

## 2. Browser rendering

- [x] 2.1 Bind displayed actors, ranges and instances to view selections. Exercise repeated geometry, color admission, partial selection and current skinned poses without splitting color batches.
- [x] 2.2 Render a depth-aware distance field on WebGL2 and WebGPU. Verify width, coverage, priority, color transfer, occlusion, masking and view boundaries with pixel checks.
- [x] 2.3 Account for temporary resources and program lifetime. Measure cold, warm and idle frames across multiple views and verify release after resize, selection removal and teardown.

## 3. Native rendering

- [x] 3.1 Preserve mesh-local primitive identity during native model packing. Verify named spans in the packed model and reuse of the submitted joint palette and transforms.
- [x] 3.2 Render visible and occluded outlines on the native device. Verify the command layout, shader validation, pixels, multiple views and allocation lifetime.

## 4. Integration

- [x] 4.1 Migrate the game to the displayed models, remove auxiliary geometry and animation paths and verify a replacement, a combined prop, doors, windows and a moving companion.
- [x] 4.2 Compare equivalent device captures, run strict OpenSpec validation and complete the repository checks and independent review.
