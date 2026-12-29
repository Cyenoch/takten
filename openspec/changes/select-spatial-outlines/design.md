# Design

## Context

Model import preserves glTF extras but rewrites node names for animation. A source mesh may be shared by nodes or instanced. Each rendered World builds its own draws and can choose different detail geometry in each view. The current thin silhouette shadow stores a visible bit beside normals, so it cannot identify a part or a hidden surface. Reading pixels back for picking creates unnecessary work for a transient selection.

## Goals / Non-Goals

- Keep selection on live ECS entities. Reuse the actual view's transform, pose, mask test, clipping, color admission and depth. Preserve the ordinary opaque batch and the single pose evaluation.
- Generate the union's exterior, including independent visible and hidden opacity. Preserve constant physical width across perspective, orthographic, split and texture views.
- Keep lighting, the two-pixel artistic shadow, whole-view ink, stencil cutaways and gameplay interaction rules under their existing owners. Blended surfaces lack a single opaque depth and are excluded.

## Decisions

### Identity

`@takten/assets` validates part declarations at descriptor import and delivery. On a mesh-bearing node or primitive, `extras.taktenPart` names the whole primitive. On a primitive, `extras.taktenParts` lists sorted disjoint `{ part, start, count }` ranges in final index elements or nonindexed vertices. A primitive can supply one form, overriding the node default. Positions and lengths follow triangle boundaries. A name occupies 1–255 UTF-8 bytes. Authors transfer each name while joining geometry, before losing source ownership. Tagged ranges need a corresponding remap if a tool reorders indices.

Both loaders use glTF node and mesh-local primitive identity. Three r188's GLTFLoader assigns primitive associations at mesh creation. Its EXT_mesh_gpu_instancing path replaces each primitive in the original mesh order and drops that association. Use the validated mesh-local child slot only on this path (GLTFLoader.js lines 1801–1911 and 4055–4086). Materials, model paths, display names and geometric measurements carry no selection identity.

`@takten/graphics3d` expands active `Outline3D` requests along ChildOf within one World. The closest rule wins even when a parent has higher pixel priority. A direct named selection requires the selected part in that model scene. Subtrees filter by part across their descendants. Use the normal graphics storage policy. Frame code only reads ECS data.

### Selection pass

`@takten/render-pixi` intersects requests with the view's actual submitted color geometry. A separate mask uses the selected members or ranges of ordinary batches and borrows the displayed matrices, skin palette, morphs and coverage. The color and shadow geometry stay batched. The native build carries mesh-local primitive indices into the model packet. Native selection references submitted draws, index spans and the same joint palette.

Three r188's OutlinePass and OutlineNode use selected objects and blurred edges. The maintained postprocessing OutlineEffect also assigns visible and hidden colors per effect (pmndrs/postprocessing, a1f103559d15cf56cbcbb15d4373711b09418f3f, src/effects/OutlineEffect.js lines 35–73 and 175–220). They require grouping independent styles into separate passes and cannot address individual ranges within a submitted primitive. Reuse Three's material, draw-range and render-target APIs with the engine's own view inputs.

Use a depth-tested mask of the selected union, then propagate nearest seeds via jump flooding. Start at the largest power of two at most the rounded-up maximum width and halve through one. A start of four cannot reach the eighth pixel in three jumps of four, two and one. Store exact relative integer offsets with a reserved empty code in Web RGBA8 targets. The ±127 range fits guaranteed renderable targets on WebGL2 mini-game devices and keeps subpixel edge coverage independent of viewport size. Absolute half-float coordinates lose precision at large dimensions. The remaining channels identify a style sorted by priority, World and owner. Resolve exterior coverage as clamp(widthPixels + 1 - distance, 0, 1). Test foreground at both source and destination under the active depth convention. Blend the sRGB-authored color in linear premultiplied space after tone mapping and before camera display effects and output transfer.

### Lifetime

The view owns transient targets. The device owns reusable pass programs. Allocate only for eligible draws, account for storage in the existing physical ledger, and retire it on disable, resize, teardown or device replacement. Held views retain their published picture. No CPU readback or mutation of a shared renderer method is required.

## Risks / Trade-offs

- Occluded fragments can contaminate the visible line. Compare the seed against its own scene depth and the destination depth, with tests for full cover and both sides of partial cover.
- A shared model, a retained low-detail placement and a merged primitive can carry different identity. Bind ranges at load time and select against the admitted occurrence on every refreshed view.
- Full-screen distance passes cost bandwidth. Bound jumps by active width and measure cold, warm and idle multi-view cost and memory on actual renderers.
- Cross-backend sampling and output orientation can differ. Verify asymmetric geometry, transparent outputs, split views, high coordinates and skinned silhouettes by pixel readback.

## Migration Plan

Tag source roles during batching, move interaction state to the visible drawables, then remove the auxiliary model collection, camera-specific extrusion scripts and synchronized duplicates. Validate a re-exported part and live actor before retiring the old content. Deploy renderer and tagged content together. A rollback restores that pair together.
