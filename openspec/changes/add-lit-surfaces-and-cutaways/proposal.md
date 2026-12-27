# Proposal

## Why

A character behind a roof should be visible and selectable in one seat while another seat still sees the roof. Replacing an entire model material to fade it also discards authored details and breaks sharing.

## What Changes

- Give authors lit surface programs, independent texture transforms, sparse slot overrides and projected decals with receiver filters.
- Assign disjoint groups of marked surfaces to independent foci in one view. Apply the same coverage to depth, color and displayed picks, with an explicit shadow policy.
- Share six blend operations and ordered transparent instancing across surfaces, billboards, particles and effects.
- **BREAKING** Replace `spatial.setMaterial` and `clearMaterial` with component bindings and typed parameter writers.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` — Specify surface inheritance, lighting, decals and cutaway coverage for picking and shadows.
- `system-rendering-shaders` — Define material inputs, premultiplied blend equations and per-view ordering.

## Impact

Depends on #04 `retain-spatial-view-resources` and #05 `unify-linear-spatial-post-processing`. Graphics, render, build and backend owners migrate Frostline terrain and roof rendering, spatial effect materials, previews and pixel tests in one cutover.

P0 #06 · B3–B4 · REQ-001, REQ-002, REQ-003, PERF-004, PERF-005. Shared ownership covers PAIN-006 for material binding and BUG-003 and PERF-007 for retained actors.

## Non-Goals

Actor eviction and pool sizing belong to #04. Streaming, LOD selection (REQ-009), environment generation and gameplay line of sight are outside this proposal.
