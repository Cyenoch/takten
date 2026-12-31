# WaterDisturber3D

Component of @takten/graphics3d.

Disturb nearby water on entry and while moving. Uses the displayed Transform3D.

## Fields

- `radius` (Contact radius): number of at least 0.001 in m. Default: `0.35`. Contact radius in world metres.
- `strength` (Impulse strength): number from -1 to 1. Default: `0.3`. Signed impulse at the centre of a contact.
- `layer`: name from the project's `layer` list. Default: the one with index 0.

## Example

With the defaults:

```json
{
  "WaterDisturber3D": {}
}
```
