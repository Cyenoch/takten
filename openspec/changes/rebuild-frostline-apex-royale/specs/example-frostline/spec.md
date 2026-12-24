# Spec Delta

## Purpose

Frostline lets players survive a fast tactical 3D voxel battle royale alone or with a partner. Its local and hosted matches share movement, combat, loot and squad rules.

## ADDED Requirements

### Requirement: Shared operator rules

Every human and bot SHALL use the same equipment, traversal, damage, visibility and survival rules. Operators SHALL have no character-specific abilities, passives or powers. Players SHALL be able to move, aim and rotate the overhead view independently.

#### Scenario: Exchange operators

- **WHEN** two operators with different appearances or controllers perform identical actions from equivalent poses with the same gear
- **THEN** they have the same movement limits, hit geometry, weapon cadence, damage and recovery options
- **AND** changing view heading alone neither rotates another seat's camera nor grants an action

### Requirement: Lobby and matchmaking

Players SHALL choose Solo or Duos, enter Duos alone with No-Fill, or ready a two-person party. Online play SHALL expose party readiness, queue, cancellation, loading, failure and return to lobby. The queue SHALL respect mode, build, region, party membership and fill choice.

#### Scenario: Ready a party

- **WHEN** two players join one Duos party and only one readies
- **THEN** queue entry waits for both, No-Fill is unavailable and changing membership clears stale readiness
- **AND** once both ready and join, they receive places together in the same match

#### Scenario: Change or cancel a request

- **WHEN** a lone player switches from No-Fill Duos to Solo, queues, cancels before roster lock and then receives a late assignment
- **THEN** Solo has no fill toggle, the cancelled assignment cannot start play and the player can queue again without occupying two places

#### Scenario: Fail before play

- **WHEN** a room is unavailable, a required member loses readiness or the loaded build mismatches before start
- **THEN** affected players see the reason and can leave or retry, with neither a split party nor an involuntary switch to offline play

### Requirement: Full rosters and offline play

Each match SHALL start with 32 combatants and at least one human. Solo SHALL use independent entrants. Duos SHALL protect premade pairs, match willing singles together and fill open positions with bots. No-Fill SHALL reserve only one combatant and forbid any partner for that entrant.

#### Scenario: Launch without a connection

- **WHEN** the player selects local Solo with network access disabled
- **THEN** the match starts with 31 bots, supports pause, resume, results and rematch, and requires no session, socket or remote room
- **AND** local Duos pairs the player with a bot unless No-Fill is selected

#### Scenario: Fill an odd Duos roster

- **WHEN** one No-Fill entrant, one premade pair and one unmatched willing entrant start with 28 bots
- **THEN** the premade pair stays together, the willing entrant receives a bot, the No-Fill entrant stays alone and the other bots form 13 pairs and one singleton

#### Scenario: Freeze after waiting

- **WHEN** the visible 15-second queue countdown expires or an eligible full roster forms early
- **THEN** each vacancy is filled exactly once at roster lock, bots consume no peer connections and a late newcomer cannot displace a bot
- **AND** a queue with zero eligible players starts no match

### Requirement: Airborne deployment

Every match SHALL begin aboard a carrier on a deterministic high-altitude route across the valley. Players SHALL choose when to launch within the crossing. Duos SHALL support jumpmaster follow and individual break-off. Remaining occupants SHALL launch automatically at the last valid point. Bots SHALL plan reachable landing sites using the same flight limits.

#### Scenario: Deploy a full room

- **WHEN** local Solo, a 32-human room and mixed Duos play the same route seed at different render rates
- **THEN** the carrier and launch window follow the same seeded straight crossing visible in the sky and on the tactical map, Space launches at the chosen step, every occupant exits once and bots spread across reachable POIs according to squad goals
- **AND** different seeds can change entry, exit and heading
- **AND** Solo and No-Fill control their own launch and heading

#### Scenario: Break formation

