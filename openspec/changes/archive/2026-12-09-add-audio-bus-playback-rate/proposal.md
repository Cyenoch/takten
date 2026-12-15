# Bus playback rates and positioned presentation sounds

## Why

Sound effects can follow the pace of slow motion while the rest of the mix continues at its usual speed.

## What Changes

- Set a playback rate on a bus and optionally multiply it by the current app time scale.
- Apply changes to both playing and newly started voices. Where the backend cannot pitch voices, keep their ordinary playback.

- Play a presentation sound at world coordinates using the same listeners and falloff as simulation cues.

## Capabilities

### Modified Capabilities

- `system-audio-mixing` gains bus playback-rate control for voices and positioned presentation playback.

## Impact

`@takten/audio` adds mixer methods and reuses backend voice pitch automation. Scheduled music keeps its beat clock.
