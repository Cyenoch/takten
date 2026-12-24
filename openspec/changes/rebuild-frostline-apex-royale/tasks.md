# Tasks

Run independent sections in parallel once their listed inputs are available. Assign a single writer to each shared file, especially the project manifest, scene, catalog, animation rig, action declaration and host registration. The integration owner merges contributions to those files. Complexity tags indicate the expected assignment for each item.

Every implementation commit requires a separate review session before commit. The reviewer must fully read and follow `independent-commit-review/SKILL.md` and its `references/deep-checklists.md`, trace callers and constraints in both directions, verify external contracts from primary sources and check observable tests, performance, concurrency, security and architecture. Record both reading references, staged tree, scope, checks and `VERDICT: APPROVE | REQUEST_CHANGES | ESCALATE`. Resolve findings and obtain independent approval of the resulting tree before committing. Run `bun run check` and the affected behavior checks for every commit. Keep implementation tasks open until their evidence is available.

## 1. Baseline and interfaces

- [ ] 1.1 [Helium] Record the current scene, content inventory, inputs, seed 42 trace and performance by host. Verify the existing gameplay checks and document measured versus unavailable baselines.
- [ ] 1.2 [6.3 Astra high/xhigh] Map all 25 P0 dependencies and the separate rendering prerequisite in the design to their published entry points. Verify availability in a clean build and record blockers per consuming section.
- [ ] 1.3 [6.3 Astra high/xhigh] Define the portable match, life, motion, action, item and event layouts and their owning files. Verify representative values round-trip, stale revisions fail before activation and no server dependency reaches a game client.
- [ ] 1.4 [6.3 Astra medium] Define typed content tables and stable source IDs for guns, equipment, POIs, loot, routes, motion and cues. Exercise table validation through project checks with an invalid socket, missing model and duplicate site.

## 2. General engine prerequisites

After 1.2, split by package owner. Coordinate the server and net declarations before landing either consumer. Keep all fixtures game-agnostic.

- [ ] 2.1 [6.3 Astra high/xhigh] Extend managed reservations for authorized groups. Race a pair against a single for two places, retry both, change membership and disconnect during Hello. Verify one compatible placement or complete release.
- [ ] 2.2 [6.3 Astra high/xhigh] Add restricted observation and fresh-life activation to the frozen seat path. Verify reconnect, revocation, old input, a late baseline and terminal settlement through independent clients.
- [ ] 2.3 [6.3 Astra high/xhigh] Extend committed hit history with bounded subshape keys. Exercise reordered, missing, duplicate and excess shapes, life breaks, wrap and same-tick restore. Compare exact intersections with stationary physical shapes.
- [x] 2.4 [6.3 Astra high/xhigh] Share static motor jump windows, achieved velocity, support normals and foot-anchored capsule changes. Compare 10,000 seeded steps and 1–16-step replay suffixes on slopes, low beams and ledges. Verify the twelve-command cost and position gates.
- [x] 2.5 [6.3 Astra high/xhigh] Add collision-constrained XYZ controller prediction and transfer to motor intent. Verify a platform edge, lower floor, blocked travel and exactly one movement owner on the contact step.
- [ ] 2.6 [6.3 Astra high/xhigh] Integrate restorable route continuation in spatial navigation. Verify a 96-polygon route with a crossing at entry 32, invalidation, cold restore and hard exhaustion while fixed-capacity queries retain their contract.
- [ ] 2.7 [6.3 Astra high/xhigh] Coordinate the separate general spatial streaming and LOD change. Confirm public chunk, instance, zone, fog, shadow, clip-range and preparation behavior with two cameras, delayed detail and device replacement before integrating the aerial view.
- [ ] 2.8 [4 Neon] Update affected API references, authoring commands and existing consumers with each owner. Verify generated docs, single-shape callers, other motor users, ordinary room admission and unrelated 2D games through their normal entry points.

### Verification for 2.4 and 2.5

