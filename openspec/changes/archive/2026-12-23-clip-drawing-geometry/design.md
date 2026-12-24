# Design

## Context

Pixi already measures drawing positions for draw ordering. Its clip decision runs before the descendant paint pass and shares a classifier with headless inspection. A layout rectangle alone can understate the painted area.

## Goals / Non-Goals

Make custom geometry obey the current overflow contract and retain the cheap contained case. Keep layout, input hit regions and simulation independent of mesh extents.

## Decisions

`@takten/ui` computes local bounds when the reactive drawing produces a mesh. The shared classifier uses the enclosing transform and the same corner tests as other meshes. Pixi reuses these bounds for draw order. This moves the existing scan out of backend repaints and avoids duplicating triangle clipping in games. Pixi's own display bounds become available too late for the shared classifier.

The change covers Web, WeChat, Douyin and headless inspection. Native rendering retains its existing overflow implementation. Presentation data stays outside deterministic simulation and rollback. The owning UI constructor populates the internal bounds for all callers.

## Risks / Trade-offs

An axis-aligned bound can conservatively request a mask when the actual triangles miss a corner. The contained case should continue to skip the mask. Replacing a drawing with empty geometry must clear the previous extent.
