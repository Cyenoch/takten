# Ink3D

Component of @takten/graphics3d.

Draw ink along depth breaks and sharp creases on a Camera3D.

## Fields

- `color`: color as "#rrggbb". Default: `"#101222"`. Line color in sRGB.
- `opacity`: number from 0 to 1. Default: `1`. Zero disables ink and its request for the shared depth-normal pass.
- `depthThreshold`: number of at least 0.000001. Default: `0.025`. Minimum depth change as a fraction of the nearer view distance.
- `normalThreshold`: number from 0.000001 to 2. Default: `0.45`. Minimum difference between adjacent unit normals.
- `grazingBoost`: number of at least 0. Default: `8`. Increase depth tolerance for surfaces viewed edge-on.

## Example

With the defaults:

```json
{
  "Ink3D": {}
}
```
