# Tasks

## 1. Freeze the shared layout and prediction API

- [ ] 1.1 Export the typed declaration, host projection, client binding and fixed layout from `@takten/net`. Compile a shared game module against both role configurations and verify that mismatched command, private state and cue types fail at their use sites.
- [ ] 1.2 Compile ordered descriptors with the existing scalar and array codecs. Test exact view sizes, nonzero offsets, finite values, signed tie rounding, ranges, flags, enum ordinals and partial encode failure. Verify located errors and an intact destination.
- [ ] 1.3 Add typed public column selection to `replicate` and ordered reliable events to the prediction branch. Verify the minus 1.125 m fixture, excluded private fields, rejected local references and independent visibility for two recipients.
- [ ] 1.4 Freeze signatures and sizes with `replicate-authoritative-player-inputs`. Compare the 12-byte command and 112-byte Self with a second layout. Document the shared declaration and verify changing a field updates both codecs without a second table.
- [ ] 1.5 Compile `remoteMotion` from selected public fields and masks and include the resolved mapping in the fingerprint. Exercise two different layouts, all four phases with each contact value, missing components, private or invalid fields and overlapping masks. Verify equivalent samples, explicit absence and compatibility failure on a binding-only change.

## 2. Bind each App and validate both roles

- [ ] 2.1 Install the generated plugin and defer predicted transport subscription until binding. Exercise an already open connection, repeated and wrong-role bindings and two concurrent rooms. Verify one model per client and cleanup on close and scope interruption.
- [ ] 2.2 Integrate the declaration with the capability check and role-specific configuration. Reject conflicting sync plugins, rollback and deterministic flags, a second visibility filter, transfer of ownership and inconsistent rates. Verify that ordinary replication and offline replay still work.
- [ ] 2.3 Derive compatibility from rules, shared physical inputs and ordered semantics. Change an enum, event order, solver bytes, collision content and a visual texture separately. Verify only the intended changes invalidate a peer before control.
- [ ] 2.4 Report both roles through the existing build audit and CLI and MCP check. Exercise missing roles, duplicate slots, 14/15 components, 255/256 events, 255/256 text units, oversized frames, 16/32/63/64 seats and a server-only import. Compare located errors, target coverage and prior output retention.

## 3. Qualify the public workflow

- [ ] 3.1 Use the shared Frostline declaration and remove duplicated tables, fingerprints and filters. Build the server and Web, WeChat and Douyin clients on one revision. Compare negotiated identities with distinct release IDs and verify device-free audit and client import boundaries.
- [ ] 3.2 Rehearse a matched host and client revert with stale Hello refusal. Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive` and retain target and revision evidence.
