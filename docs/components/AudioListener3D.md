# AudioListener3D

Component of @takten/audio.

Hears along the local axes of a rigid Transform3D.

## Fields

- `viewportCenterX`: number from 0 to 1. Default: `0.5`.
- `body` (Body excluded from obstruction): id of an entity, or null. Default: `null`.

## Example

From the preset 3D listener (`audio/listener-3d`):

```json
{
  "Transform3D": {},
  "AudioListener3D": {}
}
```
