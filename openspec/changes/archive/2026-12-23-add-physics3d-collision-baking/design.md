# Design

## Context

See [the proposal](proposal.md). The build already verifies an authored geometry catalog against the running physics service. The missing operation is turning selected source content into reviewed inputs to those checks. Use the repo's TypeScript 7.1.2 and Bun 1.5.0 toolchain, Effect 4.2.0 for scoped I/O and the existing deterministic Rapier 0.21.0 build. Version evidence lives in `package.json`, `bun.lock` and the backend's identity module.

The first workload is one author editing a harbor with repeated prefabs, one ramp, an arch and a movable prop. Use actual `examples/spatial` assets and the 432-step Sunshift delivery as controls. The documented WeChat physics subpackage alone is 3,105,907 bytes (`examples/physics3d/README.md:128`). Keeping importers and decomposition out of game bundles is an acceptance criterion.

## Goals / Non-Goals

- Make collision reproducible from checked-in inputs and support reviewing a replacement before it affects any instance. Keep 2D masks in pixels and 3D solids in metres.
- Exclude animated skin collision, frame-by-frame sprite shapes, runtime mesh generation, automatic visual LOD selection, live voxel destruction and a new terrain or asset format.

## Decisions

### Use the existing owners

| Owner                                                | Input and output                                           | Evidence and reuse                                                                                                                                                                       |
| ---------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@takten/media`                                      | Validated rigid GLB occurrences with source locations      | `packages/tools/media/src/models/profile.ts:110` and `motion.ts:26` already resolve the document and selectors. Reuse their loader and instance checks.                                  |
| `@takten/voxel`                                      | Evaluated grid to surface positions and indices            | `packages/tools/voxel/src/mesh/index.ts:27` and `surface.ts:282` already apply cell size and pivot. Omit render materials, texture coordinates and delivery simplification.              |
| `@takten/atlas`, `@takten/math`, `@takten/physics2d` | Decoded original frame to loops to convex pieces           | `packages/atlas/src/opaqueBounds.ts:5`, `packages/math/src/gridOutline.ts:7` and `packages/features/physics2d/src/shapes.ts:218`. Reuse threshold validation, winding and triangulation. |
| `@takten/physics3d-rapier`                           | Offline hull extraction on isolated tool memory            | `packages/backends/physics3d-rapier/src/index.ts:16` owns WASM binding. Return plain arrays. Keep all raw objects within this boundary.                                                  |
| `@takten/physics3d`                                  | Named physical shapes, assembly checks and compatibility   | `packages/features/physics3d/src/geometry.ts:86` and `:191`, `authoring.ts:73`, `layer.ts:61`. Use the catalog's Float32/Uint32 normalization, UTF-8 order and fingerprint.              |
| Build and project session                            | Selected revision to plan, acceptance and published assets | `packages/tools/build/src/build.ts:751`, `runtime/physicsGeometry.ts:6`. Editor, CLI and MCP consume the same project operation.                                                         |

Dependencies point from tooling to the feature contracts. Only the optional tool operation knows the Rapier implementation. Runtime physics, scene and navigation consume physical values. No game import of the baker, Bun or host bindings is needed.

### Source selection defines physical space

Store the authored recipe with project content. It identifies an output key, source reference and selector, source-to-collider mapping, output kind and work limits. A proxy selects its own source with a declared transform to the same local origin. Show matched occurrences, affected placements and costs. Resolve names against a scene and ancestry. Reject ambiguous names, duplicate output keys, singular bases, missing triangles, animated ancestry and selected skin or morph geometry with a source path. Enforce the supported GLB profile including its separate restrictions on reflected GPU instances (`profile.ts:210`).

For each selected primitive, compose the recipe transform, node world matrix and legal instance transform once. Generate sequential indices for non-indexed triangles, fix winding on a negative determinant and validate after conversion to stored precision. Parent or body placement belongs to the scene. The author can therefore reuse one ramp under several rigid placements. A Bun probe loaded an unindexed triangle under a translated parent with X scale −2 through the project validator and read the composed matrix. Sources include [glTF transforms and mesh data](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html#transformations), [instance transforms](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Vendor/EXT_mesh_gpu_instancing) and the installed `@gltf-transform/core@4.5.1/src/properties/node.ts:155` and `accessor.ts:429`.

For voxels, mesh occupied versus empty cells with a single solid classification so paint never splits physical faces. Preserve cavities and cutouts. Local probes passed the existing catalog with `head.voxel` at 24 vertices and 12 triangles and `owl.voxel` at 172 vertices and 100 triangles. These are measurements of existing mesh output, independent of any later merging.

For 2D, use the selected source frame before packing. Restore trim offsets if reading a cropped region. Apply `alpha > threshold`, trace occupied cell edges and assign each hole to its smallest enclosing outer loop. Use a point inside the hole adjacent to an edge for containment, keeping nested islands and diagonal contacts separate. Convert each corner with `(sourcePixel - pivotPixel) × unitsPerPixel` in Y-down coordinates. Pass the loops to `convexPieces`. A local 4×4 mask gave signed areas 9, −1 and 1, five convex pieces and covered area 9. Check piece area and topology at storage precision. Reject an unrepresentable contour with its location and allow an explicit simpler mask. A bounding rectangle would close the hole. Existing polygon and tile helpers cover the geometry work.

### Make approximation a reviewed choice

Default to a fixed triangle surface for static detail or an explicitly selected convex proxy for a moving body. Support hand-named pieces for openings. A direct hull only needs its normalized point set at runtime. For requested decomposition use the installed [Rapier collider operations](https://rapier.rs/docs/user_guides/javascript/colliders/) and the pinned package's `geometry/collider.js:1181` and `rapier_wasm3d.d.ts:1439`. Extract every child including its local rigid frame into body-local hull points. Keep the tool operation in an isolated worker using the backend's initialization and cleanup. In Bun a bare high-level import failed upon WASM use. The backend's explicit binding succeeded. Rebinding the live module would affect an open playtest.

A closed unit cube with eight vertices and twelve triangles yielded one direct hull with eight vertices and twelve faces. The default decomposition produced nine parts. Requests of 1, 2, 4 and 8 produced 4, 4, 7 and 9 parts respectively. Apply independent input bounds before expansion and check actual pieces, vertices, faces and bytes after generation. Report measured counts and limits. Cancellation interrupts isolated work and releases its memory. [CoACD](https://github.com/SarahWeiii/CoACD#compile-from-source) adds native tooling for a task already covered here. A new voxel solver primitive would require another shape contract across queries and previews.

### Publish a revision, then reuse it

1. Read a saved or session snapshot. Cache by selected source bytes, normalized recipe, profile and tool identities. Recompute the physical fingerprint from canonical output alone. A paint-only edit can miss the cache and still preserve replay identity.
2. Combine manual and baked 3D entries in the existing generated project module stage before loading authoring and resolving scene shapes. The recipe input is data independent of that module. Emit only the selected target's physical catalog. For 2D, materialize ordinary `Collider2D` children and verify their accepted recipe identity on build. Drop tool metadata from the game.
3. Compute a diff against prior accepted parts using authored keys or exact canonical geometry matches for anonymous pieces. Canonicalize compound order including local transforms. Require explicit remapping for ambiguous changed generated pieces with overrides. Match the stored baseline before changing managed fields. Preserve unrelated edits and reject dangling references.
4. Preview the candidate through the existing viewport shape buffers (`packages/tools/editor/src/client/viewport/physicsShapes.ts:107`) and planar handles. Acceptance checks the snapshot again and applies one undoable edit including recipe references, component edits and provenance. A stale result, undo or failed build cannot replace a complete publication. A fresh checkout regenerates accepted outputs and rejects drift.
5. Supply navigation with resolved fixed collider occurrences after scene expansion. Include body placement, part identity, geometry and layer selection. This handoff also works for authored shapes. A changed geometry catalog invalidates incompatible checkpoints through existing preflight checks.

## Risks / Trade-offs

- A dense or checkerboard mask can make convex splitting expensive → cap decoded pixels, perimeter and candidate vertices before triangulation, then check actual output. Preserve the prior publication on failure.
- Host and tool version drift → compare clean and warm builds across supported tool hosts. Cross-host hull ordering and worker cancellation under large assets are **UNVERIFIED**.
- A coarse proxy can move the playable edge → preview both the source and physical overlay and verify with real ray, sweep and controller probes.

## Migration Plan

Adopt one ramp and one masked prop through the real project operation. Retain hand-authored catalogs and existing tile collision. Compare editor, CLI, MCP, server, Web, WeChat, Douyin and desktop packaging on one revision. Run the delivery, arch and mask fixtures in [the checklist](tasks.md). Revert an adoption by restoring its accepted recipe and placements together and rebuilding the corresponding physical identity.
