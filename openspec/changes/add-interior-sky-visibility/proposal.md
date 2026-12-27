# Proposal

## Why

A floor seen through a doorway receives the same outdoor sky as the road. A camera can see both at once, and moving actors must acquire the lighting of the space they occupy.

## What Changes

- Let authors set the fraction of incident sky light retained inside a transformed `Interior3D` and the falloff distance of each outward `Opening3D`.
- Evaluate each lit fragment against the active rooms, including fragments of a single surface or instance that straddles a doorway. Preserve direct lighting, emitted light and coverage.
- Bound the room and opening work for each camera and quality tier. Ease crowded perspective views through both limits as the camera moves or turns. Reuse the spatial material path for preparation, display, captures and recovery.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` gains local control of diffuse and reflected skylight through existing presentation components on WebGL2 and WebGPU.

## Impact

`@takten/graphics3d` owns the fields and scene validation. `@takten/render-pixi` selects volumes and applies visibility in linear lighting. Existing scenes get a neutral multiplier. The scene retains its existing camera, lights, geometry, depth and visibility policies.
