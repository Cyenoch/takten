# Tasks

Run independent sections in parallel once their listed inputs are available. Assign a single writer to each shared file, especially the project manifest, scene, catalog, animation rig, action declaration and host registration. The integration owner merges contributions to those files. Complexity tags indicate the expected assignment for each item.

Every implementation commit requires a separate review session before commit. The reviewer must fully read and follow `independent-commit-review/SKILL.md` and its `references/deep-checklists.md`, trace callers and constraints in both directions, verify external contracts from primary sources and check observable tests, performance, concurrency, security and architecture. Record both reading references, staged tree, scope, checks and `VERDICT: APPROVE | REQUEST_CHANGES | ESCALATE`. Resolve findings and obtain independent approval of the resulting tree before committing. Run `bun run check` and the affected behavior checks for every commit. Keep implementation tasks open until their evidence is available.

## 1. Baseline and interfaces

- [x] 1.1 [Helium] Record the current scene, content inventory, inputs, seed 42 trace and performance by host. Verify the existing gameplay checks and document measured versus unavailable baselines.
- [ ] 1.2 [6.3 Astra high/xhigh] Map all 25 P0 dependencies and the separate rendering prerequisite in the design to their published entry points. Verify availability in a clean build and record blockers per consuming section.
- [x] 1.3 [6.3 Astra high/xhigh] Define the portable match, life, motion, action, item and event layouts and their owning files. Verify representative values round-trip, stale revisions fail before activation and no server dependency reaches a game client.
- [x] 1.4 [6.3 Astra medium] Define typed content tables and stable source IDs for guns, equipment, POIs, loot, routes, motion and cues. Exercise table validation through project checks with an invalid socket, missing model and duplicate site.

### Verification for 1.3 and 1.4