- **WHEN** a pair follows its jumpmaster, one member detaches mid-glide and a reconnect occurs
- **THEN** both initially share launch timing and formation steering, the detached member can choose a different destination and recovery preserves the current independent trajectories

### Requirement: Thruster descent and touchdown

Pitch SHALL trade descent speed for horizontal range. Near the first reachable ground or roof, a downward clearance check SHALL trigger automatic upright thrust braking. Landing SHALL require physical support and transfer control continuously to ground travel. Flight SHALL use no parachute.

#### Scenario: Trade speed for distance

- **WHEN** two entrants launch together and one dives steeply before leveling while the other continues diving
- **THEN** the dive builds vertical and forward speed, leveling retains forward momentum while reducing descent, and the leveling entrant can land farther away

#### Scenario: Brake over a roof edge

- **WHEN** an operator crosses the 24 m clearance threshold over a roof, slips beyond its edge or lands on sloping snow
- **THEN** braking starts once against actual support height, remains active through changing clearance and produces one supported touchdown at a safe speed of at most 4 m/s
- **AND** held movement applies on the next eligible ground step, no action fires from the launch press, and restoring during the flare reproduces contact tick and pose

#### Scenario: Read the descent

- **WHEN** an observer sees multiple squads cross the valley and follows one operator to the ground
- **THEN** each flying operator has two squad-colored trails visible at map scale, pitch and bank distinguish dive and glide, and wind rush gives way to upright jet flare, ground dust, a landing cue and recovery motion
- **AND** fading trails stop tracking landed actors and a correction never repeats the landing burst

### Requirement: Full-valley visibility and rendering costs

The carrier overview SHALL show the entire valley, all POIs, terrain, building shells, cover clusters and active trails together. Each view SHALL select stable detail, visible interiors, atmospheric distance and shadow range independently of gameplay. Air and ground workloads SHALL meet their declared draw, triangle and frame budgets on each supported host.

#### Scenario: Observe all 32 descents at 180 metres or higher

- **WHEN** the overview shows ten POIs and 64 live ribbons, with furnished buildings below
- **THEN** every landmark and trail pair remains legible, interior furniture and loot submit zero draws, distant shadows fade out and horizon fog preserves navigation cues
- **AND** full-frame submissions stay within 110 draws and 180,000 triangles at 1280 × 720 on WebGL2 and medium mini-game profiles, or 72 draws and 95,000 triangles at 960 × 540 on low mini-game profiles

#### Scenario: Cross detail and interior boundaries

- **WHEN** a descent crosses chunk seams, moves past a window, lands and enters a building under fire with the storm visible
- **THEN** complete near models and visible room contents replace their proxies without holes, abrupt popping, opposing-view leaks or a change to collision or hit results
- **AND** ground combat stays within 90 draws and 140,000 triangles on the 720p profiles or 65 draws and 85,000 triangles on the 540p profiles including active shadows and HUD

### Requirement: Continuous play and rematch

Lobby, queue, fill, carrier, launch, glide, brake, landing, combat, knockdown, revive, spectator view, result and rematch SHALL use uninterrupted camera and UI transitions. Play Again and Return to Lobby SHALL each require one action. First use SHALL be free of blocking shader compilation, asset loading and audio decode.

#### Scenario: Exercise every transition

- **WHEN** a cold and a retained run cross each transition, including first landing, first shot, ADS, pickup, quick heal, first ring close, revive and teammate spectating
- **THEN** every transition and both air and ground intervals meet presented-frame p95/p99 of at most 16.67/20 ms on the 60 Hz profiles or 33.34/40 ms on the 30 Hz profiles
- **AND** no frame exceeds two target periods, no black or unintended blank frame appears, and pitch, lens and camera offset remain continuous through interruption

#### Scenario: Prepare, cancel and play again