- The independent live and predicted Apps in `packages/backends/physics3d-rapier/src/staticMotor.test.ts` matched at every boundary of 10,000 seeded steps (80 runs of 125 steps, seed `0x42b1`). Each sampled suffix of length 1–16 ran twice. Maximum and p99 position errors were 0 m. All 961 samples under the beam retained the ramp support, reduced height and positive clearance. All 80 runs expanded after exit. The second eligible grace step allowed takeoff and the third rejected it.
- The XYZ fixture crossed the edge in one run and landed on the platform in another. It checked downward queries, wall constraints, one accepted input on contact, the first steering step, midair expiry and replay from before contact. The focused physics and example suites passed 117 tests with 56,847 assertions.
- On Apple M5 Pro, Bun 1.5.0, 60 Hz, each timing used 300 warm-ups and 2,000 twelve-command samples. Standalone elapsed p95 / p99 in ms were 0.093 / 0.133 with jump and release, 0.282 / 0.386 for the wall slide and 0.286 / 0.373 for the 1,056-collider example. During concurrent compilation earlier runs exceeded the wall-time gate (p99 of 4.073, 20.402 and 4.078 ms respectively). These measurements qualify this host only.
- The 64-replay heap probes measured zero additional functions and lexical environments, 0.031 arrays per replay including sampling, and 26.58 / 53.58 / 50.58 objects respectively. Example WASM memory held at 4,456,448 bytes after warm-up and 4,915,200 bytes after 40, 80 and 120 restore/rebind cycles. Native resources returned to zero on disposal.

## 3. Match and room composition

After 1.3, parallelize offline composition and host wiring. Integrate 2.1–2.3 when the respective paths are ready.

- [ ] 3.1 [6.3 Astra high/xhigh] Separate portable simulation, offline, prepared server and predicted client entry points. Move round state off the player. Verify slot swaps, loss of the first actor, two isolated rooms and a local match with networking disabled.
- [ ] 3.2 [6.3 Astra high/xhigh] Bind the shared 60/30 Hz declaration, 33 host slots, private checkpoint, visible fields and outcomes. Measure maximum input, snapshot and baseline sizes, reject a changed fingerprint and test same-ACK correction without duplicate feedback.
- [ ] 3.3 [6.3 Astra medium] Implement invitations, party readiness, mode and No-Fill constraints, a visible 15-second queue and cancellation. Check incompatible builds, changed parties, late assignment and zero ready players.
- [ ] 3.4 [6.3 Astra high/xhigh] Freeze the roster and assign bot controllers. Verify partial and full rosters, odd voluntary singles, premade pairs, No-Fill isolation, no post-lock newcomers and an offline bot partner.
- [ ] 3.5 [6.3 Astra medium] Implement committed bot takeover and authorized return. Race recovery before and at the 30-second boundary and verify old controls, current kit, downed deadlines and projectiles.
- [ ] 3.6 [4 Neon] Document local, online and paired development entry paths. Exercise the shared development launcher with two independent identities, an interrupted load, restart and successful re-entry.

## 4. Valley, cover and loot

After 1.4, build location content in parallel with sections 3, 5 and 9. One scene owner assembles the district prefabs.

- [ ] 4.1 [4 Neon] Author the 512 m valley, ten POIs, road network, outposts, terrain, cover and map data. Compare boundaries and actual elevation against the navigation bake, collisions and both maps.
- [ ] 4.2 [4 Neon] Add multi-room interiors and three multi-storey compounds with alternate exits, roof access, stairs, windows, lighting and loot anchors. Walk every floor and verify headroom and visible openings against physical queries.
- [ ] 4.3 [6.3 Astra medium] Bind occupancy and per-view roof and upper-floor cutaways. Check entry, stairs, exit, spectator transfer and two opposing observers with shots and loot separated by floors.
- [ ] 4.4 [6.3 Astra medium] Implement independent seed streams, weighted tiers, Hot Zone, bundle guarantees and bins. Compare source inventories under reversed opening order, changed bot draws, same-seed restore and multiple seeds. Check all positive pools and reachable placements.
- [ ] 4.5 [6.3 Astra medium] Deliver announced care packages on rounds two and four. Verify no access before landing, a valid reachable site, one winning claim and no depletion reset after replay.
- [ ] 4.6 [6.3 Astra medium] Integrate bot landing goals, gear selection, sight, hearing, spacing, rotation, hazard avoidance and partner rescue with 2.6. Observe long routes through occupied buildings and verify identical cold-cache decisions.

