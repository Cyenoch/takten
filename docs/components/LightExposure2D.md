# LightExposure2D

Component of @takten/light2d.

All the light of the scene together: ambient light and lamps, on every world layer. One entity of the scene has it;
of several enabled ones the first counts. Without any, the defaults here hold.

## Fields

- `enabled`: true or false. Default: `true`.
- `exposure`: number. Default: `0`. Stops: -1 halves the light, +1 doubles it.
- `limit` (Maximum brightness): number from 1 to 2. Default: `1.25`. How bright the picture gets at most, where 1 is as it was drawn and 2 the most there is. Light up to 1 stays as it is. Above, it comes closer and closer to the limit and keeps its colour, so that lamps can overlap.

## Example

From the preset Exposure (`light2d/exposure`):

```json
{
  "LightExposure2D": {}
}
```