- **WHEN** preparation is delayed, a request is cancelled and a completed match is then replayed with the same revision
- **THEN** the lobby stays responsive until required models, materials, effects and audio are ready, obsolete work cannot launch a match, and reusable resources survive the replay
- **AND** one action acknowledges the choice on the next presented frame and enters the new queue or local countdown within 250 ms without leaking old actors, voices or commands

### Requirement: Squad survival and settlement

An operator at zero health with a standing partner SHALL enter a timed downed state. A downed operator SHALL be able to crawl and raise a finite Lv1, Lv2 or Lv3 knockdown shield. Only a standing partner SHALL be able to revive them. Finishing damage, bleed-out or loss of the last standing partner SHALL resolve elimination once.

#### Scenario: Defend and revive

- **WHEN** a downed player raises each shield level against identical fire in separate runs
- **THEN** higher levels absorb strictly more damage, excess hits the downed player, and raising a shield leaves the bleed-out deadline running
- **AND** the player cannot shoot, loot, heal or self-revive while downed

#### Scenario: Interrupt a rescue

- **WHEN** a rescuer moves out of reach, loses sight, takes damage or releases the action before completion
- **THEN** the rescue stops without resetting bleed-out, and a subsequent uninterrupted rescue before expiry restores a standing partner with positive health and the same carried gear

#### Scenario: Wipe a squad

- **WHEN** a standing player falls with a downed partner or a lone entrant loses all health
- **THEN** every newly eliminated player leaves exactly one accessible death box with their full remaining inventory, loaded rounds, attachments and worn equipment
- **AND** a simultaneous bleed-out, disconnect or repeat of that step cannot duplicate a box, kill or result

#### Scenario: End by squad

- **WHEN** a player is eliminated while their partner survives and their squad later becomes the only one with a standing member
- **THEN** the player can follow their partner's permitted view, both receive the same winning placement, and an eliminated observer cannot issue combat commands
- **AND** simultaneous elimination of all remaining squads reports a draw

### Requirement: Recovery at a partner's death box

A surviving Duos partner SHALL be able to hold Interact at the eliminated member's current death box for a timed respawn. The channel SHALL show progress and emit distinct sound and visual effects. Success SHALL grant one new life with base recovery gear, independently of any items removed from the box.

#### Scenario: Recover from a looted box

- **WHEN** an enemy empties the box and the surviving partner completes a six-second uninterrupted hold beside it
- **THEN** the visible progress ring completes, the partner returns once at a clear nearby location with base health and protection, and the looter keeps the old gear
- **AND** the new life has fresh input and hit-history identity, with no duplicate weapon, Evo credit or restored ammunition

#### Scenario: Interrupt or revoke a recovery

- **WHEN** a rescuer releases, leaves reach, loses sight, takes damage, loses control or falls before completion
- **THEN** progress and channel cues stop, no life is granted and a valid later attempt starts from zero
- **AND** a stranger, spent box, earlier life, squad wipe, terminal match or departed owner cannot authorize a respawn even if completion is delivered late

### Requirement: Squadmate spectating and Death Recap

A recoverable player SHALL transition to live squadmate spectating and be able to toggle Death Recap. The recap SHALL distinguish incoming and outgoing combat before elimination by authorized opponent, weapon, head and body counts and actual damage. Observation SHALL follow the teammate's information limits.

#### Scenario: Inspect damage while spectating

- **WHEN** a player trades head, torso and limb hits with multiple opponents, dies and opens and closes the recap as their partner reloads
- **THEN** the panel shows each permitted attacker or target, weapon, head and non-head counts, damage taken and dealt, and separately attributed environmental damage
- **AND** the live view resumes with current partner HP, Evo level and charge, weapons, ammo, alive count and ring timer, without exposing hidden opponents or granting partner control

#### Scenario: Resume a waiting player

- **WHEN** an observer reconnects with the recap open or returns to play while viewing it
- **THEN** the authorized life log survives reconnect, the current role determines the next view and successful re-entry closes observation without replaying past damage

### Requirement: Squad results and next match

