# AudioSource2D

Component of @takten/audio.

A sound that follows its entity (torch, engine hum). Needs a `GlobalTransform2D`; stops with the entity.
A source that does not loop plays once each time `playing` turns on. For one-off sounds, and for sounds that
must outlive the entity, use `emitSound`.

## Fields

- `sound`: path of a sound, or "" for none. Default: `""`. Handle from `assets.asset("sound", path)`; 0 plays nothing.
- `bus` (Audio bus): name from the project's `bus` list. Default: the one with index 2.
- `playing`: true or false. Default: `true`.
- `loop`: true or false. Default: `true`.
- `volume`: number of at least 0. Default: `1`.
- `pitch`: number of at least 0.01. Default: `1`.
- `priority`: integer from -128 to 127. Default: `0`. See `PlayOptions.priority`.
- `minDistance` (Full volume within): number of at least 0 in px. Default: `100`.
- `maxDistance` (Silent beyond): number of at least 0 in px. Default: `1000`.

## Example

From the preset Source (`audio/source`):

```json
{
  "Transform2D": {},
  "AudioSource2D": {}
}
```
