# PathFollow

Component of @takten/path.

Moves its entity along a path by writing `Transform2D` every step: in `update`, and again after `postUpdate` if an
animation or another system has changed `distance` or `offset` since. Make the entity a child to move or turn the path.

## Fields

- `path`: path of a path, or "" for none. Default: `""`. Edit in the source document. Handle from `Paths`.
- `distance` (Distance along the path): number of at least 0 in px. Default: `0`. How far along the path it is. May be set at any time.
- `speed`: number in px/s. Default: `0`. Distance per second. Negative goes towards the start.
- `loop`: one of `"loop"`, `"once"`, `"ping-pong"`. Default: `"once"`. `PATH_ONCE`, `PATH_LOOP` or `PATH_PING_PONG`.
- `backwards` (On the way back): true or false. Default: `false`. On the way back of a ping-pong.
- `rotate` (Turn with the path): true or false. Default: `true`. Turns with the path, and round on the way back of a ping-pong. A negative speed does not turn it.
- `offset` (Sideways offset): number in px. Default: `0`. Sideways from the path: positive is right when looking along it (y down). Stays on that side on the way back.
- `easeDistance` (Distance to speed up and slow down): number of at least 0 in px. Default: `0`. Speeds up and slows down over this distance at every stop: markers with a wait, and both ends unless it loops. It takes `2 * easeDistance / speed` seconds. 0 starts and stops at once.
- `waiting` (Steps left to wait): integer of at least 0. Default: `0`. Steps it still stands at a marker. Set it to 0 to go on at once.
- `sampleStep`: number. Default: `-1`. System state. Read only. Step of the most recent simulation sample.
- `sampleLength` (Sampled path length): number in px. Default: `0`. System state. Read only. Length at the last sample, before any edits between steps.
- `crossedGap` (Path discontinuity): true or false. Default: `false`. System state. Read only. This step wrapped an open loop or clamped a stopped follower after the loop shrank.

## Example

From the preset Follower (`path/follower`):

```json
{
  "Transform2D": {},
  "PathFollow": {
    "speed": 100,
    "loop": "loop"
  }
}
```
