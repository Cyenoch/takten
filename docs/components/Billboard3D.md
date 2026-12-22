# Billboard3D

Component of @takten/graphics3d.

A textured quad facing each camera, sized in world units.

## Fields

- `texture`: path of a texture, or "" for none. Default: `""`. Image or named render target.
- `width`: number of at least 0 in m. Default: `1`.
- `height`: number of at least 0 in m. Default: `1`.
- `layer`: name from the project's `layer` list. Default: the one with index 0. Index in the project's render layers.
- `visible`: true or false. Default: `true`.

### Shadows

- `castShadow`: true or false. Default: `false`.
- `receiveShadow`: true or false. Default: `false`.

## Example

From the preset Billboard (`graphics3d/billboard`):

```json
{
  "Transform3D": {},
  "Billboard3D": {}
}
```
