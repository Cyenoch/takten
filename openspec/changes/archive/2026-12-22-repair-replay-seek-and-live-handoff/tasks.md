# Tasks

## 1. Restore live input exactly

- [x] 1.1 Expose hook presence and prior enabled state at the core owner. Verify absent defaults, initially disabled hooks and partial explicit-list failure across primary and reference Apps.
- [x] 1.2 Use reversible suspension in the player, Editor replay and ghost sampling. Test nesting, replacement, thrown setup and disposal, then verify `requestSceneChange` completes on the next live step.
- [x] 1.3 Adopt the same hook lifecycle for dev resume and document it in replay guidance. Exercise successful and failed reload paths and a minimal App without `input.sample`.

## 2. Order navigation and publish real movement

- [x] 2.1 Route single, negative and multi-step intents through session settlement. Reproduce 153 to 8 followed by -1, +1, +10 and -10 and verify positions 7, 9, 18 and 0.
- [x] 2.2 Capture the pre-restore cursor and coordinate player and timeline notifications. Assert one settled delta of -10 for first jumps 10 to 0 and 50 to retained start 40, plus correct no-op and hot-tail behavior.
- [x] 2.3 Exercise sliced drag replacement and fault recovery with real panels or session callbacks. Verify one settled follow, the final target and fewer than 120 replayed steps for the 600-to-590 fixture.

## 3. Synchronize the service sandbox

- [x] 3.1 Bind follow and retry to the owning run and increasing epochs. Test an actual first seek to zero through the sandbox server, including an acknowledged step to 1 and rejection of stale epochs.
- [x] 3.2 Coalesce pending requests, clear stale advances and scope cancellation. Delay, refuse, time out, retry and dispose during follow, verifying no premature gameplay frames and exactly one step after an explicit retry.
- [x] 3.3 Run the replay and Editor play suites with the service fixture and an input-free App. Verify recorded transitions, live input and subsequent scene changes across rewind and baseline sampling.
