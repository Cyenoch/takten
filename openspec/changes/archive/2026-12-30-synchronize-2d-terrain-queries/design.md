# Design

## Context

`features/tilemap/src/navigation.ts` sets up a finite grid from drawn bounds, then uses source identity and endless focus to decide when setup changes. Dirty cells outside the old extent can be clipped away.

## Goals / Non-Goals

Tilemap determines the committed world footprint. Navigation owns grid state, queued work, clearance and caches. Endless focus windows and polygon mesh navigation keep their respective rules.

## Decisions

Compare the union of finite contributors, grid alignment and empty state at the existing commit boundary. When unchanged, process the normal dirty chunks. When changed, reset the affected grid through its owner and repopulate in stable order before queries resume. Resetting on every paint discards useful work.

Read the ordered sources before agents steer and again at the tilemap phase after update commands flush. Removing a component or destroying a layer can change the set without dirtying a single chunk. Clear the saved endless window when the last focus leaves. An empty window uses the same single blocked cell as empty finite terrain.

Tile set replacement follows the world's layer references, including restored layers whose live caches have yet to load. Recompute the winning definition of each area in layer order on a source change or full invalidation. Navigation retains the configured values and a mask for the fields explicitly set by the game in the Arena. A game edit wins for that field, followed by the last contributing tile set, then the configured value. Notify the existing navigation device when effective values change so its area comparison also invalidates flow fields and searches.

Rebuild affected path data from world coordinates. Expire superseded jobs and reproject surviving endpoints, including agents that keep their current goals. Keep required state in the Arena or reconstruct it on restore before the next query. Compare collision and shadow publication against the same edit revision.

Exercise Box2D and supported Rapier configurations on Web, WeChat and Douyin. Use fixed steps, deterministic math and stable layer traversal independent of rendering.

## Risks / Trade-offs

Shrinking onto empty space can leave a valid-looking old grid → exercise empty, regrowth, layer removal and off-origin cases against fresh construction and track rebuild counts.

## Migration Plan

Update public finite-grid examples, editing documentation and building workloads together. Restore matched simulation and replay revisions if grid results change.