A wiped squad SHALL receive a Squad Eliminated summary with final placement and Death Recap. The last surviving squad SHALL receive a Champion banner and Match Summary. Both SHALL show individual kills, knocks, assists, damage dealt and survival time for each squad member and offer Play Again and Return to Lobby.

#### Scenario: Finish early or win

- **WHEN** a squad is wiped before the final ring or wins after a member returns from a death box
- **THEN** its members see the appropriate result, identical squad placement and their own and partner's cumulative statistics across lives, with no spectating time counted as survival
- **AND** remaining squads can continue after an early wipe, and reconnect or duplicate final delivery cannot award a second result

#### Scenario: Choose the next destination

- **WHEN** a player selects either end-screen action once
- **THEN** Play Again reuses the mode and starts the next ready or queue flow, Return to Lobby opens mode selection, and neither reloads the application or retains match-specific input

### Requirement: Authoritative online control

Online play SHALL run at 60 authoritative steps and target 30 snapshots per second. It SHALL predict only the local operator, interpolate eligible remote actors, acknowledge actions once and preserve authoritative ownership of combat, inventory, bots and results. An online menu SHALL suppress local actions while the room continues.

#### Scenario: Start and correct two players

- **WHEN** two independent local clients ready, load the same revision, receive their baselines and fire across cover while moving
- **THEN** each controls its own operator only after activation, sees its own shot on the first drawable frame after weapon readiness and reconciles without a second shot cue
- **AND** an accepted shot deals damage once, a rejected shot grants no hit or Evo credit, and the other client continues when one opens a menu

#### Scenario: Reclaim control

- **WHEN** an operator disconnects during a fight and reconnects within 30 seconds
- **THEN** the room advances under bot control, recovery restores the same actor, gear, squad, deadlines, projectiles and current life state, and old commands cannot execute
- **AND** at expiry the bot retains the surviving actor, while a completed match allows only authorized result retrieval

#### Scenario: Compare a recorded match

- **WHEN** committed commands, substitutions, control changes, seeds and historical decisions replay headlessly from a compatible checkpoint
- **THEN** every subsequent authoritative step hash, loot transfer, damage event and placement matches the uninterrupted run across render rates and sound settings

### Requirement: Tiered backpack grid

The grid SHALL provide 8, 10, 12, 14 and 16 stack slots with no backpack, White Lv1, Blue Lv2, Purple Lv3 and Gold Lv4 respectively. Each stack SHALL have one item kind and a visible quantity limit. Players SHALL be able to split, merge, drop and quick-swap stacks and inspect nearby loot alongside the grid.

#### Scenario: Fill the last slot

- **WHEN** a possible pickup exceeds space in a compatible stack and the grid is full
- **THEN** only the fitting units move, the source retains the remainder, and a wholly incompatible pickup requires an explicit exchange or free slot
- **AND** splitting and merging conserve quantities and never exceed the displayed limits

#### Scenario: Change packs and containers

- **WHEN** the player compares packs, tries a downgrade that cannot hold the contents, then exchanges a stack with a bin, death box or landed package
- **THEN** the downgrade preserves the old pack and items, a legal exchange updates both views together and leaving reach ends access
- **AND** a dropped stack is recoverable on the correct walkable floor

#### Scenario: Take the last item simultaneously

- **WHEN** two operators take one remaining item on the same step and one action is delivered twice
- **THEN** stable arbitration gives it to exactly one operator, the other sees the updated contents, and replay preserves the winner and total quantity

### Requirement: Two weapons and four ammunition families

Players SHALL carry at most two guns. Light and Heavy ammo SHALL each supply an SMG, assault rifle and marksman rifle. Shells SHALL supply a high-burst and a fast shotgun. Sniper ammo SHALL supply a bolt-action and a semi-automatic rifle. Reloads SHALL consume only compatible reserves.

#### Scenario: Exercise the arsenal

