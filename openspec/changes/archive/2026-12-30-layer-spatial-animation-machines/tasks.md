# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for task 3.4. The notes below preserve the original test results and any measurements still outstanding at closure.

P0 #08 · C1 · REQ-015, PERF-007. This slice covers controller composition and one evaluated pose per actor sample.

## 1. Resolve and bind layers

- [x] 1.1 Extend document normalization, serialization, typed machines and editor commands. Round-trip repeated machine references, descendant selection, exclusion, per-joint weights and clip masks across reordered joints. (“Compile a repeated machine”)
- [x] 1.2 Resolve takes, input parameters and additive references in one generation. Exercise nested layers, cycles, bad sync, duplicate IDs, zero-scale references, root conflicts and competing drivers. Verify located errors and intact prior output. (“Reject an invalid layer”, “Competing playback owners”)
- [x] 1.3 Plan the asset closure against per-actor and total capacities. Verify a third added layer and an exhausted sparse store fail with required and available slots before partial activation. (“Exhaust the actor budget”)

## 2. Advance a single actor

- [x] 2.1 Implement same-World layer storage and typed controls. Document parameter and trigger ownership. Read synchronized and independent phases and confirm zero-weight playback, missing binding results and isolated actors. (“Synchronize and inspect”)
- [x] 2.2 Compose local override and additive channels with one-shots, extraction, IK and sockets. Compare shoulder, leg and tool transforms across aim, interrupted reload, recoil and movement blocked at a wall. (“Run and strike”, “Run through a reload”)
- [x] 2.3 Record layer generations and ordered crossings. Compare root requests, events and hashes through two loops, reverse, hold, interruption, skin swap and corrections of 0, 1 and 10 steps. (“Cross two loops and restore”)
- [x] 2.4 Apply silent seeks and explicit forward presentation delivery. Check a subscriber sees the completed pose exactly once and cannot affect a later actor in the same slot. (“Seek and recycle a binding”)

## 3. Display and adopt

- [x] 3.1 Publish one final pose through `ModelPoseSource3D`. Count evaluations, uploads and primitive draws in two live views plus a held portrait. Verify a delayed mesh, a skin swap, shadow, attachment, pick and hidden actor. (“Two views during a reaction”, “Late model and changed skin”)
- [x] 3.2 Migrate Frostline's split operator and duplicate motions to the full-body controller. Update capacity settings, generated declarations, examples and authoring docs. Check real equipment behavior and Foxfire, planar and applicable Eggsplode playback.
- [x] 3.3 Regenerate affected replay, server, net and editor checkpoint versions. Verify old layouts fail before state replacement and the new baseline matches headless and displayed runs at 30, 60 and 120 Hz.
- [x] 3.4 Build Web, WeChat and Douyin. Compare WebGL2 and opt-in browser WebGPU poses, then run `bun run check`, `bun run test` and strict OpenSpec validation.
- [x] 3.5 Publish the pre-view callback order, migrate the engine, Suncrest and encounter fixture, and verify the first displayed tracer, muzzle flash, shield break, pause, single step and resume through targeted tests. (“First displayed shot”, “Pause and advance a live play”)

## Verification notes

- Same-frame effects. The Suncrest first-shot, shield, single-step and lethal-trade cases passed together before the separate armor migration. A subsequent shield run stopped at the changed Evo test setup. Engine tests check taps without a simulation step, moving parents, attached items and suspended playback. WebKit passed 15 effect checks and 30 Fox checks on each graphics backend.
- Encounter replay matched all 720 encounter steps and 280 setup steps with visuals enabled and disabled in the headless test host. Web performance staging still rejects the existing shield source fingerprint in the reviewed plume bake.
- Animation tests cover repeated TS and document machines on reordered nodes, explicit takes, rejected replacements, slot exhaustion before activation, independent triggers, signed clocks, mute, ordered crossings and synchronous seek delivery.
- The fixed-step trace compares root requests, socket transforms, event order and hashes against a headless baseline at 30, 60 and 120 Hz, including restores after 0, 1 and 10 speculative steps. The Rapier platform and wall scenario runs with a player and with a layered machine.
- The Three.js tests check delayed loading, a compatible skin swap, socket and shadow transforms, held picks, reload and restore. The WebKit Fox scenario checks the composed pose against direct playback, two live cameras, a held portrait, palette transfers and hidden-actor costs on WebGL2 and WebGPU.
- Frostline checks aim, fire, interrupted reload, grip and magazine attachments, changing gait and the equipment generation. Its seeded screenshot scenario completed through step 319. Foxfire and planar playback passed. Eggsplode's four wave-descent tests ran against this checkout through a temporary TypeScript path override.
- Animation data and Model3D authoring use version 2. Replay and network peers derive their layout identity from the initial World. The server uses that same layout and the editor restores World snapshots. The replay test checks the re-record instruction and an unchanged state hash on rejection. Frostline declarations include the layer and parameter maps.
- Web, WeChat and Douyin builds passed. Each WebKit graphics path passed 23 checks. The targeted test command passed 400 tests, and the extended animation, graphics3d, renderer, replay and Foxfire run passed 398. The final operator suite passed 28 assertions. Repository checks and strict OpenSpec validation passed. The workspace partition had 6,763 passes, a Douyin ad close failure and a dev-server model timeout. Both affected tests passed in isolation. The editor code-search HTTP test timed out before the coordinator stopped the full run and moved that gate to the milestone branch.
