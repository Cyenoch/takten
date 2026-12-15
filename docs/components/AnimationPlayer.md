# AnimationPlayer

Component of @takten/animation.

Plays clips on its entity and the `AnimationPart`s below it. Set `clip` to start one, at the latest when the
entity is created (autoplay), or use `play` for more control.

## Fields

- `clip`: path of a animation, or "" for none. Default: `""`. Handle from `Animations.clip`; changing it crossfades to the new clip, 0 stops.
- `fade` (Fade time): number of at least 0 in s. Default: `0`. Seconds of crossfade when `clip` changes, for queued clips and for clips started by another clip.
- `queue` (Queued clips): object with up to 4 items in the order of their keys, each: path of a animation, or "" for none. Default: empty. Only systems write it. Clips to play next, 0 for none. Written by `queueClip`.
- `reset` (Rest pose): path of a animation, or "" for none. Default: `""`. Clip with the rest pose: what fields return to when the current clip does not animate them.
- `playing`: true or false. Default: `true`.
- `speed` (Playback speed): number. Default: `1`.
- `depth`: integer from 0 to 255. Default: `0`. Only systems write it. Layers in use. Everything from here on is written by the engine.
- `pending`: integer from 0 to 255. Default: `0`. Only systems write it. 0, `PENDING_START` or `PENDING_SHOW`.
- `ended`: true or false. Default: `false`. Only systems write it. The newest layer has reached its end or, if it loops, has just completed a round.
- `source`: object with up to 4 items in the order of their keys, each: integer of at least 0. Default: empty. Only systems write it. Clip handles in a player, state indices in a state machine.
- `time`: object with up to 4 items in the order of their keys, each: integer in 1/1000 step. Default: empty. Only systems write it. Ticks (thousandths of a step).
- `rate`: object with up to 4 items in the order of their keys, each: number. Default: empty. Only systems write it.
- `fadeLength`: object with up to 4 items in the order of their keys, each: integer from 0 to 65535. Default: empty. Only systems write it. Steps.
- `fadeElapsed`: object with up to 4 items in the order of their keys, each: integer from 0 to 65535. Default: empty. Only systems write it.
- `fadeEase`: object with up to 4 items in the order of their keys, each: integer from 0 to 255. Default: empty. Only systems write it. Index into `easeFns`.
- `captureLength`: integer from 0 to 65535. Default: `0`. Only systems write it. Steps of the fade from the fields in `AnimationCapture`; 0 when there is none.
- `captureElapsed`: integer from 0 to 65535. Default: `0`. Only systems write it.
- `captureEase`: integer from 0 to 255. Default: `0`. Only systems write it.

## Example

From the preset Player (`animation/player`):

```json
{
  "Transform2D": {},
  "Sprite": {},
  "AnimationPlayer": {}
}
```