- **WHEN** each of the ten weapons fires until empty and reloads with a partial compatible stack alongside other ammunition
- **THEN** the loaded count increases only by the available compatible amount up to capacity, all unrelated stacks survive, and an empty gun without compatible rounds cannot shoot
- **AND** the high-burst shotgun and bolt-action rifle each hit harder and cycle more slowly than their faster counterpart

#### Scenario: Pick a third gun

- **WHEN** a player holding two guns picks up a third
- **THEN** the chosen slot is exchanged, the displaced gun and its remaining rounds stay available in the source, and holstering never creates an extra slot

### Requirement: Compatible weapon attachment upgrades

White Lv1, Blue Lv2 and Purple Lv3 attachments SHALL fit declared sockets only. Compatible upgrades SHALL auto-equip and transfer on weapon replacement. Attachments SHALL change measured weapon behavior, with capacity, handling, accuracy, sight and cadence reflected in the loadout.

#### Scenario: Fit and measure parts

- **WHEN** a player tests each compatible tier on an otherwise identical gun
- **THEN** Light, Heavy and Sniper extended magazines raise their matching capacities, stabilizers reduce recoil, lasers narrow hip spread, stocks shorten reload and aim transitions and improve aimed strafe speed, and bolts shorten shotgun shot intervals
- **AND** 1x, 2x, 3x and adjustable 4x–8x optics change zoom and sight distance within the gun's limits

#### Scenario: Swap a fitted weapon

- **WHEN** a replacement supports only some installed parts, already carries a better optic and the bag is full
- **THEN** each socket takes its best compatible candidate, the better optic stays, incompatible and displaced parts remain recoverable, and magazine changes conserve all rounds
- **AND** an exchange without room for every residual item fails atomically

### Requirement: Evo protection and recovery

Evo Shield SHALL progress through White, Blue, Purple and Red Lv1–4 from credited enemy damage. Helmets SHALL have three protective levels. Shield Cell, Shield Battery, Syringe, Medkit and Phoenix Kit SHALL be timed, interruptible uses that consume one unit only on successful completion.

#### Scenario: Earn a level

- **WHEN** a shot crosses an Evo threshold by damaging enemy shield and health
- **THEN** credited damage is capped at actual eligible loss, progress carries across the threshold and the new capacity and level cue appear once
- **AND** self damage, friendly fire, overkill, downed targets, storm damage and replayed feedback grant no progress

#### Scenario: Choose a recovery item

- **WHEN** an injured player uses each recovery item in a separate run
- **THEN** a Cell restores up to 25 shield, a Battery fills shield, a Syringe restores up to 25 health, a Medkit fills health and a Phoenix Kit fills both
- **AND** an unnecessary use, cancellation or knockdown before completion changes neither stock nor restored amounts

### Requirement: Distinct ordnance

Frag, Cryo-Arc and Thermite SHALL consume inventory on release, follow deterministic 3D throws and resolve at current simulation time. Their effects SHALL respect solid cover, floor separation, source identity and finite lifetimes.

#### Scenario: Throw across a doorway

- **WHEN** a Frag detonates, a Cryo-Arc sticks to a moving opponent and Thermite lands on a floor in separate trials
- **THEN** Frag deals radial damage, Cryo-Arc follows the struck surface until its timed blast and briefly slows affected opponents, and Thermite burns occupants of its patch only on scheduled pulses
- **AND** victims behind a sealed wall or on a separated floor take no effect

#### Scenario: Lose the thrower

- **WHEN** an operator cancels before release or is eliminated after release
- **THEN** cancellation preserves the item, while the released projectile spends one unit, retains attribution and follows its preview through a restore without another launch

### Requirement: Quick start and sprint-to-fire

Shift SHALL engage sprint with movement. Operators SHALL accelerate promptly from rest or crouch release, reaching slide speed sooner with a holstered weapon. Fire during an armed sprint SHALL immediately begin raising the weapon and defer the first shot for nine fixed steps. Equivalent touch and gamepad controls SHALL use the same rules.

