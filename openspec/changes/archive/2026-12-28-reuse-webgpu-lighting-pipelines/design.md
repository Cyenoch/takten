# Design

## Context

Three.js r188's `LightsNode.customCacheKey` includes light IDs. Its shader builder also interleaves material lighting nodes and scene lights by IDs from independent counters. Rebuilding the scene can therefore change the order of otherwise identical lighting terms. On WebGPU, `Bindings.getSharedBindGroup` sorts shared uniforms by node ID. Recreating cascade uniforms after a depth target retires can produce a second uniform layout.

## Goals / Non-Goals

Keep the shader inputs stable through camera movement and temporary shadow changes. First use of a material, a new light type, a different shadow configuration, device replacement and changes to geometry can still require compilation. The existing model preparation and readiness contracts remain responsible for their own passes.

## Decisions

- `@takten/render-pixi` uses Three's `DynamicLightsNode` for the local lights selected by the current per-view budget. The addon packs their data in render uniforms and evaluates lighting using the material's lighting model. Its default per-light path handles shadow casters and projected spots. Applying the addon to every light would also cap directional and hemisphere lights at eight and four respectively.
- Derive array capacity from the highest existing local light limit. Continue ranking, culling, assigning shadows and tracking omitted lights in the existing view selection. The lighting manager saves and restores the complete list for nested shadow passes and owns the scene nodes for disposal.
- Group analytic lights before material terms, preserving order within each group. Keep the cascade uniform nodes on the light's shadow node as long as its configuration is valid. Depth texture allocation and disposal still follow shadow visibility.
- Leave compilation and resource validation to Three, including its async preparation path. A cache that retained retired GPU objects would need to duplicate the renderer's lifetime rules.

## Risks / Trade-offs

- Uniform arrays add bindings and a loop for participating light types. Exercise mixed lights at the high-tier limit, then remove all of them and verify a dark receiver.
- Reordering additive lighting can change rounding. Compare matched high-quality frames, camera transforms and simulation hashes on both web backends.
- System shader caches and scheduling affect startup timing. Measure natural RAF intervals separately from API return times and asynchronous GPU completion. Count new pipelines as a cache-independent regression check.

## Migration Plan

The WebGPU renderer initializes its lighting manager for each device generation. This presentation-only change uses existing authored data and simulation state. The portable WebGL2 path retains its current lighting implementation. Reverting the renderer changes restores the previous pipeline selection.
