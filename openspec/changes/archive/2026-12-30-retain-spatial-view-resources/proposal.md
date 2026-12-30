# Proposal

## Why

Hiding an actor briefly can cost another skeleton clone when it returns. Offscreen targets and ordinary color textures also need measurable lifetimes so a held portrait stays valid while the next picture is drawn.

## What Changes

- Retain published versions for active readers and reuse compatible attachments and framebuffer objects across frames. Attribute each physical allocation once.
- Keep hidden actors within explicit time and memory limits, pool instance capacity and preserve transparent order and picking across cameras.
- Share eligible eight-bit textures and expose conversion, upload and fallback costs.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` — Separate actor residency from visibility and preserve selection and ordering in retained batches.
- `system-rendering-shaders` — Control attachment leases, texture versions, device recovery and steady-state allocation cost.

## Impact

P0 Wave 1, change 04, B1 and B4, after change 01. BUG-001, BUG-003, BUG-004, PERF-004, PERF-005 and the residency part of PERF-007 affect render, graphics3d and render-pixi. The resource descriptors feed later color and material work.

## Non-Goals

Change 05 owns tone mapping, HDR Bloom, post-processing and sample policy (BUG-002, BUG-005). Change 06 owns cutaways and per-slot materials (REQ-002), change 09 owns particle recipes (REQ-020), and change 16 owns streaming and LOD (REQ-009).