#### Scenario: Start quickly from cover

- **WHEN** a standing or crouched player moves out from cover with Shift held on flat, clear ground at full input
- **THEN** movement starts on the first eligible step, and an armed player reaches 7.5 m/s within six steps while a holstered player reaches 9 m/s within four
- **AND** a well-timed crouch press can enter a slide after the short run-up, while repeated Shift presses cannot add momentum or reset the boost cooldown

#### Scenario: Fire while sprinting

- **WHEN** an armed operator taps primary at step T while sprinting with a ready gun
- **THEN** the raise is visible immediately, no round, recoil, gun report or hit occurs before T + 9, and exactly one shot fires at T + 9 if still eligible
- **AND** releasing Shift a step before firing cannot skip the residual delay, sustained automatic fire follows ordinary cadence and a ready operator moving normally incurs no sprint delay

#### Scenario: Interrupt a queued shot

- **WHEN** a pending sprint shot encounters a weapon change, UI capture, downing, controller loss or replay correction
- **THEN** invalid actions end without ammunition loss or a late shot, and a still-valid corrected action uses the actual firing step's sight and displayed time only once

### Requirement: Crouch, jump and momentum sliding

Operators SHALL be able to crouch, jump independently and vault low obstacles. C, Ctrl or the equivalent remappable touch or gamepad crouch action SHALL lower the capsule and trigger a momentum slide only from sufficient grounded speed. A slide SHALL gain a bounded burst, accelerate downhill and carry achieved speed through a jump.

#### Scenario: Run and crouch

- **WHEN** a player holds full movement with and without Shift, fires, reloads, then presses crouch below the slide threshold
- **THEN** Shift raises speed above the normal combat pace, shooting returns to combat pace, low-speed crouch adds no burst, and releasing below an obstruction retains the lower physical profile until clear
- **AND** ADS, healing, crouching and knockdown each reduce ordinary travel

#### Scenario: Duck behind a low wall

- **WHEN** an operator holds crouch behind 1.30 m cover, moves sideways, aims and then stands
- **THEN** the lowered capsule, head and muzzle stay behind the wall, horizontal fire above the crouched head misses, and standing exposes the head again where clearance permits
- **AND** crouch-walking and releasing crouch need no prior slide or jump

#### Scenario: Jump and vault low cover

- **WHEN** a runner presses Space on level ground or about 2.5 m before a 1.30 m high, 0.80 m thick barricade with clear approach and landing space at 7.5 m/s
- **THEN** a free jump follows an arc and the timed crossing clears the wall and lands on the far floor, with a tucked vault pose during the crossing
- **AND** a low ceiling, tall wall or blocked exit constrains travel physically, and a bot, predicted client and authority using the same commands agree on clearance and landing

#### Scenario: Compare surface and cadence

- **WHEN** identical slides start above 6.5 m/s on level snow and a downhill snow slope and the player repeatedly presses crouch
- **THEN** downhill travel sustains higher speed within the 16 m/s cap, boost applies at most once per 60 steps and standing still never grants speed
- **AND** the lowered silhouette and camera follow capsule state, snow trenches give way to dust and friction audio changes on hard ground

#### Scenario: Jump from a slide

- **WHEN** an armed runner at full sprint slides at step one, jumps at step seven and holds forward and jump for the remainder of 120 flat steps
- **THEN** the arc travels at least 10% farther than uninterrupted sprinting, and local prediction and authority agree on launch, stance, cooldown, landing and blocked recovery
- **AND** in separate trials a wall clips momentum, a ceiling stops ascent, a held press cannot relaunch, Space never fires a gun and secondary click never triggers a slide

### Requirement: Independent pointer and aim reticle

Pointer play SHALL display an immediate raw cursor and a subtler, faded marker projected from the true 3D weapon aim. The marker SHALL account for elevation, aim retention, current recoil, weapon range and intervening cover. Random shot spread SHALL be distinguishable from the central aim point.

