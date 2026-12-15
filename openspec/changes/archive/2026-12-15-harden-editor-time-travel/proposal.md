## Why

Pausing a game in the editor and dragging the timeline produced a series of defects on real projects: the last frame could not be reached again, long sessions replayed from step 0, panels were rebuilt on every pointer move, a jump that was still on its way was dropped by Step and Resume, the service sandbox was restored twice for one jump, and a game that could not draw a scrubbed frame locked the scrubber in a fault.

## What Changes

- `@takten/replay`: `ReplayPlayer.seekWithin(step, budgetMs)` replaces `restoreCheckpointAtOrBefore`; `ReplayCheckpoints` accepts `sameBeginning`, `record(app, lastStepMs)` and `dropAfter(step)` so states kept during live play survive playing on and branching.
- `@takten/editor` timeline: the frame the game was paused on is kept and restored exactly at `end`; replay divergence is reported; resuming on a diverged frame continues from the last frame.
- `@takten/editor` session: `PlayRunLifecycle` gains `scrubbing`; panels follow the scrubber only when it rests or is released; pending jumps finish before Step and Resume; seek hooks run once per jump; paused frame errors are reported once and are not step faults.
- `@takten/editor` transport: ruler ticks, hover step and time, time readout, Space / `,` / `.` / Shift for 10 steps, Resume says how many later steps it discards.

- `@takten/editor` panels: Sandbox, Console, Performance and UI Inspector follow the step where the game rests (`useSettledPlay`), not every scrub frame.
- `@takten/editor` service sandbox: scrubbing keeps database checkpoints of later steps; only resuming from an earlier step discards them.

## Impact

`packages/replay`, `packages/tools/editor/src/client/play`, `packages/tools/editor/src/client/shortcuts.ts`. No new dependencies. `restoreCheckpointAtOrBefore` had no caller outside the editor timeline.
