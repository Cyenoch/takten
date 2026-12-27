# Proposal

## Why

A spatial HUD needs to place several hits in the same frame and distinguish an offscreen target from one behind the camera. Rebuilding a radar arc every time its angle changes wastes frame time.

## What Changes

- Project world points, displayed entities and sockets into the correct seat's HUD. Clamp indicators to usable space and pool occurrence-aware floating numbers.
- Let games position a hit value beside its projected point. Reserve space for its motion and keep each view's critical controls clear as the camera moves. Correct individual contributions to a total after rollback.
- Provide a paint-only visibility setter for retained HUD elements under otherwise static parents.
- Add retained arcs, sectors, dashed strokes, compiled paths, polylines and stroke icons. Update paint without rebuilding stable geometry.
- Preserve group opacity for shadowed text, avoid unrelated layout and expose the costs of real offscreen groups.

## Capabilities

### Modified Capabilities

- `system-ui-focus` — Place spatial anchors, indicators and simultaneous hit feedback.
- `system-ui-reactivity` — Define invalidation, clipping, inspection and restore behavior for retained HUD nodes.
- `system-rendering-shaders` — Render retained vectors and composite shadowed text with measurable accuracy and cost.

## Impact

Depends on #10 `record-spatial-pointer-and-camera-samples` for projection and published views. UI, text, build and backend owners migrate Frostline labels, hit feedback, radar arcs and shared drawing fixtures.

P0 #11 · G1–G2 · REQ-031, REQ-032, PERF-009. BUG-008 and PAIN-008 cover text composition and diagnostics. PAIN-009 and PERF-010 track the subscription work in #24.

## Non-Goals

General scalar subscriptions (`useField` and `useSceneField`), live portraits and map controls belong to #24. Seat routing, breakpoints and motion preferences belong to #18. Visibility policy remains with the game.
