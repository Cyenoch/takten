# Tasks

## 1. Trace provenance

- [x] 1.1 Extend the resolver's on-demand field tracing and document the result shape. Test a default, base, variant and nested override chain including false, zero and absent values.
- [x] 1.2 Attach stable source locations and permitted targets using the registry and command locator. Verify revert reveals the inherited value and a removed part reports the broken override path.

## 2. Compute draft impact

- [x] 2.1 Compare the complete preview draft with its baseline over old and new dependents. Test nested shared references, removed parts, renamed files, local conversion and two writes cancelling each other.
- [x] 2.2 Report direct writes, protected overrides, ownership-only changes and actual before/after values. Use the eight-lamp fixture to assert one written prefab, seven changed fields and one retained override at 600.
- [x] 2.3 Expose paged results through session, CLI and MCP with example requests. Check deterministic two-item pages, cancellation, stale cursors and an incomplete scan with zero matches so far.

## 3. Use the result in the Inspector

- [x] 3.1 Add source navigation, local override, revert and shared-apply previews beside applicable fields. Verify cancellation restores selection and a stale apply retains the proposed input for review.
- [x] 3.2 Apply the reviewed Lampwright change, compare all resolved values with the prediction and undo to byte-identical sources. Repeat through an agent and confirm both surfaces identify the same stable occurrences.
