# Tasks

P0 #08 · C1 · REQ-015, PERF-007. This slice covers controller composition and one evaluated pose per actor sample.

## 1. Resolve and bind layers

- [ ] 1.1 Extend document normalization, serialization, typed machines and editor commands. Round-trip repeated machine references, descendant selection, exclusion, per-joint weights and clip masks across reordered joints. (“Compile a repeated machine”)
- [ ] 1.2 Resolve takes, input parameters and additive references in one generation. Exercise nested layers, cycles, bad sync, duplicate IDs, zero-scale references, root conflicts and competing drivers. Verify located errors and intact prior output. (“Reject an invalid layer”, “Competing playback owners”)
- [ ] 1.3 Plan the asset closure against per-actor and total capacities. Verify a third added layer and an exhausted sparse store fail with required and available slots before partial activation. (“Exhaust the actor budget”)

## 2. Advance a single actor

- [ ] 2.1 Implement same-World layer storage and typed controls. Document parameter and trigger ownership. Read synchronized and independent phases and confirm zero-weight playback, missing binding results and isolated actors. (“Synchronize and inspect”)
- [ ] 2.2 Compose local override and additive channels with one-shots, extraction, IK and sockets. Compare shoulder, leg and tool transforms across aim, interrupted reload, recoil and movement blocked at a wall. (“Run and strike”, “Run through a reload”)
- [ ] 2.3 Record layer generations and ordered crossings. Compare root requests, events and hashes through two loops, reverse, hold, interruption, skin swap and corrections of 0, 1 and 10 steps. (“Cross two loops and restore”)
- [ ] 2.4 Apply silent seeks and explicit forward presentation delivery. Check a subscriber sees the completed pose exactly once and cannot affect a later actor in the same slot. (“Seek and recycle a binding”)

## 3. Display and adopt

- [ ] 3.1 Publish one final pose through `ModelPoseSource3D`. Count evaluations, uploads and primitive draws in two live views plus a held portrait. Verify a delayed mesh, a skin swap, shadow, attachment, pick and hidden actor. (“Two views during a reaction”, “Late model and changed skin”)
- [ ] 3.2 Migrate Frostline's split operator and duplicate motions to the full-body controller. Update capacity settings, generated declarations, examples and authoring docs. Check real equipment behavior and Foxfire, planar and applicable Eggsplode playback.
- [ ] 3.3 Regenerate affected replay, server, net and editor checkpoint versions. Verify old layouts fail before state replacement and the new baseline matches headless and displayed runs at 30, 60 and 120 Hz.
- [ ] 3.4 Build Web, WeChat and Douyin. Compare WebGL2 and opt-in browser WebGPU poses, then run `bun run check`, `bun run test` and strict OpenSpec validation.
