# AudioZone3D

Component of @takten/audio.

Spherical acoustic region in metres, centered on a displayed Transform3D.

## Fields

- `radius`: number of at least 0.001 in m. Default: `5`.
- `blend`: number of at least 0 in m. Default: `1`. Fade width inside the radius, in metres.
- `priority`: integer from -32768 to 32767. Default: `0`.
- `reverbSend`: number from 0 to 1. Default: `0`.
- `lowpassHz`: number from 0 to 24000 in Hz. Default: `0`. Optional tint in Hz, zero leaves the spectrum open.

## Example

With the defaults:

```json
{
  "AudioZone3D": {}
}
```
