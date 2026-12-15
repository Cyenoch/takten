## 1. Replay

- [x] 1.1 Budgeted `seekWithin` and shared seek helpers in `ReplayPlayer`
- [x] 1.2 `sameBeginning`, `record`, `dropAfter` in `ReplayCheckpoints`

## 2. Editor timeline and session

- [x] 2.1 Live tail restore at `end`, divergence, lazy master recording
- [x] 2.2 `scrubbing` lifecycle state, transport-only publishing, settle on rest or release
- [x] 2.3 Pending jump before Step and Resume, seek hooks once per jump, paused frame errors

## 3. Transport

- [x] 3.1 Ruler ticks, hover readout, time readout, state badge
- [x] 3.2 Keyboard: Space, `,`, `.`, Shift for 10

## 4. Verification

- [x] 4.1 Behavior tests in `packages/replay` and `packages/tools/editor/src/client/play`
- [x] 4.2 Real-use run on lampwright and downstream game projects with before/after evidence

## 5. Sandbox writes outside of steps

- [x] 5.1 `SandboxParticipant.changes` / `apply` and the registry's `changesBetween` / `applyChanges`; sandbox storage tells its writes
- [x] 5.2 The timeline keeps what was written between two played steps and makes it again when a replay comes there

## 6. Saves by default

- [x] 6.1 `createGameApp` gives `savesPlugin()` as a default plugin; the editor's play mode gives the sandboxed one in its place
