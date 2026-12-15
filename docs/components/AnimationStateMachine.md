# AnimationStateMachine

Component of @takten/animation.

Chooses what to play by the states, transitions and parameters of a state machine asset.

## Fields

- `machine`: path of a stateMachine, or "" for none. Default: `""`. Handle from `Animations.machine`.
- `running`: path of a stateMachine, or "" for none. Default: `""`. Only systems write it. The machine the fields below belong to.
- `stateSteps` (Steps in this state): integer of at least 0. Default: `0`. Only systems write it. Steps since the current state was entered.
- `taken`: integer of at least 0. Default: `0`. Only systems write it. One more than the index of the transition that led to the current state; 0 if none did.
- `parameters` (Parameter values): object with up to 16 items in the order of their keys, each: number. Default: empty. Only systems write it. In the order of the sorted parameter names; switches are 0 and 1. Written by `machineParameters`.
- `destination`: integer of at least 0. Default: `0`. Only systems write it. One more than the index of the state that `travel` is on its way to; 0 for none.
- `fading`: object with up to 16 items in the order of their keys, each: number. Default: empty. Only systems write it. Weights of the points of blend spaces with a `fade`.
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

From the preset State machine (`animation/state-machine`):

```json
{
  "Transform2D": {},
  "Sprite": {},
  "AnimationStateMachine": {}
}
```
