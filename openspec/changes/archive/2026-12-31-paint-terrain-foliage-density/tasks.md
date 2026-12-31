# Tasks

## 1. Share terrain density with seeded scatter

- [x] 1.1 Extend terrain reading, editing and serialization. Round-trip a legacy grid and a painted non-square grid. Locate invalid samples at import and verify that raising terrain and painting tint preserve density.
- [x] 1.2 Expose and document the density sampler with a runnable `scatterSurface` example. Compare triangle interiors, diagonal, perimeter and points beyond the grid. Compare one region with two adjacent regions and check surviving poses after thinning.

## 2. Paint and preview

- [x] 2.1 Extend the existing stroke command and regenerate its reference. Verify paint, erase, interrupted paths, zero strength and undo through the public command using a cropped tile.
- [x] 2.2 Add density and the placement preview to the terrain tool. Compare a rotated tile and a second use of the source. Verify cancellation, one-step undo and save/reopen against the same seeded placements.
- [x] 2.3 Document the brush in the editor guide. Exercise the example in Play and from saved inputs. Compare terrain query results and replay hashes before and after a density-only stroke, then change a height to exercise the existing compatibility check.
