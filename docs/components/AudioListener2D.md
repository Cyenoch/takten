# AudioListener2D

Component of @takten/audio.

The ears. Needs a `GlobalTransform2D`; its rotation and scale are ignored, so right on screen stays right.
With several in the World (one per player), all active listeners aggregate by default, or use
`AudioMixer.listenTo` / `AudioMixer.listenToMany`.

## Fields

- `panDistance`: number of at least 0 in px. Default: `600`. Horizontal distance at which a sound is fully in one ear.
- `body` (Body excluded from obstruction): id of an entity, or null. Default: `null`.
- `viewportCenterX`: number from 0 to 1. Default: `0.5`. Normalized horizontal viewport center in `[0, 1]` used in `"viewport-pan"` mode.

## Example

From the preset Listener (`audio/listener`):

```json
{
  "Transform2D": {},
  "AudioListener2D": {}
}
```