#### Scenario: Aim over low cover

- **WHEN** a player's eye sees a target above a sill while the muzzle is blocked
- **THEN** the raw cursor follows the pointer over the target, the aim marker stops on the sill and a zero-spread shot strikes the sill
- **AND** camera rotation, zoom, display scaling and letterboxing preserve registration

#### Scenario: Suspend targeting

- **WHEN** the pointer leaves the play area, becomes captured by a panel or loses its valid view
- **THEN** the previous target is released and no stale shot or interaction fires when play resumes

### Requirement: Brief target-part retention

After direct contact with a visible enemy part, aim SHALL retain that part's relative contact point for a decaying 180–260 ms at most when slight target movement leaves terrain behind the cursor. Retention SHALL require continuing visibility, range and target identity. It SHALL never pull the raw cursor.

#### Scenario: Track a head or torso

- **WHEN** a direct head or off-centre torso contact slips onto distant snow as the enemy sidesteps slightly under a stationary pointer
- **THEN** the marker initially follows the same relative part, blends back to the unassisted aim and has zero assistance after 13 steps at 60 Hz
- **AND** tracking alone cannot refresh the deadline or promote a torso contact to a head contact

#### Scenario: Break contact deliberately

- **WHEN** the player moves decisively away, directly aims at another part, loses sight or range, or the target is eliminated, replaced or changes posture discontinuously
- **THEN** the old part immediately loses influence over firing and the marker follows the new valid solution without revealing a hidden target

### Requirement: Precision aim down sights

Players SHALL be able to hold or toggle the right mouse button to aim down sights (ADS), with equivalent touch and gamepad actions. ADS SHALL slow movement, narrow the visible field and viewing cone, reduce recoil and spread, and account for equipped optics, stock and barrel.

#### Scenario: Change magnification while aiming

- **WHEN** a player aims with iron sights, then a variable optic at both endpoints, and strafes with and without a stock
- **THEN** the measured field narrows and sight reach increases with magnification, cover still blocks vision, and a stock improves transition and strafe while aimed movement stays below ordinary speed

#### Scenario: End aiming

- **WHEN** the player releases hold, toggles off, sprints, slides, holsters, loses focus, opens an overlay or is downed
- **THEN** ADS exits, normal view returns and re-entry requires a fresh eligible action

### Requirement: Body-part adjudication

Gunfire SHALL resolve the nearest eligible head, torso or limb on the 3D muzzle ray before solid cover. Torso damage SHALL be 1.0×, limbs 0.8× and unprotected head damage 2.0×. Helmets Lv1–3 SHALL progressively reduce only the head bonus. Feedback SHALL respect recipient visibility.

#### Scenario: Compare hits

- **WHEN** a 20-damage shot hits torso, limb or head with no helmet and then hits a head protected by each successive helmet tier
- **THEN** damage is 20, 16, 40, 36, 32 and 28 respectively
- **AND** a confirmed visible headshot gives the shooter a crisp ding, gold hit marker and gold damage readout once, including across correction

#### Scenario: Rewind the target only

- **WHEN** a shot is processed after its target has moved and the displayed sample is older than twelve steps
- **THEN** the authority uses its bounded decision within 200 ms, the current legal shooter muzzle and the nearest eligible historical part, with cover winning ties
- **AND** pellets share one time, cannot damage an eliminated life twice and cannot reveal an unseen actor's identity or precise position

### Requirement: Traversable snow valley

The playable valley SHALL span 480–560 m per side with at least eight distinct named points of interest (POIs), elevation changes, roads, outposts, cover clusters and enterable multi-room buildings. Human and bot traversal, fire, sight, sound obstruction and loot access SHALL respect the same physical floors and openings.

#### Scenario: Cross the valley

- **WHEN** a player and a bot travel between peripheral POIs and a central outpost
- **THEN** both can follow connected paths over real height changes and through cover, and the tactical map and minimap place their observed positions and named landmarks consistently

