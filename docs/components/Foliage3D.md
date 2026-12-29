# Foliage3D

Component of @takten/graphics3d.

Animate plants in one material slot of a displayed model. Distances are in metres.

## Fields

- `slot` (Material slot): text. Default: `""`. Original glTF material name. Empty applies to the entire model.
- `rootY`: number in m. Default: `0`. Local ground of a single plant. Merged plants can carry _TAKTEN_FOLIAGE heights.
- `height`: number of at least 0.000001 in m. Default: `1`. Local height at which a leaf responds fully to the field.
- `sway`: number of at least 0 in m. Default: `0.12`. Maximum lateral displacement by wind and contact, respectively.
- `bend`: number of at least 0 in m. Default: `0.28`.
- `solidU`: number from -1 to 1. Default: `-1`. Rigid sample in the base color atlas. Negative U disables the pin.
- `solidV`: number from 0 to 1. Default: `0`.
- `fadeStart`: number of at least 0 in m. Default: `0`. Camera distance at which short ground cover begins to recede.
- `fadeEnd`: number of at least 0 in m. Default: `0`. Zero keeps all detail.

## Example

With the defaults:

```json
{
  "Foliage3D": {}
}
```
