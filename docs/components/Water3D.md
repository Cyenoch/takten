# Water3D

Component of @takten/graphics3d.

A refracting Primitive3D plane. Rotate its local +Z to world +Y for horizontal water.

## Fields

- `octaves` (Wave count): integer from 0 to 4. Default: `4`. Number of directional Gerstner waves. Zero makes the geometry flat.
- `direction` (Wave direction): angle in radians. Default: `0`. Dominant direction in radians from world +X towards +Z.
- `amplitude` (Wave amplitude): number of at least 0 in m. Default: `0.08`. Dominant crest height and wavelength in metres, and travel speed in metres per second.
- `wavelength`: number of at least 0.001 in m. Default: `4`.
- `speed` (Wave speed): number in m/s. Default: `1.5`.
- `steepness` (Wave steepness): number from 0 to 1. Default: `0.35`. Combined horizontal steepness. Wave generation limits it to 0.9.
- `normalMap`: path of a texture, or "" for none. Default: `""`. Optional repeating tangent-space normals, sampled at two scales.
- `detailMap` (Detail normal map): path of a texture, or "" for none. Default: `""`.
- `normalScale` (Normal strength): number of at least 0. Default: `0.12`.
- `refraction` (Refraction strength): number from 0 to 1. Default: `0.035`. Maximum view-relative screen offset at one metre of depth.
- `absorptionR` (Red absorption): number of at least 0 in 1/m. Default: `0.62`. Linear absorption per metre, by channel.
- `absorptionG` (Green absorption): number of at least 0 in 1/m. Default: `0.22`.
- `absorptionB` (Blue absorption): number of at least 0 in 1/m. Default: `0.12`.
- `deepColor` (Deep water color): color as "#rrggbb". Default: `"#083552"`. Scattered light in deep water, as an sRGB colour.
- `turbidity`: number of at least 0. Default: `0.25`. Opaque image mip levels per metre of water.
- `caustics` (Caustic intensity): number of at least 0. Default: `0.5`.
- `causticFalloff`: number of at least 0 in 1/m. Default: `0.7`.
- `foamDepth` (Shore foam depth): number of at least 0 in m. Default: `0.25`. Distance from the bank in view depth at which contact foam ends.
- `foam` (Foam intensity): number from 0 to 1. Default: `0.8`. Intensity of shoreline and crest foam.
- `ripples` (Interactive ripples): true or false. Default: `false`. Enable interactive waves on medium and high quality.

## Example

With the defaults:

```json
{
  "Water3D": {}
}
```
