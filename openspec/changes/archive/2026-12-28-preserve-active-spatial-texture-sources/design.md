# Design

## Context

Pixi tracks image activity on access to the source texture. A spatial cache hit reads a derived texture, so Pixi can unload its source and invalidate the conversion and filtered lighting. Spatial work can also precede Pixi's first render after a pause, when the previous render timestamp is stale.

## Decisions

- Synchronize Pixi's clock once when preparing a spatial view, before sampling its images. Display, offscreen targets, warmup and screenshot replay all prepare views. A screenshot can replay the displayed scene after a pause without starting a new frame.
- Refresh the source on cached reads through the WebGL2 and WebGPU texture accessors in `@takten/render-pixi`. These accessors already handle shared images and atlas sources. Re-registering textures with a second collector would duplicate ownership.
- A single presentation can submit a clear, named targets and several camera views through separate Pixi renders. Dispatch Pixi's scheduled collection hook once after the whole spatial frame or screenshot. Keep each render's activity tracking and GPU submission in place. Standalone Pixi renders retain their own collection boundary.
- Keep idle removal, source events, held reads and device cleanup with their existing owners. The change is confined to presentation and requires no simulation or asset migration.

## Risks / Trade-offs

A source shared between views can receive several lookups. Keep them allocation-free for resident images and check both backends for stable pixels, filtered lighting and idle reclamation.

Pixi exports the system runners used by this backend but marks them internal. Exercise the real scheduler on both backends so changes in its dispatch contract surface during dependency upgrades.
