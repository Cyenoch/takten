# Design

## Context

`features/light2d/src/lighting.ts` allocates shadow rows before view filtering. In `render-pixi`, shaded color evaluates the effect while the normal pass can still use original texture alpha.

## Goals / Non-Goals

Light2D owns view admission. Render owns material coverage. Pixi implements both shader paths. The fixes have separate reproductions and can be developed independently.

## Decisions

Intersect the current view and eligible receiver layers before bounded selection. Use a stable tie key and invalidate reused rows on light, mask, occluder or view changes. Increasing the global budget merely moves the point of failure.

Use the same material coverage evaluation for color and normal accumulation, including UV transforms, alpha factors and masks. For effects that need prior scene color, bind the same frozen input or reuse its evaluated coverage. Preserve premultiplication and avoid evaluating a time-varying input twice. Use explicit highp in GLSL fragments.

Web, WeChat and Douyin use WebGL2, with opt-in WebGPU tested on supported Web devices. Presentation reads the fixed-step state without changing it.

## Risks / Trade-offs

Additional coverage work can grow bandwidth → measure full and cutout sprites and keep the ordinary sprite fast path. Compare each backend to its own hidden-foreground control within one 8-bit channel unit.

## Migration Plan

Update shader preparation, backend fixtures and production lighting together. Retain the isolated wall and two-point normal comparison as regression controls on device recreation.
