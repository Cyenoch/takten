# Proposal

## Why

A short interval between callbacks tells a game developer little about who drew a frame. An earlier frame audit counted roughly 100 framebuffer creations and deletions per second. Identifying the responsible pass requires its allocation history and surviving readers.

## What Changes

- Join frame requests, actual App frames, committed steps, screen presents, per-view submissions and available GPU samples in one bounded history.
- Trace physical allocations and leases on demand. Show capacity crossings, snapshot contributors and comparable replay measurements with explicit gaps in evidence.
- Show which submitted spatial groups account for the most draws and uploads. Compare early and late playback of the same mobile workload and report interruptions separately.

## Capabilities

### Modified Capabilities

- `module-playtest-replay` — Inspect a frame, its timing sources, workload and resource pressure without disturbing replay.
- `system-rendering-shaders` — Attribute passes, physical memory and allocation lifetimes to the originating view and device generation.

## Impact

P0 Wave 0, change 01, H3 and the capacity portion of A4. This supplies evidence for BUG-001, BUG-010, PAIN-004 and PERF-001 through PERF-010. Core, platform, ECS, rendering, debug and the benchmark runner share one capture path. Changes 03, 04, 07 and 12 consume these measurements.

## Non-Goals

Driver replacement or enforcement belongs to change 26 after attribution. Rotation helpers (REQ-014) belong to change 23. Individual workload optimizations and raising capacity limits are outside this measurement change.