- `examples/frostline/src/royale/layout.test.ts` restored the shared components into a second World with equal hashes, drained both event types and rejected revision 0 before changing the active World. The browser import graph covered the client entry and shared layouts. Relay still runs its original match rules pending 3.1.
- `bun test examples/frostline/src` passed 29 tests, including the generated table service and rounded upgrades for ten guns. The [catalog contract](../../../examples/frostline/README.md#royale-content-contract) maps source IDs to section 9 assets.
- `takten check examples/frostline --json` independently rejected an incompatible bolt socket at `attachments.csv:2:13`, a missing voxel at `weapons.csv:2:124` and a repeated airfield at `sites.csv:3:1`. Each exited 1. The restored catalog passed with zero errors.

### Verification for 1.1

- **Scene (`examples/frostline/scenes/relay.scene`, 533,435 B)**: 2,127 total entities comprising 1,108 simulation-domain entities (1,056 `Collider3D`, 33 `RigidBody3D`, 32 `Soldier`/`CharacterController3D`/`CharacterMotor3D`, 31 `NavAgent3D`/`Senses3D`/`Tactics`, 50 `Supply` [20 `medic`, 21 `plate`, 9 `grenade`], 1 `Round` attached to `player`, 1 `AudioListener3D`) and 1,019 presentation-domain entities (1,019 `Cover3D`, 1,017 `Model3D` across 20 unique `.voxel` stems; top counts: `spruce` 293, `fir` 285, `rock` 171, `light` 50, `crate` 41, `barricade` 36, `solar` 29). Root entities: 83; `terrain` parents 1,024 entities; level 320 × 320 m floor (`snow` collider `hx: 160, hy: 0.25, hz: 160` at `y: -0.25`). Navigation bake profile in `src/authoring.ts` (`relay`): radius `0.47`, height `1.64`, climb `0.16`, slope `35`, cellSize `0.4`, cellHeight `0.08`. Six storm phases (`src/storm.ts`) and ten named districts (`src/radar.ts`) already exist.
- **Content and source inventory (`examples/frostline/`)**: 125 files (5,577,837 B) under `assets/`: 36 `.voxel` (854,023 B), 33 `.wav` (1,555,314 B; all mono 24 kHz 16-bit, 32.37 s / 776,931 samples total), 24 `.png` (233,399 B), 3 `.jpg` (2,912,938 B: `snow.jpg` 2,286,670 B, `sector.jpg` 333,227 B, `whiteout.jpg` 293,041 B), 23 `.clip.json` (2,159 B), 3 `.vfx.json` (10,881 B), 1 `.glb` (`assets/fx/plate.glb`, 5,248 B), 1 `.machine.json` (`stride.machine.json`, 1,215 B), and 1 `.shader.wgsl` (`assets/shaders/crust.shader.wgsl`, 2,660 B). `motions/` has 3 files (`ranger`, `stride`, `warden`), `scripts/` has 2 (`staticMotor.ts`, `vfx.ts`), and `src/` has 45 TypeScript files (37 modules, 8 test files; 10,311 lines total). No project tables exist yet. Subpackages: `valley` (`*.jpg`, `*.png`), `models` (`*.voxel`, `*.clip.json`, `*.machine.json`), `audio` (`*.wav`). Pinned toolchain: Bun `1.5.0`, TypeScript `7.1.2`, Effect `4.2.0`, navcat `0.4.1`, deterministic 3D physics binding `0.21.0`.
- **Inputs (`examples/frostline/src/input.ts`)**: `moveStick` (left-half floating joystick, radius `36`, deadzone `0.13`, follow `true`), `aimStick` (right-half floating joystick, radius `42`, deadzone `0.13`, follow `false`, `aimPull: 0.1`, `fireBand: 10`, `firePull: 0.99`), plus 31 declared actions (`move`, `aim`, `touchAim`, `mouse`, `throw`, `fire`, `dash`, `reload`, `wheel`, `swap`, `inspect`, `turnLeft`, `turnRight`, `map`, `bag`, `rifle`, `scatter`, `marksman`, `grenade`, `medic`, `plate`, `take`, `takeMedic`, `takePlate`, `takeGrenade`, `use`, `drop`, `begin`, `pause`, `restart`, `title` — `map`, `bag`, `pause`, `restart`, `title` marked `fixed: true`). `src/main.ts` registers `[controls.resource, ShotViews]`.
- **Project check (`bun packages/tools/cli/src/main.ts check examples/frostline --json`)**: `ok: true`, `errors: 0`, `warnings: 33` (all `UncompressedAudio` for `.wav` assets), `info: 1` (`sizes`). Revision `f4f0222fd433bfc5533ddbb605a725985c4abc587839014b0b13f80c9fb58fdb`, `simulationFingerprint: 039501dd9e542d8a6e961de3550133b2bf2b0b762cf99d19a0a93078d72a9d90`, `importCount: 2240`. Web package total `19,682,878 B` (`main` `11,771,256 B`, `models` `3,212,591 B`, `valley` `3,143,717 B`, `audio` `1,555,314 B`); largest outputs: `code/main-p2y00epa.js` (`6,717,223 B`), `rapier_wasm3d_bg.fbc83ec9.wasm` (`3,105,893 B`), `snow.ba2f285a.jpg` (`2,286,670 B`, estimated GPU `89,478,485 B`), `wind.b1d4ab4e.wav` (`624,044 B`). Memory estimates: `peakUploadBytes: 89,478,485`, `textures: 114,513,376`, `audio: 1,555,314`. All 10 declared features reported `available` offline (`physics3d`, `graphics3d`, `render`, `navigation3d`, `perception3d`, `animation`, `camera`, `input`, `ui`, `audio`).
- **Gameplay checks (`bun test examples/frostline/src`, after `bun install --frozen-lockfile`)**: 25 tests across 8 files — **24 pass, 1 fail**, 344 `expect()` calls, 23.41 s. The single failure in `src/server/rooms.test.ts` throws `Unable to get redacted value` (`packages/server/src/tickets.ts:333` via `packages/server/src/roomManager.ts:365`) because `effect@4.2.0` resolved from two paths (`~/.bun/install/cache/effect@4.2.0@@@1/` vs `node_modules/.bun/effect@4.2.0/node_modules/effect/`), isolating `Redacted`'s internal registry.
- **Seed 42 traces and host performance (Apple M5 Pro, 18 cores, 64 GiB RAM, macOS 27.2.1 `26B131`, arm64, Bun 1.5.0; heavy concurrent host loadavg ~39–42)**:
  - CLI headless (`bun packages/tools/cli/src/main.ts run examples/frostline --seed 42 --steps 900 --json`): `ok: true`, `initialHash: "54a77a7c"` (`1420262012`), `hash: "31ce094a"` (`835586378`), menu phase, 0 problems.
  - `createTestGame` menu run (900 steps, no `Enter`): `initialHash: 0x54a77a7c`, `hash: 0x31ce094a` (matches CLI), boot `7,396.60 ms`, total `3,257.84 ms` (CPU `2,426.99 ms`), step mean / p50 / p95 / p99 / max = `3.62 / 1.65 / 6.11 / 78.26 / 213.29 ms`, 0 events, WASM `1,245,184 -> 3,604,480 B`.
  - `createTestGame` active run (900 steps after `Enter`, idle player): `initialHash: 0x54a77a7c`, `hash: 0x17df4503` (`400508163`), bitwise identical across two runs (`active2HashMatch: true`). Outcome: `phase: "defeat"`, `elapsed: 482`, `alive: 32`, `stage: 0`, `ring: "waiting"`, `radius: 226.27`; events: `109` `Shot`, `1` `Eliminated`, `0` `Detonated`, `0` `Collected`. Warm boot `223.26 ms`, total `3,427.84 ms` (CPU `2,584.18 ms`), step mean / p50 / p95 / p99 / max = `3.81 / 2.24 / 11.11 / 34.58 / 143.98 ms`, WASM steady at `3,604,480 B`.
  - `bun examples/frostline/scripts/staticMotor.ts` (seed 42, 1,056 colliders, 300 warm-ups, 2,000 12-command replays, loadavg `39.30 / 40.82 / 41.25`): `wallMs` p50 / p95 / p99 = `0.209 / 0.322 / 4.860 ms` (failed the 2 ms p99 wall-time gate under concurrent host load; `cpuMs` p50 / p95 / p99 = `0.211 / 0.505 / 1.094 ms`). WASM bytes `3,604,480 -> 4,456,448` warmed `-> 4,915,200` after 40/80/120 restore/rebind cycles; native resources returned to `0` on disposal; heap growth per replay: `Function: 0`, `Array: 0.03125`, `JSLexicalEnvironment: 0`, `Object: 50.58`.
- **Measured versus unavailable baselines**:
  - _Measured (this host only)_: scene, content, source, and input inventories; offline `takten check` Web bundle sizes and estimates; headless `bun test` gameplay results; seed 42 CLI and `createTestGame` traces; and `staticMotor.ts` 12-command replay cost under contended host load.
  - _Unavailable (not measured)_: quiet/unloaded host step and replay timings; live browser WebGL2 frame times, GPU timings, draw-call and triangle counts; WeChat Mini Game and Douyin Mini Game device builds, memory, and frame rates (720p60 and 540p30 tiers); headphone and phone-speaker audio evaluations; and multi-client authoritative room, network loss, latency, and regional pilot measurements.

## 2. General engine prerequisites

After 1.2, split by package owner. Coordinate the server and net declarations before landing either consumer. Keep all fixtures game-agnostic.

- [x] 2.1 [6.3 Astra high/xhigh] Extend managed reservations for authorized groups. Race a pair against a single for two places, retry both, change membership and disconnect during Hello. Verify one compatible placement or complete release.
- [x] 2.2 [6.3 Astra high/xhigh] Add restricted observation and fresh-life activation to the frozen seat path. Verify reconnect, revocation, old input, a late baseline and terminal settlement through independent clients.
- [x] 2.3 [6.3 Astra high/xhigh] Extend committed hit history with bounded subshape keys. Exercise reordered, missing, duplicate and excess shapes, life breaks, wrap and same-tick restore. Compare exact intersections with stationary physical shapes.
- [x] 2.4 [6.3 Astra high/xhigh] Share static motor jump windows, achieved velocity, support normals and foot-anchored capsule changes. Compare 10,000 seeded steps and 1–16-step replay suffixes on slopes, low beams and ledges. Verify the twelve-command cost and position gates.
- [x] 2.5 [6.3 Astra high/xhigh] Add collision-constrained XYZ controller prediction and transfer to motor intent. Verify a platform edge, lower floor, blocked travel and exactly one movement owner on the contact step.
- [x] 2.6 [6.3 Astra high/xhigh] Integrate restorable route continuation in spatial navigation. Verify a 96-polygon route with a crossing at entry 32, invalidation, cold restore and hard exhaustion while fixed-capacity queries retain their contract.
- [ ] 2.7 [6.3 Astra high/xhigh] Coordinate the separate general spatial streaming and LOD change. Confirm public chunk, instance, zone, fog, shadow, clip-range and preparation behavior with two cameras, delayed detail and device replacement before integrating the aerial view.
- [ ] 2.8 [4 Neon] Update affected API references, authoring commands and existing consumers with each owner. Verify generated docs, single-shape callers, other motor users, ordinary room admission and unrelated 2D games through their normal entry points.

### Verification for 2.1 and 2.2

- `packages/server/src/roomAdmission.test.ts` raced two members against a single for two places, repeated both requests and rejected changed membership, revision, build and compatibility. It verified complete cancellation during Hello, expiry with a surviving unrelated reservation and individual ownership after freeze.
- `packages/server/src/predictedRoom.test.ts` exercised independent clients across restricted observation, reconnect, fresh placement, old-generation input, delayed baseline delivery, revocation and terminal results. The bundled WebSocket fixture in `packages/server/src/server.test.ts` exercised recovery and settlement during drain.

### Verification for 2.3

- `packages/net/src/hitHistory.test.ts` verified keyed interpolation, omissions, life and segment breaks, atomic rejection and retry, wrap, and same-tick Arena replacement. The full 32 × 6 × 16 fixture retained 3,072 shapes in 110,592 bytes. The single-shape fixture retained its 16 KiB row budget.
- All 209 exact casts matched analytic cross sections, including tangencies and misses. In `packages/backends/physics3d-rapier/src/queries.test.ts`, six rays against a fixed body with a sphere and an upright capsule matched the committed Rapier queries on five nearest collider identities (distances within 1 mm) and one miss. The focused history, Rapier query and example hit suites passed 49 tests. `bun run check` and strict OpenSpec validation passed.

### Verification for 2.4 and 2.5

- The independent live and predicted Apps in `packages/backends/physics3d-rapier/src/staticMotor.test.ts` matched at every boundary of 10,000 seeded steps (80 runs of 125 steps, seed `0x42b1`). Each sampled suffix of length 1–16 ran twice. Maximum and p99 position errors were 0 m. All 961 samples under the beam retained the ramp support, reduced height and positive clearance. All 80 runs expanded after exit. The second eligible grace step allowed takeoff and the third rejected it.
- The XYZ fixture crossed the edge in one run and landed on the platform in another. It checked downward queries, wall constraints, one accepted input on contact, the first steering step, midair expiry and replay from before contact. The focused physics and example suites passed 117 tests with 56,847 assertions.
- On Apple M5 Pro, Bun 1.5.0, 60 Hz, each timing used 300 warm-ups and 2,000 twelve-command samples. Standalone elapsed p95 / p99 in ms were 0.093 / 0.133 with jump and release, 0.282 / 0.386 for the wall slide and 0.286 / 0.373 for the 1,056-collider example. During concurrent compilation earlier runs exceeded the wall-time gate (p99 of 4.073, 20.402 and 4.078 ms respectively). These measurements qualify this host only.
- The 64-replay heap probes measured zero additional functions and lexical environments, 0.031 arrays per replay including sampling, and 26.58 / 53.58 / 50.58 objects respectively. Example WASM memory held at 4,456,448 bytes after warm-up and 4,915,200 bytes after 40, 80 and 120 restore/rebind cycles. Native resources returned to zero on disposal.

## 3. Match and room composition

After 1.3, parallelize offline composition and host wiring. Integrate 2.1–2.3 when the respective paths are ready.

- [x] 3.1 [6.3 Astra high/xhigh] Separate portable simulation, offline, prepared server and predicted client entry points. Move round state off the player. Verify slot swaps, loss of the first actor, two isolated rooms and a local match with networking disabled.
- [x] 3.2 [6.3 Astra high/xhigh] Bind the shared 60/30 Hz declaration, 33 host slots, private checkpoint, visible fields and outcomes. Measure maximum input, snapshot and baseline sizes, reject a changed fingerprint and test same-ACK correction without duplicate feedback.
- [x] 3.3 [6.3 Astra medium] Implement invitations, party readiness, mode and No-Fill constraints, a visible 15-second queue and cancellation. Check incompatible builds, changed parties, late assignment and zero ready players.
- [x] 3.4 [6.3 Astra high/xhigh] Freeze the roster and assign bot controllers. Verify partial and full rosters, odd voluntary singles, premade pairs, No-Fill isolation, no post-lock newcomers and an offline bot partner.
- [x] 3.5 [6.3 Astra medium] Implement committed bot takeover and authorized return. Race recovery before and at the 30-second boundary and verify old controls, current kit, downed deadlines and projectiles.
- [x] 3.6 [4 Neon] Document local, online and paired development entry paths. Exercise the shared development launcher with two independent identities, an interrupted load, restart and successful re-entry.

### Verification for 3.1–3.6

- `offline.test.ts` ran all three entries without sockets, checked the Duos bot partner and destroyed the first actor while the round advanced. `server/rooms.test.ts` matched two interleaved prepared rooms to independent offline traces, including disposal.
- `prediction.test.ts` measured 140 B for six commands, 172 B for private state, 223 B per empty snapshot, 1,197 B for the round and 24 new poses with actions, and 1,470 B for the complete 31-opponent baseline in one part. A changed fingerprint failed admission. A same-ACK armor correction replayed a pending shot with one cue.
- `server/lobby.test.ts` exercised a private invitation, party consent and invalidation, cancellation followed by a late claim, incompatible builds, an empty 15-second window, swapped seats, full Duos, odd willing singles and No-Fill isolation. The prepared room rejected a newcomer after lock.
- Two disconnected seats raced the 30-second cutoff. At 29,999 ms the returning owner received the same squad, backpack revision, downed HP and bleed-out deadline. An earlier generation's fire packet spent no ammo and an airborne grenade kept moving. At 30,000 ms the other owner could no longer claim a seat.
- `paired.test.ts` used `startDevServer` and the paired Web launcher. It interrupted loading, restarted with a fresh generation, verified separate authenticated seats in one playing room and reconnected B to the same seat. The [play instructions](../../../examples/frostline/README.md#play-from-the-repository-root) cover all three paths.
- Measurements cover the current Relay scene and its live command set. The 512 m terrain, carrier presentation, final catalog interactions and full-room performance qualification remain with the owning integration sections.

## 4. Valley, cover and loot

After 1.4, build location content in parallel with sections 3, 5 and 9. One scene owner assembles the district prefabs.

- [x] 4.1 [4 Neon] Author the 512 m valley, ten POIs, road network, outposts, terrain, cover and map data. Compare boundaries and actual elevation against the navigation bake, collisions and both maps.
- [x] 4.2 [4 Neon] Add multi-room interiors and three multi-storey compounds with alternate exits, roof access, stairs, windows, lighting and loot anchors. Walk every floor and verify headroom and visible openings against physical queries.
- [x] 4.3 [6.3 Astra medium] Bind occupancy and per-view roof and upper-floor cutaways. Check entry, stairs, exit, spectator transfer and two opposing observers with shots and loot separated by floors.
- [x] 4.4 [6.3 Astra medium] Implement independent seed streams, weighted tiers, Hot Zone, bundle guarantees and bins. Compare source inventories under reversed opening order, changed bot draws, same-seed restore and multiple seeds. Check all positive pools and reachable placements.
- [x] 4.5 [6.3 Astra medium] Deliver announced care packages on rounds two and four. Verify no access before landing, a valid reachable site, one winning claim and no depletion reset after replay.
- [x] 4.6 [6.3 Astra medium] Integrate bot landing goals, gear selection, sight, hearing, spacing, rotation, hazard avoidance and partner rescue with 2.6. Observe long routes through occupied buildings and verify identical cold-cache decisions.

### Valley verification

- The Valley motor fixture checked entry, both stair directions, exit, opposing floor and roof focus, squadmate spectator transfer, blocked vertical shots and floor-specific pickup access at all ten compounds. The mounted project test published the compiled presentation and found all twenty upper-floor and roof groups.

- The [scene bake](../../../examples/frostline/scripts/valley.ts) produced 15 terrain strips with 0–20 m relief, 38 road segments, four outposts and ten furnished station compounds. The shipped 2,565-node Navigation3D surface matched a fresh bake from the expanded scene. [Valley tests](../../../examples/frostline/src/royale/valley.test.ts) checked four rims, seven elevation samples, 64 m and 512 m chart projections, both exits, window and sill rays, ceiling clearance, and both directions on 20 flights with the Rapier motor. The station groups are ground-floor, upper-floor and roof. Per-view cutaways remain in 4.3.
- [Source tests](../../../examples/frostline/src/royale/loot.test.ts) checked capsule clearance, support and navigation at 40 floor and roof anchors and ten bin approaches, positive pools, matching ammunition, reversed bin order after restore and 193 unrelated RNG draws. Seeds 42 and 93 produced different Hot Zones and inventories. The source rolls use the same Takten math primitives as the carrier, keyed by revision, purpose, source and ordinal. The Frostline package does not declare procgen and this section excludes the workspace lockfile.
- Waiting phases two and four announced chart pins and unlocked four rolls after 300 steps, including a Purple or Gold roll. Two competing transfers yielded one winner and the same depleted state hash after restore. Tests supplied the ring phase and roster at the Section 3 and 8 boundaries.
- The bot checks exercised 16 paired launch plans, gun, optic and helmet pickup, physical sight and noise, spacing, hazard and ring decisions, downed partner interaction and a continued motor route from Airfield to an occupied upper room at Relay. The bot held recovery intent at the box for 360 steps and released it when the right was spent. A second app restored a checkpoint and matched intents, routes and hashes at five 24-step intervals. Rescue completion belongs to the life system.
- After the rebake, all ten projected bin approaches had squared capsule-centre distances at or below 3.286 m² against a 3.6 m² allowance. Ten bots starting 3 m from the panels opened all ten bins within 60 steps. The tests also covered full grids and partial stacks, the first committed physics step, vacant roster slots, unit aim across elevations, a 90 m optic alongside a shotgun, and sight and gunshot investigation with a nearer squadmate. Restoring the gunshot checkpoint reproduced the state hash 12 steps later. Carrier, descent and braking takeovers preserved other operators' plans.
- Local checks passed across 17 Frostline files with 100 tests and 13,477 assertions, including Relay. Project check reported zero errors, 148 warnings and nine informational entries. WeChat and Douyin main packages were 4,175,059 B and 4,177,132 B respectively. Each valley package was 7,463,820 B. These checks cover the direct valley layout and chart data. Rendered HUD, host performance and device qualification remain in sections 10 and 11.

## 5. Inventory, arsenal and damage economy

After 1.3–1.4, use the same transactions for bots and humans. Integrate with 4.4–4.5 for world sources.

- [x] 5.1 [6.3 Astra high/xhigh] Implement bounded equipment and stack ownership, transfer validation, split, merge, drop, downgrade and exchange. Exercise all five capacities and every stack limit. Verify conservation under simultaneous claims, duplicates, full grids and failed swaps.
- [x] 5.2 [6.3 Astra medium] Implement the two gun slots, holster, ten weapon profiles, four reserve pools, partial reloads and cycling. Fire every weapon to empty, swap a third gun and confirm loaded and reserved rounds before and after interruption.
- [x] 5.3 [6.3 Astra high/xhigh] Apply attachment eligibility, automatic upgrades, incoming ties, transfer and overflow rules. Measure capacity, reload, recoil, spread, magnification, transition, strafe and bolt cadence across all supported tiers.
- [x] 5.4 [6.3 Astra medium] Implement Evo progression, helmets, shield swapping and five recovery actions. Verify thresholds, partial pools, timing, cancellation and absence of credit for ineligible damage.
- [x] 5.5 [6.3 Astra medium] Implement Frag, Cryo-Arc and Thermite using committed sweeps and common preview. Exercise a doorway, moving host, separated floors, simultaneous effects, owner loss, pre-release cancellation and replay.
- [ ] 5.6 [4 Neon] Deliver the grid, nearby and container views, quick swap, attachment comparison and quick-heal key and wheel. Check pointer, keyboard, gamepad and touch focus, stale rejection, item counts and safe-area bounds.

### Verification for 5.1–5.5

- `examples/frostline/src/royale/inventory.test.ts` used the generated Tables service and Arena inventories. The same actor won a contested pickup after restore and reversed delivery. All five grid sizes retained stack remainders. An ordinary downgrade refused overflow. Explicit drops recovered the excess in grid order. A full death box retained both guns, both shields and all 16 stacks.
- All ten guns fired to empty, then loaded only three available matching rounds. Holstering and replacement cancelled tactical reloads. The fitting tests exercised all 250 gun/part pairs, Summit capacities of 5/6/7/8, stock transitions of 12/11/10/9 steps, incoming optic ties and magazine overflow. Invalid optic tiers and inverted zoom bounds failed CSV validation.
- The shield crossed 150, 400 and 750 credited points with 17 charge intact. A 20-point base hit dealt 40/36/32/28 head damage. All five recovery items were checked before and at completion, after cancellation and after knockdown.
- `examples/frostline/src/royale/ordnance.test.ts` ran committed Rapier queries. A closed doorway blocked Frag and its blast. Replay from step 30 followed the preview and reproduced the state hash. Cryo-Arc followed a translated, rotated body until its step-90 blast and detached on a life change. Two Thermite patches on one floor each produced eight pulses over 240 steps after owner loss, with zero damage upstairs.
- Rapier allowed pickups resting on a floor and behind another operator while blocking a solid wall. A looter took a full box's backpack and then its sixteenth stack. Dropping or exchanging a secondary weapon preserved the primary reload deadline. Cryo-Arc spared the thrower's teammate after the owner entity was destroyed.
- These checks exercise the shared simulation modules in isolation. Match entry wiring, authored loot placement and player-facing controls belong to sections 3, 4 and 5.6.

## 6. Deployment and movement

After 2.4–2.5 and the first physical terrain slice, qualify simulation independently from the art work in section 9.

- [x] 6.1 [6.3 Astra medium] Implement the seeded straight carrier crossing, countdown, map route and voluntary and forced launch. Verify identical paths per seed, variation across seeds and one launch per occupant in each mode.
- [x] 6.2 [6.3 Astra high/xhigh] Add jumpmaster follow, detachment, pitch-driven dive and glide, support-relative flare and motor handoff. Compare glide reach, 24 m brake entry, roof edge and slope landings, ≤4 m/s touchdown and replay after a midair reconnect.
- [x] 6.3 [6.3 Astra medium] Bind Shift sprint, fast starts, C/Ctrl crouch, Space jump and equivalent mobile and pad controls. Measure six-step armed and four-step holstered starts from rest and crouch, ordinary movement and blocked expansion.
- [x] 6.4 [6.3 Astra high/xhigh] Implement the nine-step sprint-to-fire raise. Check immediate visual response, one buffered tap, automatic cadence, early Shift release, cancellation and the actual shot's history time across prediction and reconnect.
- [x] 6.5 [6.3 Astra high/xhigh] Implement the slide burst, cooldown, slope response, reduced capsule, jump carry and ADS chain. Compare equal 120-step runs for ≥10% extra distance, cap downhill speed and verify no repeated boost within 60 steps.
- [x] 6.6 [6.3 Astra medium] Exercise crouch cover and the shared physical jump and vault path over a 1.30 × 0.80 m wall. Verify approach timing, head and muzzle exposure, blocked exit, tall wall, ceiling, bot link, rollback and predicted landing step.

### Verification for 6.1–6.6

- The headless Royale tests exercised all four authored crossings over 64 seeds and launched 32 distinct occupants once each in Solo, Duos and No-Fill. They checked the 180-step countdown, 600-step route, voluntary and forced launches, leader steering, break-off and restored follow state.
- At 60 Hz, a continuous dive travelled 160.43 m and leveling after 60 steps reached 237.33 m. The predicted 24 m crossings latched at 24.28 m and 24.21 m of pre-step foot clearance. Rapier matched the XYZ predictor through roof, edge and slope landings at ≤4 m/s. Restoring the airborne Arena reproduced contact step, pose and state hash. Held movement resumed on the next motor command.
- Keyboard, virtual touch and gamepad samples resolved to the same levels. Standing and crouched starts reached 7.5 m/s in six steps and 9 m/s in four. A tap raised the gun at T and spent one round at T + 9 with the original sequence and the firing step's view sample. Tests covered automatic cadence, early Shift release, interruption, stale claims and checkpoint replay.
- Over 120 flat steps, sprinting covered 14.999 m and the step-one slide with a step-seven jump covered 17.955 m (+19.7%). A 44 m ramp at 0.4 radians sustained a slide with a measured peak of 15.966 m/s. Repeated crouch edges granted no second boost before step 60. A separate 150 m single-box ramp probe briefly lost physical support. This oversized collider remains an engine qualification case.
- The 1.08 m crouched capsule stayed low under a beam and behind cover. From 2.50 m at 7.50 m/s, the player and a restored bot link cleared a 1.30 × 0.80 m wall and landed on predicted step 58 at x = 6.8125 m. Late, tall, deep, overhead-blocked and exit-blocked approaches rejected the vault pose.
- These checks cover the simulation modules with real fixed colliders and local checkpoint restores. Room transport, the playable scene and presentation remain separate integration tasks.

## 7. Aim and firefights

After 2.3, 3.2 and the first gun and control profiles, pair the simulation and presentation owners on one reference shot.

- [x] 7.1 [6.3 Astra high/xhigh] Resolve recorded rays, directional aim, physical eye and muzzle checks and separate raw and faded reticles. Verify zero-spread registration within one logical pixel through an elevated window, blocked sill, camera turn, letterbox, capture and restore.
- [x] 7.2 [6.3 Astra high/xhigh] Retain a directly contacted part offset for 13 steps. Exercise slight target motion, deliberate departure, new contact, lost sight or range, changed stance and identity replacement. Verify the cursor remains raw and retention cannot renew itself.
- [x] 7.3 [4 Neon] Bind hold and toggle RMB, optic zoom, ADS exit and touch equivalents. Measure cone, visible reach, spread, recoil, stock-dependent transitions and strafe speed. Verify panel closure cannot fire or re-enter ADS.
- [x] 7.4 [6.3 Astra high/xhigh] Resolve the six hit volumes using bounded view time and stable projectile order. Test 20/16/40/36/32/28 damage, equal-distance cover, the 12-step limit, a dead target in a volley and a changed blocker. Verify one gold headshot response and no concealed location leak.
- [x] 7.5 [6.3 Astra medium] Complete the first public paired slice through readiness, carrier, pickup, sprint, shot, correction and result. Replay its authoritative record offline and compare every committed decision and hash.

### Simulation verification for 7.1–7.5

- `firefight.test.ts` sampled recorded v5 input in a letterboxed headless view. The central impact matched the logical pointer within one pixel through an elevated window before and after a quarter turn and zoom. A raised sill stopped the muzzle while the eye retained sight of the head. Capture, outside input, directional aim and Arena restore were exercised with Rapier.
- Head and off-centre torso offsets followed the quadratic decay and cleared at elapsed step 13. Tests covered cumulative pointer travel, fresh part and actor contact, loss of sight or range, elimination, identity replacement and a motor-driven crouch with a new segment.
- The 32 × 6 × 16 history held 3,072 shapes. A six-pellet volley used H − 12 and the current muzzle. A moved blocker forced H. Cover won exact equality and a 1 mm gap exposed the torso. Tests measured 20/16/40/36/32/28 damage, shield depletion, ordered pass-through, a single gold 48-damage headshot cue across rollback and no shooter feedback for concealed hits.
- `ads.test.ts` exercised secondary mouse, gamepad and virtual button input, hold and toggle, a simulated capture/close/release, 12/11/10/9-step transitions and iron/4×/8× reach of 32/90/135 m on Summit. The mounted Valley test held forward sprint across Tab and M, blocked both triggers through closure, then verified a fresh RMB and a one-round shot. Device listening remains open under 9.8.
- The WebKit paired development test reached playing on two distinct seats and resumed B. The seed 42 in-memory room test used two predicted clients, actual carrier and motor steps, a Traverse pickup at Depot, sprint, firing, prediction corrections, 150 damage, one kill and the victim's placement. Offline playback verified the authoritative recording, each recorded step hash, the full Outcome and Damage streams and the final Arena hash.
- A cold App resumed using platform storage without another sign-in. It retained the seat, health and pack revision, resumed movement after a 503, and cleared ownership on a 410. The bundled regional duel verified independent guest credentials and persisted both interrupted outcomes across a server restart.

## 8. Squad lifecycle, storm and results

After 2.2, 3.4, 5.1 and 7.4, integrate the results view and storm work independently.

- [x] 8.1 [6.3 Astra high/xhigh] Implement life transitions, three knockdown shields, bleed-out, rescue and simultaneous wipes. Race damage against rescue and expiry. Verify last-standing loss, one full box per elimination, tied placement and a draw.
- [x] 8.2 [6.3 Astra high/xhigh] Implement the 360-step box recovery right, protected re-entry and stale-life rejection. Test an empty box, blocked spawn, interruption, partner departure, terminal race, second death and fresh baseline without duplicating equipment.
- [ ] 8.3 [4 Neon] Deliver progress ring, recovery audio and effects, live squadmate spectating and toggleable Death Recap. Verify partner HP, Evo, guns, ammo, count and timer stay current while the panel opens, closes and reconnects.
- [x] 8.4 [6.3 Astra high/xhigh] Accumulate per-life damage logs and per-member statistics. Verify attacker, weapon, head/body counts, incoming and outgoing totals, assists and survival through respawn. Persist one authorized result across early wipe, retry and final settlement.
- [ ] 8.5 [4 Neon] Implement Squad Eliminated and Champion summaries. Verify placement and both members' stats, pending-result feedback and one-click Play Again or Return to Lobby after either outcome.
- [x] 8.6 [6.3 Astra medium] Implement six nested forecasts and escalating direct damage. Check every phase boundary, an exact-edge position, five-second round-four lethality, collapse at centre and replay across the last pulse.
- [ ] 8.7 [4 Neon] Connect tactical map, minimap, current and preview rings, safe bearing, wall, hum and HUD countdown. Compare against the same simulation sample throughout carrier flight, combat and spectator mode.

### Core simulation verification for 8.1, 8.2, 8.4 and 8.6

- `examples/frostline/src/royale/lifecycle.test.ts` exercised the frozen roster in an ECS World with project tables loaded by the Relay App. The tests covered directional 100/200/300-point guards, a 300-step rescue, damage and expiry races, simultaneous squad losses, tied placement, a draw and one intact 16-cell loadout per elimination.
- The 360th held step restored a fresh life from an empty box, with the same Arena hash after rollback. Tests covered blocked placement and fallback, departure, controller changes, terminal races, old inputs, a second box and 120 steps of attack protection with continued storm damage.
- The 32-member fixture checked authorized paged recaps and rollback. Tests checked individual pellets, head and limb totals, the 600-step assist boundary, survival across lives and a frozen early result through a retry and Champion settlement. The result lives in the Arena. Durable storage after room closure, transport authentication and live terrain queries remain integration work.
- All six waits and closures matched the CSV. The opening corner and exact edges stayed safe, round four removed 100 HP in 300 steps through full armor, and the final centre took damage. Replaying the last pulse reproduced the event payloads, Arena bytes and hash.

## 9. Voxel assets and audio

Start after 1.4. Parallelize independent asset families. The rig owner accepts shared attachment and motion changes.

- [x] 9.1 [4 Neon] Produce or refit the ten editable gun models and every attachment. Inspect loose, equipped and preview geometry through aim, fire, cycling, swap and reload. Verify mount alignment and delivery budgets.
- [x] 9.2 [4 Neon] Model ammo, backpacks, shields, helmets, consumables, ordnance, bins, death boxes, recovery beacon and care packages. Compare the complete catalog against actual scene and inventory appearances at full resolution.
- [x] 9.3 [4 Neon] Produce voxel carrier, thrusters, modular buildings, furniture, props and approved far proxies. Check silhouettes and collision apertures in air, outside, inside and through windows.
- [x] 9.4 [4 Neon] Author layered dive, bank, glide, brake, touchdown, crouch, slide, jump, tucked vault, knock and recovery poses. Inspect both operator variants for ground contact, joint clipping, weapon alignment and continuity without animated displacement.
- [x] 9.5 [4 Neon] Bind twin squad trails, flare, landing burst, slide trenches, dust, combat and rescue cues. Verify 64 readable airborne strands, budget attribution, surface changes and one occurrence across correction.
- [x] 9.6 [Helium] Reconcile model, motion, cue and subpackage inventories against the catalog. Confirm every source resolves through the delivered build and record the take, license or provenance and measured budget.
- [x] 9.7 [4 Neon] Generate and audition original weapon, reload, movement, aircraft, recovery, gear, combat and storm effects using the Sound plugin. Check three distinct shots and two reloads per gun, timing, trims, peaks and loop seams.
- [ ] 9.8 [4 Neon] Integrate variant pools, surface friction, obstruction, indoor reverb and fallback tails. Log listening tests on headphones and phone speakers during rapid fire, knock, shield break, headshot, Evo, ring, indoor transition and reconnect.

### Valley catalog reconciliation

- The shipped sources consist of 105 voxel models, 13 motion documents, 30 clips, three animation machines, nine spatial VFX documents, six textures, one ring shader and 102 WAV takes. The 22 CSV files reference 86 distinct model paths. The other 19 cover scenery, operators and equipment. The project-authored models and animation sources are under the example’s Apache-2.0 package license. Audio provenance and take ordering are recorded below. Source checks resolved model, clip, machine, texture and audio paths. The ordnance table selects cryo-blast and thermite-burn dynamically, and both play in the mounted effects test.
- The project checker measured models, audio and valley textures at 4,124,798 / 1,367,836 / 25,492 bytes on Web and 4,124,812 / 1,367,850 / 25,506 bytes on each mini-game target. Navigation is compiled through the Valley authoring recipe. The duplicate text export, old scene and obsolete stage entry were removed.

### 9A asset evidence

- The [catalog](../../../examples/frostline/README.md#royale-content-contract) resolves 86 distinct model paths. Only the empty backpack has no model. The ten gun meshes use 454–644 triangles each. All 106 compatible fittings touched the gun with zero overlapping cells. Across 61 samples of each of six Ranger takes, the four existing muzzle positions agreed with the refitted models to within 1 μm per axis. Relay tests exercised aim, fire, reload and swap. The animation library resolved the ten cycle clips, compatible sockets and the bin lid clip.
- Voxel previews covered loose and fitted equipment, tier markings, props and the station exterior and cutaway. The delivered bin mesh opened around its rear hinge. All 50 structural instances matched their box colliders cell by cell. Both 20-step flights cleared 1.76 m above the treads up to the roof. Doors measure 1.60 × 2.40 m and windows 2.56 × 1.36 m. The furnished station uses 2,720 triangles and the carrier 1,230. Their far models use 12 and 216 respectively, and the spruce proxy uses 84.
- Offline project checks reported zero errors. The models package measured 4,205,188 B on Web and 4,282,758 B on both mini-game targets, including the stage entry on those targets. WeChat and Douyin main packages exceeded the 4,000,000 B warning threshold with 13,866 B and 11,632 B remaining under the hard limit.
- The checks above cover asset production. Full-resolution scene and inventory comparisons for the new catalog, live traversal and aerial proxy approval still depend on the level, inventory and rendering integrations in 4.2, 5.2–5.6 and 10.3–10.5.

### Audio review (2026-12-24)

- Sound supplied the original effects. The accepted edits are the 102 files in `examples/frostline/tables/audio.csv`. Each gun has three layered reports and separate tactical and empty reloads in that order. The 1.5 s recovery loop repeats four times over 360 steps at 60 Hz. All 11 loops retain PCM for sample-accurate cuts. Takten's audio importer encodes 91 one-shots to MP3.
- Codex auditioned the individual edits, doubled loops and decoded release sequence using in-session audio playback. A 17 s offline mix covered rapid fire, three footstep surfaces, indoor tails, shield break, headshot, knock, Evo, storm and recovery. Shortened the metallic ping, softened the magazine and dry-fire transients and recut similar reload attacks. The final mix retained distinct alerts with no obvious seam clicks or abrasive outliers.
- Waveform and eight-band spectral checks covered all source and release takes. The 24 kHz mono PCM16 sources total 1,500,389 samples (3,005,266 bytes with headers), with zero sample sum per file and zero-valued loop endpoints. Decoded release peak reached −2.62 dBFS, RMS ranged from −29.17 to −18.79 dBFS, and the longest time below 1% of peak at the start and end was 2.5 ms and 34.92 ms. Maximum normalized cross-correlation over all lags within any shot pool was below 0.705. Audio packages measured 1,367,836 bytes on Web and 1,367,850 bytes on both mini-game targets.
- The Valley entry now drives ten station zones, operator-relative listener poses, shot and reload variants, stride contacts, slides, blasts, combat feedback, rescue and ring sources. The mixer tests cover all ten pools, tagged floor changes, committed wall and floor obstruction, a single voice slot, correction and timeline resume. Live headphone and phone-speaker sessions, including online reconnect, remain open for 9.8. Record listener, device, take and result with the playable Royale encounters.

### 9C animation and effect evidence

- The [presentation fixture](../../../examples/frostline/src/royale/presentation.test.ts) runs the playable Valley scene with the Royale roster. Both skins kept the root at rest and all ten muzzle sockets within 1 μm of the transformed weapon reference. Checks covered knee separation, planted sole error below 12 mm, frame-to-frame hand, head and boot travel below 0.33 m at 60 Hz, crouch-walk with ADS, reload and healing, and restored touchdown compression over the 12-step recovery. A separate probe transformed the voxel bounds of both skins through the sampled poses and checked ground clearance during contact, crouch, slide, knock and return to standing.
- At a 512 m orthographic span and 720 logical pixels of height, a 32-actor low-tier probe of the Three.js particle backend admitted 896/896 squad trail points and 192/192 jet points. It produced 64 separate strands in each of two draws, 1,920 triangles total and zero remaining effect meshes after disposal. The sampled trail pairs measured 1.84 px wide per strand with a 2.96 px gap along the camera horizontal axis. Tests covered 32 distinct tints, shared squad tint, stationary fading tails, snow, ice and hard surfaces, support-normal landing dust, recovery cancellation, corrected hits, ordnance and rescue, and zero retained bindings and drawable charges on scene exit. A full flare restore delivered one contact cue. The stress case reserved seven movement batches and admitted 25 concurrent combat drawables within the low-tier limit of 32.
- Offline verification passed 93 Frostline tests across 16 files and all 55 strict OpenSpec checks. The project check returned zero errors and 113 warnings. Web, WeChat and Douyin models packages measured 4,413,499 B, 4,515,052 B and 4,515,052 B respectively. WeChat and Douyin retained 32,470 B and 30,247 B of main package headroom. The integration fixture supplies Royale actor state and lifecycle outcomes. The normal match entry, full-valley camera, device captures and independent visual inspection remain in sections 3, 8 and 10.

## 10. Continuous play and rendering

After 2.7, integrate the level, motion, media and lifecycle sections through the regular player entry.

- [ ] 10.1 [6.3 Astra high/xhigh] Wire prewarm, streaming, cancellation and generation-scoped retention. Trace shaders, material and model variants, particle programs and audio banks. Verify zero first-use blocking work at reveal, flare, landing, shot, ADS and first closure.
- [x] 10.2 [4 Neon] Blend the lobby, queue, carrier, dive, brake, landing, combat, knock, revive, spectator, summary and replay views. Interrupt blends and check pitch, framing and offsets within the design tolerances. Verify next-frame action feedback and ≤250 ms entry to replay preparation.
- [ ] 10.3 [6.3 Astra medium] Configure spatial chunks, instancing, projected detail, room visibility, far range, shadows and fog. Capture all POIs and 64 trails above 180 m with zero hidden interior draws, then verify complete models and exposed rooms during descent.
- [ ] 10.4 [6.3 Astra high/xhigh] Measure cold and retained transitions and both workloads per host. At 720p verify air ≤110 draws/180k triangles, ground ≤90/140k and p95/p99 ≤16.67/20 ms. At 540p verify ≤72/95k, ≤65/85k and ≤33.34/40 ms respectively. Fail on a blank frame, an unexplained snap or an interval above two periods.
- [ ] 10.5 [4 Neon] Inspect 1:1 captures in quadrants and measure bounds, contrast, minimap, reticles and host capsules at varied aspect ratios. Obtain independent visual review and verify no stale actors, retained voices or resource growth after 50 rematches and disposal.

### Valley presentation integration evidence

- The mounted game exercises all twelve orthographic views across the local entry and peer queue. Tests follow a banked jump, ADS, braking, contact, knockdown, rescue, partner observation and settlement. A touch rematch enters the local carrier countdown within four frames and blends through replay framing. Interruption probes bound the residual at one pixel and 0.1 degrees, check next-frame action receipts and complete the replay blend within 250 ms. Seed 42 captures at 1280 × 720 covered the carrier, early dive and ground. Device frame pacing, remote matchmaking latency and independent visual review remain open.

- The mounted test checked a 128-segment open wall, its depth and normal shader inputs, 224 m height, animated closure uniforms, shared ring sample, collapse and disposal. The compiled scene produced all ten far station placements, distance gates on interior models and 64 distinct strands above 180 m. The scoped preparation test verified invalidation, replacement and cancellation during acquisition. GPU draw counts, exposed-room captures, shader and particle preparation and first-use timings remain open.

## 11. Integrated release evidence

After gameplay and target integration, exercise the complete delivered revision. Preserve the measured profile, failed cases and outstanding host evidence.

- [ ] 11.1 [Helium] Update example controls, mode and entry instructions, table references, generated project artifacts and seed 42 script with their owning changes. Run the documented paths in a clean checkout and verify obsolete recordings receive a compatibility error.
- [ ] 11.2 [6.3 Astra medium] Run `bun run check`, `bun run test`, project check and Web, WeChat, Douyin and server builds. Capture package, memory, solver and media reports, and verify the same fingerprint across compatible targets.
- [ ] 11.3 [6.3 Astra high/xhigh] Exercise 1+31 through 32+0, including 2+30, 8+24 and 16+16. Measure step pace, input response, memory, egress, replay, loss, network switch and grace expiry. Compare 32 real connections separately from bot workloads.
- [ ] 11.4 [4 Neon] Verify the generated bundled image and China pilot through Coolify and EdgeOne from two domestic networks. Check TLS, real WSS negotiation, separate caching, readiness, existing-seat recovery, result retrieval, timed drain and rollback on matching revisions.
- [ ] 11.5 [6.3 Astra high/xhigh] Run `openspec validate --all --strict --no-interactive` and `git diff --cached --check`. Reconcile each scenario with its observed evidence and independent approval for every staged tree. Keep any unverified device or service gate open.

### Valley entry checks

- The [example guide](../../../examples/frostline/README.md) and seed 42 script now use Valley. The normal development server acknowledged the proxy and served the guest endpoint. The paired launcher interrupted loading, started two guests, disconnected B and reclaimed the same seat. The recording check rejected an obsolete layout before changing the world. Six local 900-step runs and the Web, WeChat and Douyin test configurations produced state hash 3050241855. The documented manual online party flow and a separate clean-checkout rerun remain open for 11.1.

## Workflow follow-up

- Archive through OpenSpec after implementation, target qualification and independent approval. Verify the archived requirements and strict validation results.
