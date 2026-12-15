# CameraZone

Component of @takten/camera.

A room: a camera with `zones` that follows a target inside it shows only this rectangle around the entity.

## Fields

- `width`: number of at least 0 in px. Default: `0`. In world units, centred on the entity's position.
- `height`: number of at least 0 in px. Default: `0`.

## Example

From the preset Zone (`camera/zone`):

```json
{
  "Transform2D": {},
  "CameraZone": {
    "width": 640,
    "height": 360
  }
}
```
