# Tasks

P0 #05 · B1–B2 · REQ-004, REQ-005, BUG-002, BUG-005, PERF-005. Shared checks cover BUG-001 and BUG-004 with #04. PAIN-006 and PERF-008 cover the layout and writer used here, with wider hot-path adoption in #16.

## 1. Compile the camera chain

- [x] 1.1 Extend the camera and post authoring schemas, migrate single-pass documents and keep inline values. Check camera fields, cross-World references and conflicting tone maps through editor and CLI diagnostics. (“Inspect a bad source”)
- [x] 1.2 Extend managed shader compilation and generated types. Exercise reachable and dead depth helpers, planar depth, missing entries and excessive layouts. Verify both backend variants, original source coordinates and retention of the last successful build. (“Compile a reachable depth helper”)
- [x] 1.3 Qualify HDR in target profiles and on real devices. Document the alternate threshold and layer options and verify both a successful fallback and a mandatory-HDR failure offline and at startup. (“An endpoint cannot blend floating-point color”)

## 2. Render and inspect one view

- [x] 2.1 Connect the spatial attachment to ordered scene and display passes. Compare 4 and 0.85 highlights at threshold 1, reorder two custom entries and check a disabled effect incurs no read. (“Highlight before exposure”)
- [x] 2.2 Implement final transfer and target decoding. Compare rotated, flipped and held gray patches across tiers, 0/0.25/1 coverage and two cameras against the specified quantization tolerances. (“Compare coverage across tiers”)
- [x] 2.3 Fuse eligible writes in the existing graph. Count writes and framebuffer churn for 600 warmed frames, then resize, restore and close 50 times. Verify live counts return to baseline and an exclusive 4K color image uses at most 64 MiB at base and 86 MiB with mips. (“One inexpensive target”)
- [x] 2.4 Bind actual inverse view projection and completed depth. Test split projection at DPR 1 and 2, orientation, clear depth and a subpixel roof round trip. Require zero copies without readers. (“Reproject a roof”)
- [x] 2.5 Implement typed entry-owned writers. Compare against static parameters, check idle and stale commits, and measure zero new Takten arrays or objects over 10,000 warmed updates of 22 scalars. (“Change two independent passes”)

## 3. Scale and migrate

- [x] 3.1 Implement fixed and adaptive sizing and report the timing source. Verify 8/60 sample thresholds, 30-frame cooldown, pause and focus exclusions, 4.2 MP cap and unchanged logical ray and label bounds. (“High density and adaptation”)
- [x] 3.2 Negotiate target samples and depth strategy. Request 4× with two consumers, verify actual samples, a single color resolve when needed, held cadence and transparent edges after device recovery. (“Resolve before reading”)
- [x] 3.3 Exercise entry bindings, single transfer and depth reconstruction with the split-view roof and highlight fixtures. Refresh generated docs and shader exports. Compare preview, CLI and MCP captures with game output, including the planar fixtures and Afterglow.
- [x] 3.4 Build Web, WeChat and Douyin, exercise WebGL2 and opt-in browser WebGPU separately, and record high-DPR JS p95 against 7.5 ms on the controlled trace. Compare hashes under scale changes. Run `bun run check`, `bun run test` and strict OpenSpec validation.

## Verification

- The WebKit optics suite passed 71 checks on WebGL2 and 70 on WebGPU after the review fixes. The 256 × 256 single-sample fixture measured two passes, zero opaque copies and stable framebuffer counts over 600 warmed frames. Resource counts returned to baseline after 50 resize, retirement and restore cycles.
- Temporary Afterglow and Cloudstep copies used automatic exposure and planar Bloom, colour adjustment and vignette, respectively. At seed 42, step 4 and 640 × 360, the game, CLI, MCP disk source and MCP live editor session produced byte-identical PNGs for each project. Afterglow also built for Web, WeChat and Douyin.
- A warmed 22-scalar writer ran 10,000 updates plus idle commits. JSC heap object-count deltas matched the empty sampling control (2 arrays and 101 objects), with zero new typed arrays, functions or lexical environments.
- The [controlled frame trace](../2026-12-31-measure-spatial-frame-costs/verification.md) at DPR 2 measured median-run JS frame p95 of 1.20 ms on WebKit WebGL2 and 1.24 ms on WebKit WebGPU with counters off, below 7.5 ms. This trace measures a fixed 32-box workload. The independent scaling fixture compared state hashes, screen rays and text bounds.
- The spatial device suite passed 122 checks on WebGL2 and 120 on WebGPU. Four stencil transitions recreated the linear attachment four times while retaining one display allocation. Releasing the view restored the original live target count and byte total. Both runs ended with zero live ledger entries.
