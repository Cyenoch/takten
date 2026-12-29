# Model3D

Component of @takten/graphics3d.

One instance of a model scene at the entity's Transform3D.

## Fields

- `source`: path of a model3d, or "" for none. Default: `""`. Visual handle from `assets.asset("model3d", path)`.
- `skin`: path of a model3d, or "" for none. Default: `""`. Optional replacement geometry with the same ordered rest skeleton as the controller source.
- `outfit`: integer of at least 0. Default: `0`. Equipment flags on the displayed skin. Zero selects the default outfit.
- `scene`: text. Default: `""`. Scene selector. An empty string selects the model's default scene.
- `edgeShadow` (Silhouette shadow): true or false. Default: `false`. Merge visible opaque and cutout parts into a thin exterior shadow.
- `layer`: name from the project's `layer` list. Default: the one with index 0. Index in the project's render layers.
- `visible`: true or false. Default: `true`.

### Shadows

- `castShadow`: true or false. Default: `false`.
- `receiveShadow`: true or false. Default: `false`.

## Example

From the preset Animated model (`graphics3d/animated-model`):

```json
{
  "Transform3D": {},
  "Model3D": {},
  "ModelAnimation3D": {}
}
```
