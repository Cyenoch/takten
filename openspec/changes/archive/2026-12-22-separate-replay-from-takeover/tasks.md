# Tasks

## 1. Protect recorded playback

- [x] 1.1 Represent playback position, origin, phase and permitted actions through the session policy. Cover pause at live tail, historical pause, imported history, active attempt and service wait with public action tests.
- [x] 1.2 Separate consuming recorded input from advancing live steps. Replay steps 49 through 153 twice at different speeds and verify all original inputs, hashes and end position.
- [x] 1.3 Remove implicit takeover from resume, tail arrival and excess steps. Verify 149 plus ten and another single step stop at 153, an offset replay restarts at its retained first step and paused live stepping still records.

## 2. Create and return from one attempt

- [x] 2.1 Retain the source cursor, exact tail, sandbox and checkpoint identity under the existing memory budget. Take over at 49, play through 54 and verify return restores the original 49 of 153 and its exact tail.
- [x] 2.2 Apply initial and step edits to a separate attempt. Confirm initial replay recomputes the suffix, a step-400 edit preserves earlier checkpoints and a missing initial interval disables retroactive edits.
- [x] 2.3 Guard replacement, restart, stop, return and import through the pending-work decision. Test cancel, failed promotion, explicit discard and promotion of selected eligible edits as one undoable transaction.

## 3. Recover safely and expose actions

- [x] 3.1 Retain first divergence, fault recovery and service synchronization. Verify explicit return from divergent step 70 to a captured 80, rejection without a tail and recovery at a verified earlier frame.
- [x] 3.2 Route buttons, menus, F9 and timeline Space through the session policy and update action text and playback guidance. Verify each action preserves history and supports an explicit return.
- [x] 3.3 Exercise remote read-only observation, two-player rollback and detached live services. Assert blocked mutations produce a reason and supported catch-up and inspection still work.
