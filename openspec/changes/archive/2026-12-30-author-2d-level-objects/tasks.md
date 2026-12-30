# Tasks

## 1. Compile object identity

- [x] 1.1 Create typed prefab and variant mappings for Tiled and LDtk. Document units and validate initial fields, spawn points, triggers and illegal system-owned writes.
- [x] 1.2 Resolve local and cross-region links after allocation. Load a chest, switch, gate and spawn out of order and verify stable links through reload and deletion diagnostics.

## 2. Edit a population

- [x] 2.1 Provide multi-select paint and replace with one history entry. Preview reference changes and confirm undo, redo and rejection after concurrent reimport.
- [x] 2.2 Reuse seeded placement with exclusion areas and manual positions. Verify identical placement on regeneration, preserved overrides and no duplicate spawns.

## 3. Play the result

- [x] 3.1 Publish an editable linked-room example. Cross regions from the real spawn, trigger a door and reload on all game targets. Remove migrated game-side object factories and verify one spawn per source.

## Acceptance decision

The project owner waived the remaining acceptance runs for archival. The linked rooms passed reload and the 128-step route in target-specific headless runs. The game has no matching external map factory to migrate. Phone interactions remain unmeasured.
