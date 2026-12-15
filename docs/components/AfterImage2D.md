# AfterImage2D

Component of @takten/sprite.

Leaves silhouettes behind a moving entity and the sprites below it (`ChildOf`), e.g. during a dash. Remove it to
stop; the ones that are there still fade. Only pictures: they are not in the World.

## Fields

- `color`: color as "#rrggbb". Default: `"#ffffff"`. 0xRRGGBB.
- `alpha`: number from 0 to 1. Default: `0.5`. Of a new one. It fades to 0.
- `seconds` (Fade time): number of at least 0 in s. Default: `0.25`. Simulated seconds until one is gone.
- `count`: integer from 1 to 20. Default: `5`. How many there are at the same time, spread evenly over `seconds`.

## Example

With the defaults:

```json
{
  "AfterImage2D": {}
}
```
