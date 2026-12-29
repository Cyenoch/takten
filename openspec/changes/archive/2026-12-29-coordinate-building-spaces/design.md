# Building spaces

## Context

The scene plan already provides composed transforms for `Interior3D` and relative rectangular `Opening3D` faces. The indoor lighting pass selects a bounded subset per camera. A game can build or remove hundreds of small parts while running on a fixed step, even without a renderer. Camera selection and distance-based LOD do not describe the physical structure.

## Goals / Non-Goals

- Share one physical model of each occurrence among sectioning, shelter, inter-floor transmission, support and access queries. Keep authoring in ordinary scene data and construction in restorable game state.
- Leave scheduling, structural stability, permission to build, character movement, sound gains and material choices with their owners. Geometry in the graphics feature must also work without a device on Web, mini games and native hosts.

## Decisions

1. **Derive the query snapshot from data.** `@takten/graphics3d` owns transformed footprints and storeys, physical slabs, explicit openings, stair landings and section queries. Accept stable keys and the existing `@takten/math` affine basis. A slab is a transformed unit XZ patch. Several patches can bound a stair opening or courtyard. Resolve floor, room and part identity independently of world Y and source order. Share the support plane with ground queries. Reuse authored opening faces for windows and doors, with separate passage and sound values.
2. **Replace derived data on edits.** Reuse static placements per immutable scene, group construction by connected footprint, and rebuild the affected area's snapshot from committed parts on edits. A fresh or restored occurrence discards old identities and derived membership even when revision numbers coincide. Keep only source state in the ECS arena. Iterate by stable keys for ambiguous matches. Do no work per triangle or per particle to discover a roof. A static 2D bounding-box index alone cannot express storey membership, holes or portal transmission. Mesh ray queries require loaded visual geometry and miss entities without a model. The existing affine and grid operations cover the required geometry without a new dependency.
3. **Separate sections from transmission.** Select parts against a building and floor, retaining lower geometry so the actual slabs and depth test reveal holes. Use the same result when clipping projected weather against a revealed space. Physical weather hits and audio propagation use the solid planes and opening states even when the camera hides them. Keep camera-local `Cutaway3D` for fragment masks. A closed, shadow-only shell can coexist with an authored section cap.
4. **Use the existing submission paths.** Extend presentation-only `VisibilityRange3D` with `shadowOnly`, default false. Both Web rendering paths select color before instance batching. Native uses the existing shadow-only draw bit after projection has refreshed distance and depth. Retained models must observe changes to the new field. Keep camera near/far, independent shadow reach, layers, casting and ordinary visibility in force. Existing documents migrate to the new field defaults. A short distance threshold is unreliable when the camera lies within the bounds.
5. **Share world-space landings.** `@takten/navigation` owns route queries, obstacle updates and the lifecycle of floor transitions. A game feeds the same landing positions and floor numbers to the navigation and building APIs. Neither package needs to own the other package's runtime.

## Risks / Trade-offs

- A removed upper room could leave a stale shelter or an opening aimed at a recycled ID. Build each snapshot from a coherent, validated set and bind display entities to the current occurrence only.
- A full model can have a different shadow silhouette from its section cap. Submit the intact caster and keep replacement skin geometry color-only.
- Restore can branch at the same revision number. Invalidate presentation on the world's restore count and derive fixed-step queries only from the restored inputs.

## Migration Plan

Move existing building models, floors, apertures, stairs and runtime panels onto the shared queries. Replace distance-based shell hiding, per-system roof extents and translated floor coordinates. Exercise the change with a two-storey station, an inn with an exposed balcony, a walkable roof, editable multi-storey structures and save/restore. Revert the coordinated consumer and engine changes together if a backend cannot reproduce the same section.

## Navigation on overlapping floors

The editable grid in `@takten/navigation` stores one plane of cells per floor in its existing Arena resources. Column and row are local to a plane. Every plane shares the same origin and cell size. Traversal masks keep their existing meaning. A flight has two real horizontal endpoints with independent floor indices. Its cost uses the horizontal span and authored toll. This also permits lifts with identical horizontal endpoints. Games derive both the physical passage and its link from the same landing geometry.

A walking segment stays on its departure floor. The link search keys landings by position and floor, so smoothing and cost limits preserve required crossings. Flow fields use the same cells and directed edges. The fixed-step movement owner records the current floor, pending goal, link destination and path corners in the Arena. Manual completion commits the destination floor. A removed link or cut landing cancels the crossing on the departure floor. Clearance, visibility tests for walking, carved obstacles and avoidance use the corresponding plane.

The baked spatial mesh serves 3D collision surfaces. Rebuilding mesh tiles for a door or moving chair would replace cheap cell edits and require a second set of work budgets for grid callers. The existing grid scheduler, path workspace, field repair and restore hooks already support these edits across Web and mini-game targets. The additional storage scales with configured cells and agent capacity. Validate reset capacity before altering the map. Migrate scene data with ground-floor defaults and regenerate component documentation. Existing binary snapshots follow the normal schema compatibility checks.
