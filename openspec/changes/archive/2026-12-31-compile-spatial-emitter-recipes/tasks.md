# Tasks

P0 #09 · E1 · REQ-020, REQ-003, PAIN-005. PERF-004 applies to transparent batch ordering.

## 1. Compile the authoring route

- [x] 1.1 Implement typed recipes, editor and VFX references and sparse emitters through the existing program stages. Document units and seed ownership. Compare point, cone and sphere births in both spaces with a full program at equal ticks. (“Repeat a moving emitter”)
- [x] 1.2 Validate curves, units, capacities, model slots and renderer attributes before binding. Check malformed recipes and unresolved beam and ribbon vectors through project checks and preview with exact source paths. (“Reject a bad recipe”)
- [x] 1.3 Expose cancellable bursts and active, rate and clock controls. Verify scaled and real holds, repeated cancellation, leaving a scene and reusing an emitter slot with different overrides. (“Pause or cancel an emitter”)

## 2. Resolve contacts and draw shared rows

- [x] 2.1 Implement bounded plane and read-only sweep response. Compare impact time, friction, restitution and contact/death order. Test missing tick history with and without an authored alternative and confirm identical gameplay hashes. (“Bounce before death”, “Query history unavailable”)
- [x] 2.2 Bind shared rows to all five visual forms. Compare two opposite views, culling, picks, endpoints and ribbon continuity before and after loss. Confirm one program advance and release after the final play. (“Limit copies and restore the display”, “Orbit and replace the device”)
- [x] 2.3 Replace drawable reservations and shares in render, VFX, preview and backend paths. Compare 25 + 25 compatible copies against incompatible high-triangle models and reconcile per-view draws with the actual batch and instance limits. (“Separate copies from submissions”)
- [x] 2.4 Implement shared tier admission and even ring placement. Compete ordinary and composed births for the final slots and verify priority, existing occupants, coverage and distinct cull and rejection counts. (“Reduce quality under load”, “Share the last slots”)
- [x] 2.5 Expose measured costs in profile and frame reports. Check unavailable timing, shared draws, trails, lights, query work, history and capture bytes against real submissions without charging shared rows twice. (“Check timing provenance”)

## 3. Adopt and verify

- [x] 3.1 Build a standalone playable 3D emitter example using the public registration and playback path. Trigger both 25-copy groups, cancel during a tail and replay after reset at low tier. Check all 50 visible copies and the reported submissions. (“Play two bursts through the example”)
- [x] 3.2 Migrate profile data, retire duplicated pools and copy clamps in adopted sources and regenerate docs. Replay all six actions in the renderer encounter fixture and compare simultaneous burst loads, layer costs and unaffected event counts.
- [x] 3.3 Check and build the independent example for Web, WeChat and Douyin. Exercise WebGL2 and opt-in browser WebGPU through restore with interaction intact and compare headless hashes. Run `bun run check`, `bun run test` and strict OpenSpec validation.
