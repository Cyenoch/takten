# Tasks

P0 #05 · B1–B2 · REQ-004, REQ-005, BUG-002, BUG-005, PERF-005. Shared checks cover BUG-001 and BUG-004 with #04. PAIN-006 and PERF-008 cover the layout and writer used here, with wider hot-path adoption in #16.

## 1. Compile the camera chain

- [ ] 1.1 Extend the camera and post authoring schemas, migrate single-pass documents and keep inline values. Check camera fields, cross-World references and conflicting tone maps through editor and CLI diagnostics. (“Inspect a bad source”)
- [ ] 1.2 Extend managed shader compilation and generated types. Exercise reachable and dead depth helpers, planar depth, missing entries and excessive layouts. Verify both backend variants, original source coordinates and retention of the last successful build. (“Compile a reachable depth helper”)
- [ ] 1.3 Qualify HDR in target profiles and on real devices. Document the alternate threshold and layer options and verify both a successful fallback and a mandatory-HDR failure offline and at startup. (“An endpoint cannot blend floating-point color”)

## 2. Render and inspect one view

- [ ] 2.1 Connect the spatial attachment to ordered scene and display passes. Compare 4 and 0.85 highlights at threshold 1, reorder two custom entries and check a disabled effect incurs no read. (“Highlight before exposure”)
- [ ] 2.2 Implement final transfer and target decoding. Compare rotated, flipped and held gray patches across tiers, 0/0.25/1 coverage and two cameras against the specified quantization tolerances. (“Compare coverage across tiers”)
- [ ] 2.3 Fuse eligible writes in the existing graph. Count writes and framebuffer churn for 600 warmed frames, then resize, restore and close 50 times. Verify live counts return to baseline and an exclusive 4K color image uses at most 64 MiB at base and 86 MiB with mips. (“One inexpensive target”)
- [ ] 2.4 Bind actual inverse view projection and completed depth. Test split projection at DPR 1 and 2, orientation, clear depth and a subpixel roof round trip. Require zero copies without readers. (“Reproject a roof”)
- [ ] 2.5 Implement typed entry-owned writers. Compare against static parameters, check idle and stale commits, and measure zero new Takten arrays or objects over 10,000 warmed updates of 22 scalars. (“Change two independent passes”)

## 3. Scale and migrate

- [ ] 3.1 Implement fixed and adaptive sizing and report the timing source. Verify 8/60 sample thresholds, 30-frame cooldown, pause and focus exclusions, 4.2 MP cap and unchanged logical ray and label bounds. (“High density and adaptation”)
- [ ] 3.2 Negotiate target samples and depth strategy. Request 4× with two consumers, verify actual samples, a single color resolve when needed, held cadence and transparent edges after device recovery. (“Resolve before reading”)
- [ ] 3.3 Migrate Frostline weather and remove redundant transfer and planar reconstruction. Refresh generated docs and shader exports. Compare preview, CLI and MCP captures with game output, including planar Lampwright and applicable Eggsplode effects.
- [ ] 3.4 Build Web, WeChat and Douyin, exercise WebGL2 and opt-in browser WebGPU separately, and record high-DPR JS p95 against 7.5 ms on the controlled trace. Compare hashes under scale changes. Run `bun run check`, `bun run test` and strict OpenSpec validation.
