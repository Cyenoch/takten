# Proposal

## Why

Spatial effects can receive an already encoded picture, shifting midtones across quality tiers and clipping highlights before Bloom. A high-density canvas also makes the world expensive when only the interface needs that resolution.

## What Changes

- Give each camera one linear path through scene effects, Bloom, exposure, tone mapping and display effects. Publish once to the screen or a named texture.
- Stack ordered post programs with declared color, depth and world-position inputs. Locate shader errors at their source and report the selected fallback.
- Let games cap world pixels, scale individual effects and request multisampling independently of UI resolution.
- **BREAKING** Spatial custom passes consume linear premultiplied color. Recompile their sources and remove manual display conversions.

## Capabilities

### Modified Capabilities

- `system-rendering-shaders` — Define stage ordering, transfer, projection, typed parameter updates and per-view resolution and sample policy.
- `module-build-packaging` — Compile managed post programs ahead of time and qualify the selected target and device.

## Impact

Depends on #04 `retain-spatial-view-resources` for attachment ownership and reporting. Render, the Pixi backend and build tools migrate camera effects, including the spatial optics fixtures, and update generated shader declarations and pixel fixtures together.

P0 #05 · B1–B2 · REQ-004, REQ-005, BUG-002, BUG-005, PERF-005. Shared checks cover BUG-001 and BUG-004 with #04. PAIN-006 and PERF-008 cover the layout and writer used here, with wider hot-path adoption in #16.

## Non-Goals

Pool ownership, general texture conversion and residency belong to #04. Lit material behavior belongs to #06. Environment streaming and arbitrary single-channel masks remain separate changes.