## 5. Inventory, arsenal and damage economy

After 1.3–1.4, use the same transactions for bots and humans. Integrate with 4.4–4.5 for world sources.

- [ ] 5.1 [6.3 Astra high/xhigh] Implement bounded equipment and stack ownership, transfer validation, split, merge, drop, downgrade and exchange. Exercise all five capacities and every stack limit. Verify conservation under simultaneous claims, duplicates, full grids and failed swaps.
- [ ] 5.2 [6.3 Astra medium] Implement the two gun slots, holster, ten weapon profiles, four reserve pools, partial reloads and cycling. Fire every weapon to empty, swap a third gun and confirm loaded and reserved rounds before and after interruption.
- [ ] 5.3 [6.3 Astra high/xhigh] Apply attachment eligibility, automatic upgrades, incoming ties, transfer and overflow rules. Measure capacity, reload, recoil, spread, magnification, transition, strafe and bolt cadence across all supported tiers.
- [ ] 5.4 [6.3 Astra medium] Implement Evo progression, helmets, shield swapping and five recovery actions. Verify thresholds, partial pools, timing, cancellation and absence of credit for ineligible damage.
- [ ] 5.5 [6.3 Astra medium] Implement Frag, Cryo-Arc and Thermite using committed sweeps and common preview. Exercise a doorway, moving host, separated floors, simultaneous effects, owner loss, pre-release cancellation and replay.
- [ ] 5.6 [4 Neon] Deliver the grid, nearby and container views, quick swap, attachment comparison and quick-heal key and wheel. Check pointer, keyboard, gamepad and touch focus, stale rejection, item counts and safe-area bounds.

## 6. Deployment and movement

After 2.4–2.5 and the first physical terrain slice, qualify simulation independently from the art work in section 9.

- [ ] 6.1 [6.3 Astra medium] Implement the seeded straight carrier crossing, countdown, map route and voluntary and forced launch. Verify identical paths per seed, variation across seeds and one launch per occupant in each mode.
- [ ] 6.2 [6.3 Astra high/xhigh] Add jumpmaster follow, detachment, pitch-driven dive and glide, support-relative flare and motor handoff. Compare glide reach, 24 m brake entry, roof edge and slope landings, ≤4 m/s touchdown and replay after a midair reconnect.
- [ ] 6.3 [6.3 Astra medium] Bind Shift sprint, fast starts, C/Ctrl crouch, Space jump and equivalent mobile and pad controls. Measure six-step armed and four-step holstered starts from rest and crouch, ordinary movement and blocked expansion.
- [ ] 6.4 [6.3 Astra high/xhigh] Implement the nine-step sprint-to-fire raise. Check immediate visual response, one buffered tap, automatic cadence, early Shift release, cancellation and the actual shot's history time across prediction and reconnect.
- [ ] 6.5 [6.3 Astra high/xhigh] Implement the slide burst, cooldown, slope response, reduced capsule, jump carry and ADS chain. Compare equal 120-step runs for ≥10% extra distance, cap downhill speed and verify no repeated boost within 60 steps.
- [ ] 6.6 [6.3 Astra medium] Exercise crouch cover and the shared physical jump and vault path over a 1.30 × 0.80 m wall. Verify approach timing, head and muzzle exposure, blocked exit, tall wall, ceiling, bot link, rollback and predicted landing step.

## 7. Aim and firefights

After 2.3, 3.2 and the first gun and control profiles, pair the simulation and presentation owners on one reference shot.

