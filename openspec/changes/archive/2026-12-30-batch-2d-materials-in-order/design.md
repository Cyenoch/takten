# Design

## Context

`render-pixi/src/shadedSprites.ts` limits a run to consecutive matching shader, source, map and blend. `pixels/workChecks.ts` provides the entry for controlled comparisons.

## Goals / Non-Goals

Render owns eligibility and split descriptions. Pixi owns submission and real draw counters. Atlas owns page grouping. Keep arbitrary custom programs on their correct submission path.

## Decisions

Use one compatible program family with per-sprite treatment selection and parameters for common tint, flash, opacity and mask operations. Allocate texture slots within the active device budget. Flush at order-sensitive boundaries, capacity, render destination and incompatible sampling changes. Sorting by texture would change Y-sorted translucent overlaps.

Feed observed co-use and texture residence into optional offline page planning. Keep per-asset color, filters, padding and unloading constraints. Report split reasons from the actual submission point. Compare a contiguous control, every-eighth treatment, alternating sources and a recorded production fight at equal coverage.

Profile WebGL2 across Web, WeChat and Douyin and WebGPU on supported browsers. Keep packing and rendering independent of simulation state changes.

## Risks / Trade-offs

Extra vertex attributes and branching can offset draw savings → require the draw limits in the delta and median warmed P95 CPU and valid GPU cost within 5% of the matched baseline over five 600-frame runs. Use highp fragments and ordered pixel controls.

## Migration Plan

Move eligible built-in effects and Eggsplode occlusion materials through the shared submission path. Refresh atlas manifests as one asset revision. Keep deliberately incompatible shader fixtures.