#### Scenario: Enter and climb

- **WHEN** an operator walks through a doorway, crosses lit rooms with interior cover and loot, aims through a window, climbs upstairs and exits
- **THEN** the focused view cuts obstructing roof and upper-floor surfaces, restores them on exit and preserves the other observer's view
- **AND** closed walls and floors still block shots, sight and remote looting, and visible openings align with physical clearances

### Requirement: Seeded loot and care packages

Standard, Mid, High and Hot Zone POIs SHALL use progressively richer weighted loot. A match seed SHALL reproducibly select the Hot Zone, interior floor items, supply-bin contents and announced care-package locations and contents. Death boxes SHALL contain the actual transferred loadout.

#### Scenario: Replay a search

- **WHEN** players open the same bins in opposite orders on the same map revision and seed while unrelated bots fire different bursts
- **THEN** each source starts with identical contents, opening again preserves depletion and restoring the same recorded actions reproduces the same item ownership
- **AND** another seed can change both the Hot Zone and items while retaining reachable placements and compatible ammo

#### Scenario: Contest a drop

- **WHEN** a care package is announced and two players reach its landing point
- **THEN** the maps identify its site, access starts only after landing and each item can transfer once under the same rules as a supply bin

### Requirement: Six-round storm

The storm SHALL run six ordered countdown and closing phases with nested safe zones, escalating shield-bypassing damage and a lethal end state. Both maps SHALL preview the next zone. A visible 3D storm wall, audible countdown, HUD warnings and remaining time SHALL follow the same fixed-step schedule.

#### Scenario: Follow the boundary

- **WHEN** a player crosses the current edge during each wait and closure
- **THEN** the HUD, wall and maps agree on the current boundary, the preview becomes the next settled circle, and only exposed players take the scheduled damage
- **AND** from round four a continuously exposed full-health operator loses all 100 health within five seconds regardless of armor

#### Scenario: Close the last zone

- **WHEN** the sixth closure completes with several squads alive
- **THEN** every location becomes exposed including the final centre, damage continues through resolution, and the terminal result and alerts occur once across replay or recovery

### Requirement: Voxel and audio delivery

All operators, weapons, mounted and loose attachments, buildings, supply bins, death boxes, care packages, armor, items and props SHALL have editable voxel models. Players SHALL hear distinct weapon reports and reloads, headshots, shield breaks, Evo upgrades, storm hum and surface-sensitive footsteps with audible indoor reflections.

#### Scenario: Inspect equipped and loose gear

- **WHEN** each item moves between world, container, loadout and equipped views where applicable
- **THEN** its shape and tier markings agree, mounts stay aligned through movement and reload, and no weapon, room or prop falls back to placeholder geometry

#### Scenario: Listen during live play

- **WHEN** a listener compares weapons, crosses from snow into a room, breaks a shield, earns an upgrade and approaches the storm during sustained fire
- **THEN** the weapon and reload signatures, surface change, indoor tail, feedback cues and spatial storm remain distinguishable without duplicate voices after correction or resume

### Requirement: Target and regional qualification

The game SHALL support local and online play on Web, WeChat and Douyin. The initial hosted profile SHALL serve the cn region through one bundled owner, separate static and room origins, authenticated admission, bounded recovery and durable player results.

#### Scenario: Qualify a regional match

- **WHEN** two independent clients on different domestic networks enter through the deployed routes, change network during a match and complete it during maintenance
- **THEN** authorized recovery returns to the same owner, new matches stop before drain, and both players can retrieve their own result once the room closes

#### Scenario: Saturate a room

- **WHEN** 32 independent network clients play from readiness through settlement, including simultaneous shots and loot operations
- **THEN** the host advances at 60 Hz within the declared service budgets, bounds traffic, reports failures explicitly and releases room resources after settlement
- **AND** bot-filled runs are reported separately from network-client capacity
