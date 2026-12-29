# Design

## Context

The character has one 90-joint rig and 46 takes. An ordinary model instance already owns the action clock, pose, socket transforms and material overrides. Replacing an entire skin changes the displayed resource, forces another clone and repeats the same body data. A carried tool already attaches to the solved hand. The item choices live in game state and are independently restorable.

## Goals and non-goals

Keep the default character usable in standard glTF tools. A game selects pieces from an authored model with one integer on its existing entity. The engine owns part visibility and batching. Artists own fit, colors and weights. Retargeting arbitrary rigs, cloth simulation and inventory rules are separate concerns.

## Decisions

- `@takten/assets` extends the named part ranges used for spatial selection. A range can require every bit of a mask and be covered by any bit of another mask. Unconditional ranges and untagged gaps stay visible. A fitted variant can depend on two or more items. The same selector produces compacted indices and ranges for both backends. A group with no visible triangles contributes no draw.
- `@takten/media` combines compatible indexed triangle parts on one skinned node during import. The source holds the default mesh and optional pieces in the same GLB. Each piece addresses the target joint palette. Merging preserves typed attributes and material slots. The compiler bounds the number of local index choices per submitted batch, independent of the number of choices on the character. Additional independent groups can use separate draws.
- glTF Transform 4.5.1 owns GLB parsing and serialization. Three r188 supplies `mergeGeometries` for compatible attribute layouts. The high-level glTF Transform `join` skips skins and `joinPrimitives` discards part metadata. Material-only variants cannot select different triangles. Keeping the range policy in Takten lets the model loader and the native publisher consume the same artifact without a second importer.
- `@takten/graphics3d` exposes `Model3D.outfit`, an unsigned 32-bit selection with zero as the authored default. Scene migration fills the default. `@takten/animation` remains the sole owner of controller poses and sockets. Changing a selection never changes the clock, source or scene. Game code supplies the current selection on restore and after entry. Simulation uses ordinary ECS state, with geometry work confined to publication or presentation.
- `@takten/render-pixi` prepares immutable geometry views sharing attributes for WebGL2, browser WebGPU and mini games. The displayed mesh keeps its skeleton and switches to the current view, including the remapped part ranges. A held pick retains the earlier immutable geometry. Explicit surface samples get a new location generation when the topology changes.
- `@takten/render-native` uses the same prepared index selection on the packed mesh. Native ABI 8 adds `tn_upload_spatial_indices` alongside the mesh upload. It creates an independently releasable mesh ID backed by shared vertex storage. The native host validates the source and index range and assigns an independent revision. Draw commands and per-frame submission remain batched.

## Risks and trade-offs

- Independent items can create a Cartesian product of full bodies. Partitioning at import and preparing bounded local index sets keeps geometry storage proportional to the supplied parts.
- Adjacent items may shift another part's index offset. Resolve the ranges against the compacted selection and invalidate saved surface locations with stale topology.
- A failed candidate may already own several allocations. Keep them under the model generation's existing admission and release paths, including held frame references and device recovery.

## Migration plan

Re-export the private character with part identities, compare its default and all combinations against the local source, then switch the game and lighting preview to the outfit selection. Remove the seven duplicate skins after verifying the actions, socket and visible geometry. Coordinate the host ABI version, package rebuild and final game integration with the other native consumers. Retain the original editable art and use the recorded pre-change files for rollback.