- [ ] 7.1 [6.3 Astra high/xhigh] Resolve recorded rays, directional aim, physical eye and muzzle checks and separate raw and faded reticles. Verify zero-spread registration within one logical pixel through an elevated window, blocked sill, camera turn, letterbox, capture and restore.
- [ ] 7.2 [6.3 Astra high/xhigh] Retain a directly contacted part offset for 13 steps. Exercise slight target motion, deliberate departure, new contact, lost sight or range, changed stance and identity replacement. Verify the cursor remains raw and retention cannot renew itself.
- [ ] 7.3 [4 Neon] Bind hold and toggle RMB, optic zoom, ADS exit and touch equivalents. Measure cone, visible reach, spread, recoil, stock-dependent transitions and strafe speed. Verify panel closure cannot fire or re-enter ADS.
- [ ] 7.4 [6.3 Astra high/xhigh] Resolve the six hit volumes using bounded view time and stable projectile order. Test 20/16/40/36/32/28 damage, equal-distance cover, the 12-step limit, a dead target in a volley and a changed blocker. Verify one gold headshot response and no concealed location leak.
- [ ] 7.5 [6.3 Astra medium] Complete the first public paired slice through readiness, carrier, pickup, sprint, shot, correction and result. Replay its authoritative record offline and compare every committed decision and hash.

## 8. Squad lifecycle, storm and results

After 2.2, 3.4, 5.1 and 7.4, integrate the results view and storm work independently.

- [ ] 8.1 [6.3 Astra high/xhigh] Implement life transitions, three knockdown shields, bleed-out, rescue and simultaneous wipes. Race damage against rescue and expiry. Verify last-standing loss, one full box per elimination, tied placement and a draw.
- [ ] 8.2 [6.3 Astra high/xhigh] Implement the 360-step box recovery right, protected re-entry and stale-life rejection. Test an empty box, blocked spawn, interruption, partner departure, terminal race, second death and fresh baseline without duplicating equipment.
- [ ] 8.3 [4 Neon] Deliver progress ring, recovery audio and effects, live squadmate spectating and toggleable Death Recap. Verify partner HP, Evo, guns, ammo, count and timer stay current while the panel opens, closes and reconnects.
- [ ] 8.4 [6.3 Astra high/xhigh] Accumulate per-life damage logs and per-member statistics. Verify attacker, weapon, head/body counts, incoming and outgoing totals, assists and survival through respawn. Persist one authorized result across early wipe, retry and final settlement.
- [ ] 8.5 [4 Neon] Implement Squad Eliminated and Champion summaries. Verify placement and both members' stats, pending-result feedback and one-click Play Again or Return to Lobby after either outcome.
- [ ] 8.6 [6.3 Astra medium] Implement six nested forecasts and escalating direct damage. Check every phase boundary, an exact-edge position, five-second round-four lethality, collapse at centre and replay across the last pulse.
- [ ] 8.7 [4 Neon] Connect tactical map, minimap, current and preview rings, safe bearing, wall, hum and HUD countdown. Compare against the same simulation sample throughout carrier flight, combat and spectator mode.

## 9. Voxel assets and audio

Start after 1.4. Parallelize independent asset families. The rig owner accepts shared attachment and motion changes.

- [ ] 9.1 [4 Neon] Produce or refit the ten editable gun models and every attachment. Inspect loose, equipped and preview geometry through aim, fire, cycling, swap and reload. Verify mount alignment and delivery budgets.
- [ ] 9.2 [4 Neon] Model ammo, backpacks, shields, helmets, consumables, ordnance, bins, death boxes, recovery beacon and care packages. Compare the complete catalog against actual scene and inventory appearances at full resolution.
- [ ] 9.3 [4 Neon] Produce voxel carrier, thrusters, modular buildings, furniture, props and approved far proxies. Check silhouettes and collision apertures in air, outside, inside and through windows.
- [ ] 9.4 [4 Neon] Author layered dive, bank, glide, brake, touchdown, crouch, slide, jump, tucked vault, knock and recovery poses. Inspect both operator variants for ground contact, joint clipping, weapon alignment and continuity without animated displacement.
- [ ] 9.5 [4 Neon] Bind twin squad trails, flare, landing burst, slide trenches, dust, combat and rescue cues. Verify 64 readable airborne strands, budget attribution, surface changes and one occurrence across correction.
- [ ] 9.6 [Helium] Reconcile model, motion, cue and subpackage inventories against the catalog. Confirm every source resolves through the delivered build and record the take, license or provenance and measured budget.
- [ ] 9.7 [4 Neon] Generate and audition original weapon, reload, movement, aircraft, recovery, gear, combat and storm effects using the Sound plugin. Check three distinct shots and two reloads per gun, timing, trims, peaks and loop seams.
- [ ] 9.8 [4 Neon] Integrate variant pools, surface friction, obstruction, indoor reverb and fallback tails. Log listening tests on headphones and phone speakers during rapid fire, knock, shield break, headshot, Evo, ring, indoor transition and reconnect.

