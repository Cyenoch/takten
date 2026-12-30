# Tasks

## 1. Route writes to their owner

- [x] 1.1 Reproduce the two-cell Tiled paint followed by `takten types` and add an equivalent LDtk fixture. Assert that preview, direct edit, paste and batch paths agree through editor, CLI and MCP.
- [x] 1.2 Expose ownership and allowed actions in content discovery. Reject an entire mixed-authority batch and verify original bytes and error locations.
- [x] 1.3 Implement native detachment with reference remapping. Verify undo, redo, reload and independent changes upstream. Document both routes.

## 2. Preserve author intent

- [x] 2.1 Persist baseline identity, replacements and deletions. Exercise [1,2] → [2,2] → [2,3], renamed layers, reordered duplicate names and conflicting upstream edits.
- [x] 2.2 Stage map, tileset, sidecar and reference updates together. Inject an interruption and a concurrent edit, then confirm recovery and idempotent retry.
- [x] 2.3 Add legacy dry-run comparison and a loss review. Verify an unexplained local addition survives automatic build and type generation until resolved.

## 3. Exercise production imports

- [x] 3.1 Regenerate a real project twice from a clean checkout. Compare effective maps on all targets and check that native and seeded conversion workflows still round-trip.
