# LightProbeVolume3D

Component of @takten/graphics3d.

A baked indirect diffuse field centered on the displayed Transform3D.

## Fields

- `source` (Probe source): text. Default: `""`. Name of a local-space bake installed by graphics3D or replaceLightProbeSource.
- `layer`: name from the project's `layer` list. Default: the one with index 0. Index in the project's render layers.
- `priority`: integer. Default: `0`. Higher priorities win where volumes overlap.
- `intensity`: number of at least 0. Default: `1`. Scale of reflected irradiance. Zero disables the contribution.
- `enabled`: true or false. Default: `true`. Withdraw a changing region until its bake matches the visible geometry again.

## Example

With the defaults:

```json
{
  "LightProbeVolume3D": {}
}
```
