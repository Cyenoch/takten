# AudioSource3D

Component of @takten/audio.

Follows the displayed position of a Transform3D in metres.

## Fields

- `sound`: path of a sound, or "" for none. Default: `""`. Handle from `assets.asset("sound", path)`; 0 plays nothing.
- `bus` (Audio bus): name from the project's `bus` list. Default: the one with index 2.
- `playing`: true or false. Default: `true`.
- `loop`: true or false. Default: `true`.
- `volume`: number of at least 0. Default: `1`.
- `pitch`: number of at least 0.01. Default: `1`.
- `priority`: integer from -128 to 127. Default: `0`. See `PlayOptions.priority`.
- `occludedGain` (Obstructed gain): number from 0 to 1. Default: `1`. Gain through a solid. Set below 1 to enable attenuation.
- `occludedLowpassHz`: number from 0 to 24000 in Hz. Default: `0`. Blocked cutoff in Hz, zero leaves the spectrum open.
- `occlusionSmooth`: number of at least 0 in s. Default: `0`. Time constant in seconds for changing obstruction.
- `body` (Body excluded from obstruction): id of an entity, or null. Default: `null`. Optional game body to exclude from the segment.
- `layers` (Source layers): integer from 0 to 65535. Default: `65535`.
- `mask` (Obstruction mask): integer from 0 to 65535. Default: `65535`.
- `minDistance` (Full volume within): number of at least 0 in m. Default: `1`.
- `maxDistance` (Silent beyond): number of at least 0 in m. Default: `10`.

## Example

From the preset 3D sound source (`audio/source-3d`):

```json
{
  "Transform3D": {},
  "AudioSource3D": {}
}
```
