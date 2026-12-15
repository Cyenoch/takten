# TileFocus

Component of @takten/tilemap.

Put it on players and whatever else has to collide far from them: as soon as one entity has it, only chunks near
such an entity are solid and have occluders. Everything else out there falls through floors, and rays pass.
Layers of generated maps have none at all without it, and no ground for navigation either.

## Fields

- `chunks`: integer from 0 to 32. Default: `2`. How many chunks of 32x32 cells around the entity's own, in each direction. They go one chunk later than they come.

## Example

With the defaults:

```json
{
  "TileFocus": {}
}
```
