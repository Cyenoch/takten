# Proposal

## Why

Frostline currently pits one player with three permanent guns against 31 bots on a flat snowfield. A squad should be able to fight through a building, trade equipment under pressure, rescue a partner and escape the storm using the same rules online and offline.

## What Changes

- Make Frostline a fast, overhead 3D voxel battle royale for 32 combatants. Offer Solo, Duos and a lone player's No-Fill entry into Duos. All operators share the same movement and equipment rules. Character and hero abilities are out of scope.
- Add party readiness, a timed queue, authoritative bot fill, local play and reconnect. Rescue a downed partner before bleed-out or channel at their death box to return them to play after elimination. Keep the original inventory in the lootable box.
- Blend into live squadmate spectating with a toggleable Death Recap. Show placement and member statistics on Squad Eliminated or Champion, with one-click Play Again and Return to Lobby.
- **BREAKING** Replace the six fixed loadout choices with two gun slots, four ammunition families, ten weapons, socketed attachments, a tiered backpack grid, evolving shields, helmets, healing and three kinds of ordnance.
- **BREAKING** Bind secondary click to precision aim. Separate the pointer from the actual aim point, retain a moving body part briefly, and resolve head, torso and limb contacts along three-dimensional muzzle rays.
- **BREAKING** Hold Shift for a fast sprint start. Holstering shortens the run-up to a slide. Shooting out of sprint requires a brief weapon raise. C or Ctrl crouches or initiates a momentum slide at speed. Duck behind low cover, jump or vault over low walls with Space, and carry downhill speed into a slide-jump with matching posture, tracks and friction sounds.
- Show a seeded straight carrier route in the sky and on the map. Choose a launch time, dive or glide independently, follow a Duos jumpmaster and break away, then brake automatically above terrain or a rooftop with thrusters. Give each squad readable twin trails, flight poses, wind and jet cues. Parachutes are excluded.
- Rebuild the valley at 512 m with ten named districts, real relief, traversable buildings, seeded loot, supply bins, care packages and six forecast storm closures. Deliver editable voxel models and distinct, listening-tested combat and environmental sounds.
- Carry a continuous view from the lobby through flight, combat, recovery, results and one-click rematch. Prewarm first-use resources and qualify full-map and ground rendering separately on WebGL2 and both mini-game hosts. The design names the separate general rendering prerequisites.
- Integrate the planned 60 Hz room, client prediction and spatial presentation paths. Qualify a single-region China pilot through Coolify and EdgeOne. Keep local bot matches available from launch.
- **BREAKING** Revise the scene, action recording, simulation and network layouts together. Rebuild affected assets, recordings, clients and server from one revision.

## Capabilities

### New Capabilities

- `example-frostline` covers the playable match from lobby to results, including squad survival, loadouts, combat, terrain, storm, presentation and online qualification.

### Modified Capabilities

- `module-server-rpc-storage` adds atomic reservation of an authorized group in one compatible room, bounded sampling of several identified shapes per actor and controlled reactivation after a period of observation.
- `system-physics3d` adds reproducible jump decisions, support normals, clearance-checked capsule height and collision-constrained spatial velocity to checkpointed static character prediction.
- `system-navigation-ai-procgen` adds bounded continuation of a proven spatial route across multiple steering windows.

## Impact

The example owns its client, shared rules, server policies, data, scenes, media, tests, deployment settings and play instructions. The three engine deltas extend the existing room manager, network history, motor and navigation contracts. Their inputs are identities, geometry, motion and capacity. Game-specific state and assets stay in `examples/frostline`.

The 25 spatial and multiplayer proposals listed in the design are dependencies with separate delivery gates. This proposal adds no third-party dependency. Implementation affects Web, WeChat and Douyin clients, deterministic headless play, paired local development and a bundled room server. Qualification includes the real control, build, network and media paths on each supported target.
