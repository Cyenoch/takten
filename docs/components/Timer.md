# Timer

Component of @takten/timer.

Fires `TimerFired` after `first` seconds, and with `repeat` again every `interval` seconds.
A timer that has finished is removed from its entity. Use `startTimer` to start one again.

## Fields

- `first` (First after): number of at least 0 in s. Default: `0`. Seconds until it fires for the first time.
- `interval`: number of at least 0 in s. Default: `0`. Seconds between two firings, at least one simulation step.
- `repeat` (Repeats): integer of at least -1. Default: `0`. How often it fires after the first time; -1 is for ever.
- `tag`: integer of at least 0. Default: `0`. Passed on with `TimerFired`.
- `startStep`: integer. Default: `-1`. System state. Read only. Everything from here on is written by the engine. The first step that counts, -1 until then.
- `fired` (Times fired): integer of at least 0. Default: `0`. System state. Read only. How often it has fired.

## Example

From the preset Timer (`timer/timer`):

```json
{
  "Timer": {
    "first": 1,
    "interval": 1,
    "repeat": -1
  }
}
```