## 10. Continuous play and rendering

After 2.7, integrate the level, motion, media and lifecycle sections through the regular player entry.

- [ ] 10.1 [6.3 Astra high/xhigh] Wire prewarm, streaming, cancellation and generation-scoped retention. Trace shaders, material and model variants, particle programs and audio banks. Verify zero first-use blocking work at reveal, flare, landing, shot, ADS and first closure.
- [ ] 10.2 [4 Neon] Blend the lobby, queue, carrier, dive, brake, landing, combat, knock, revive, spectator, summary and replay views. Interrupt blends and check pitch, framing and offsets within the design tolerances. Verify next-frame action feedback and ≤250 ms entry to replay preparation.
- [ ] 10.3 [6.3 Astra medium] Configure spatial chunks, instancing, projected detail, room visibility, far range, shadows and fog. Capture all POIs and 64 trails above 180 m with zero hidden interior draws, then verify complete models and exposed rooms during descent.
- [ ] 10.4 [6.3 Astra high/xhigh] Measure cold and retained transitions and both workloads per host. At 720p verify air ≤110 draws/180k triangles, ground ≤90/140k and p95/p99 ≤16.67/20 ms. At 540p verify ≤72/95k, ≤65/85k and ≤33.34/40 ms respectively. Fail on a blank frame, an unexplained snap or an interval above two periods.
- [ ] 10.5 [4 Neon] Inspect 1:1 captures in quadrants and measure bounds, contrast, minimap, reticles and host capsules with reduced motion and varied aspect ratios. Obtain independent visual review and verify no stale actors, retained voices or resource growth after 50 rematches and disposal.

## 11. Integrated release evidence

After gameplay and target integration, exercise the complete delivered revision. Preserve the measured profile, failed cases and outstanding host evidence.

- [ ] 11.1 [Helium] Update example controls, mode and entry instructions, table references, generated project artifacts and seed 42 script with their owning changes. Run the documented paths in a clean checkout and verify obsolete recordings receive a compatibility error.
- [ ] 11.2 [6.3 Astra medium] Run `bun run check`, `bun run test`, project check and Web, WeChat, Douyin and server builds. Capture package, memory, solver and media reports, and verify the same fingerprint across compatible targets.
- [ ] 11.3 [6.3 Astra high/xhigh] Exercise 1+31 through 32+0, including 2+30, 8+24 and 16+16. Measure step pace, input response, memory, egress, replay, loss, network switch and grace expiry. Compare 32 real connections separately from bot workloads.
- [ ] 11.4 [4 Neon] Verify the generated bundled image and China pilot through Coolify and EdgeOne from two domestic networks. Check TLS, real WSS negotiation, separate caching, readiness, existing-seat recovery, result retrieval, timed drain and rollback on matching revisions.
- [ ] 11.5 [6.3 Astra high/xhigh] Run `openspec validate --all --strict --no-interactive` and `git diff --cached --check`. Reconcile each scenario with its observed evidence and independent approval for every staged tree. Keep any unverified device or service gate open.

## Workflow follow-up

- Archive through OpenSpec after implementation, target qualification and independent approval. Verify the archived requirements and strict validation results.
