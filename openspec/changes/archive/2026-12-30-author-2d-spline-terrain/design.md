# Design

## Context

`features/path` provides Bézier geometry and curve sampling. Shapes, sprite meshes, static collision and navigation already consume geometric data.

## Goals / Non-Goals

Path owns curve evaluation. Scene owns the authored surface profile and bake references. Shapes owns mesh geometry. Physics and navigation own their own derived inputs. Keep terrain static between accepted scene edits.

## Decisions

Subdivide in world units with a declared chord-error bound and deterministic ordering. Share the contour, join rules and cumulative texture distance across edge strips, end caps, polygon fill, collision decomposition and navigation offsets. Independent screen-space tessellation for physics would vary with zoom.

Preview a drag using the affected segments and neighbors. Validate intersections, holes, winding and clearance, then atomically publish the reviewed result. Use existing Box2D and Rapier adapters for supported shapes. Freeze simulation geometry in project data and identify its revision in recordings.

Compile in desktop and browser tools. Check portable baked data on Web, WeChat and Douyin. Use deterministic math for geometry affecting step outcomes and leave the built-in physics backend feature-frozen.

## Risks / Trade-offs

Tight bends can overlap offset edges → identify the offending interval and hold the last valid output. Use fixtures with a maximum quarter-world-unit chord error and compare contacts within that error plus the declared backend contact tolerance.

## Migration Plan

Convert a side-scrolling hill, road and closed riverbank into editable sources. Retire their hand-matched fixture copies. Keep the last accepted geometry and profile as a single rollback revision.
