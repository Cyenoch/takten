# Tasks

## 1. Independent camera and shadow selection

- [x] 1.1 Add the shadow-only visibility field, authoring migration and documentation. Verify default and explicit scene values and generated component references.
- [x] 1.2 Apply the policy to both Web and native submissions. Test retained models, mixed batches, near-camera casters, shadow reach and disabled casting.

## 2. Building spaces

- [x] 2.1 Publish transformed room, slab, stair and opening data with stable building and floor identities. Test tilted parents, invalid inputs, balcony edges, shared landings and holes through multiple storeys.
- [x] 2.2 Derive local sections, physical cover and passage and sound transmission from the same data. Test connected and isolated rooms, door state, shafts and demolished panels, including weather clipping through a section. Document supported inputs and query costs.

## 3. Consumer migration and integration

- [x] 3.1 Migrate a station, a two-storey inn, a terrace and modular construction to the shared model. Verify section switching, independent shadow and weather coverage, contact heights and transmission after dismantling, rebuilding and restoring.
- [x] 3.2 Verify the integrated renderer and navigation changes with strict OpenSpec validation, workspace checks, the game suite and matched camera comparisons across WebGL2, WebGPU and native.

## 4. Editable grid navigation

- [x] 4.1 Address cells and straight queries by floor. Test overlapping passages, boundaries, carving, clearance and atomic grid reset.
- [x] 4.2 Route cells, world paths and flow fields through directed links with explicit landings. Verify costs, partial paths, displaced endpoints and local edits.
- [x] 4.3 Preserve floor identity through steering, avoidance, time slicing and manual traversal. Test interrupted crossings and compare restored step hashes with a fresh app.
- [x] 4.4 Publish component migrations and grid documentation. Verify generated references, single-storey callers and multi-storey delivery through live edits and save restoration.
