# JiggleBone2D

Component of @takten/animation.

The end of this bone hangs on a spring: it lags behind when the bone moves and swings until it is still. For hair,
tails, ears and ribbons; put it on every bone of the strand. Runs after the clips and inverse kinematics.

## Fields

- `frequency`: number of at least 0 in Hz. Default: `3`. Swings per second; higher is stiffer. 0 pulls at nothing.
- `damping`: number of at least 0. Default: `0.3`. 0 swings for ever, 1 comes to rest without swinging past.
- `gravityX`: number in px/s². Default: `0`. World units per second squared.
- `gravityY`: number in px/s². Default: `0`.
- `weight`: number from 0 to 1. Default: `1`. 0 keeps the animated pose.
- `running`: true or false. Default: `false`. System state. Read only. Everything from here on is written by the engine: where the end of the bone is in the world, and its velocity.
- `x` (End position X): number. Default: `0`. System state. Read only.
- `y` (End position Y): number. Default: `0`. System state. Read only.
- `vx` (End velocity X): number. Default: `0`. System state. Read only.
- `vy` (End velocity Y): number. Default: `0`. System state. Read only.
- `posed`: number. Default: `0`. System state. Read only. Rotation before and after the last step, to tell whether something else has set it since.
- `written`: number. Default: `0`. System state. Read only.

## Example

With the defaults:

```json
{
  "JiggleBone2D": {}
}
```
