# Tasks

## 1. Freeze the shared layout and prediction API

- [x] 1.1 Export the typed declaration, host projection, client binding and fixed layout from `@takten/net`. Compile a shared game module against both role configurations and verify that mismatched command, private state and cue types fail at their use sites.
- [x] 1.2 Compile ordered descriptors with the existing scalar and array codecs. Test exact view sizes, nonzero offsets, finite values, signed tie rounding, ranges, flags, enum ordinals and partial encode failure. Verify located errors and an intact destination.
- [x] 1.3 Add typed public column selection to `replicate` and ordered reliable events to the prediction branch. Verify the minus 1.125 m fixture, excluded private fields, rejected local references and independent visibility for two recipients.
- [x] 1.4 Freeze signatures and sizes with `replicate-authoritative-player-inputs`. Compare the 12-byte command and 112-byte Self with a second layout. Document the shared declaration and verify changing a field updates both codecs without a second table.
- [x] 1.5 Compile `remoteMotion` from selected public fields and masks and include the resolved mapping in the fingerprint. Exercise two different layouts, all four phases with each contact value, missing components, private or invalid fields and overlapping masks. Verify equivalent samples, explicit absence and compatibility failure on a binding-only change.

## 2. Bind each App and validate both roles

- [x] 2.1 Install the generated plugin and defer predicted transport subscription until binding. Exercise an already open connection, repeated and wrong-role bindings and two concurrent rooms. Verify one model per client and cleanup on close and scope interruption.
- [x] 2.2 Integrate the declaration with the capability check and role-specific configuration. Reject conflicting sync plugins, rollback and deterministic flags, a second visibility filter, transfer of ownership and inconsistent rates. Verify that ordinary replication and offline replay still work.
- [x] 2.3 Derive compatibility from rules, shared physical inputs and ordered semantics. Change an enum, event order, solver bytes, collision content and a visual texture separately. Verify only the intended changes invalidate a peer before control.
- [x] 2.4 Report both roles through the existing build audit and CLI and MCP check. Exercise missing roles, duplicate slots, 14/15 components, 255/256 events, 255/256 text units, oversized frames, 16/32/63/64 seats and a server-only import. Compare located errors, target coverage and prior output retention.

## 3. Qualify the public workflow

- [x] 3.1 Use the shared Frostline declaration and remove duplicated tables, fingerprints and filters. Build the server and Web, WeChat and Douyin clients on one revision. Compare negotiated identities with distinct release IDs and verify device-free audit and client import boundaries.
- [x] 3.2 Rehearse a matched host and client revert with stale Hello refusal. Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive` and retain target and revision evidence.

## Verification evidence

- CLI disk check and MCP snapshot check both returned `world/predicted/1606204412` for both roles on Web, WeChat and Douyin. Both rejected 64 remote players at `src/online.ts`, `/prediction/host`, with the selected revision and the 1–63 range.
- Builds pinned to revision `3c1d75d286df68d13e9ca76818ce068881c1e2860005d21e39b69ab659d0f59e` produced server `49db893d67cf1deb`, Web `9dded9e340825c29`, WeChat `125a8aae83427375` and Douyin `69f9ef54606ccf70`. The two mini-game main packages used 4,165,314 and 4,165,111 bytes respectively, above the 4,000,000-byte project budget and below the 4,194,304-byte host limit.
- In an isolated project copy, replacing the tracer texture changed the Web ID to `bd4c3d60fda4897b` with the same wire identity. Changing the fixed floor extent changed the wire identity to `world/predicted/2918565450`. Restoring both files reproduced the original IDs. The Rapier replacement test in `wasmImports.test.ts` rejected a modified valid module before publication.
- A local matched v1 → v2 → v1 session rehearsal accepted sequence one on each pair and refused the other version before control. The built room entry also accepted two matching clients and rejected a third with stale collision inputs.
- `bun run check` and strict OpenSpec validation passed. `CI=true TAKTEN_TEST_PARTITION_TIMEOUT_MS=0 bun run test` completed with 7,805 passes, 16 skips and no failures across the workspace, editor and Effect partitions.
