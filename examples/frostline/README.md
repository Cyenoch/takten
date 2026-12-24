# Frostline

Survive a shrinking snowfield against 31 bots. Fresh tracks fade over 12 seconds. Watch the edges of your field of view, listen for gunfire and use the map to plan the next crossing.

The startup package `valley` includes the offline HUD alongside its artwork. The `models` package includes the effect assets. Both are loaded before the relay scene opens.

## Play from the repository root

- **Local** — Run `bun packages/tools/cli/src/main.ts dev examples/frostline --no-server`. Open the printed URL and choose Deploy for Solo. Append `?duos` for a bot partner or `?duos&no-fill` to enter Duos alone. Local play opens no room socket.
- **Online** — Run `bun packages/tools/cli/src/main.ts dev examples/frostline` and append `?online` to the printed Web URL. Each tab receives its own guest identity. Choose Solo or Duos. In Duos, select No-Fill to play alone or enter the other player's displayed ID and select Invite. The recipient accepts with Join. Both players select Ready, then the leader selects Queue. Cancel releases the whole party before launch.
- **Paired development** — Run `bun packages/tools/cli/src/main.ts dev examples/frostline --room-peers 2`. Open the complete printed link once. A and B automatically queue as independent guests. Both must finish loading. Switch focus to move each operator, then use Reconnect B to exercise recovery. Restart the launcher and open its new link to discard an interrupted run.

Web play uses a centered 16:9 frame in landscape.

| Action                                   | Keyboard and mouse                  |
| ---------------------------------------- | ----------------------------------- |
| Move and aim independently               | WASD and mouse                      |
| Shoot, dash, reload                      | Left click, right click or Shift, R |
| Rotate camera                            | Q / E                               |
| Select weapons, grenade, medkit or armor | 1–6 or hold V for the wheel         |
| Open equipment or map                    | Tab / M                             |
| Take or drop                             | F / X                               |
| Pause                                    | Escape or P                         |

The operator uses one full-body rig. The stride machine blends locomotion while the equipment layer controls the chest, arms and tool sockets. Recoil plays as a one-shot. The Warden skin uses the Ranger motion library with its own geometry and loadout. A second layer adds touchdown compression and recovery for 12 steps. Each of the 32 operators reserves three machine slots and two extra layer slots in the presentation World.

The terrain bake uses [USGS 3DEP elevation](https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer) near 39.484° N, 106.175° W in Colorado. The snow surface, contour lines and placement of outer vegetation use the sampled relief. Roads, cover and compounds are authored for a 320 m arena. Movement and collision use a level playing surface.

Run `bun test examples/frostline/src` for gameplay checks. [The effects scenario](scripts/vfx.ts) uses seed 42 for repeatable combat and pickups.

## Royale content contract

The [shared layout](src/royale/layout.ts) registers a separate match entity, roster, actor and item data for the match. Relay already reads the [districts](tables/sites.csv) through `app.get(Tables)` and `@project/tables`. Relay uses the original `x` and `z` columns. The [512 m valley](scenes/valley.scene) uses `valleyX` and `valleyZ`. Its 0–20 m terraces, roads, approaches and chart contours share the [valley profile](src/royale/valley.ts). Each district expands the station footprint by 2.5 on XZ while preserving the 3.2 m storeys. The named ground-floor, upper-floor and roof branches group the physical parts and their visuals.

Run `bun examples/frostline/scripts/valley.ts` from the repository root after editing the station, profile, routes or site coordinates. This compiles the scene and its Navigation3D surface into the valley subpackage. The [field plugin](src/royale/field.ts) stocks the anchors at scene entry, reads bot ownership from the roster and responds to the active ring's waiting phases. The [valley tests](src/royale/valley.test.ts) launch this layout directly and compare its shipped navigation digest with a new bake.

Use the [CSV primary keys](tables/) as stable source IDs. The [schema](src/tables.ts) checks model paths relative to `assets/`.

| Source                                                                                        | Path                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Weapons, attachments, backpacks, Evo, helmets, knockdown shields, healing, ordnance and props | `<id>.voxel` for each row except the empty backpack `none`                                                                               |
| Ammunition                                                                                    | `ammo-<id>.voxel`                                                                                                                        |
| [Audio](tables/audio.csv)                                                                     | `<id>.wav` for one take, `<id>-a.wav` through the requested take count for variants                                                      |
| [Effects](tables/effects.csv)                                                                 | Combat and rescue bursts use `<id>.vfx.json`. The [movement batches](src/royale/trails.ts) use each cue ID as the renderer emitter name. |

Each gun faces −Z with its origin at the operator's grip. Its `cycle` clip links the [motion rig](motions/) to the editable model. Fit an attachment at the socket named by its table row, with no extra rotation or translation. Optics share the same rail. The [supply bin](assets/supply-bin.voxel) uses the `open` clip. The [death box prefab](prefabs/death-box.prefab) gives its tier trim a separate emissive surface.

The [station prefab](prefabs/station.prefab) uses 4.8 m floor tiles, 3.2 m storeys and two flights to the roof. Place its origin on the ground floor. The carrier, station and spruce have corresponding `-far.voxel` models for distant views. The `models` startup package also supplies [stage](src/stage.ts) and its HUD before scene entry.

Weapon intervals, reloads, recovery and transitions use 60 Hz steps. RPM equals `3600 / interval`. Spread and kick use degrees and start with provisional tuning. Attachment multipliers use integer percentages. Apply each once to the base value before rounding. Motion uses metres, seconds, degrees and fixed steps. The physics checkpoint owns achieved velocity, support, posture height and jump windows.

## Relay server

Build from the repository root with `bun run takten build examples/frostline --target server`. Run `bun examples/frostline/dist/server/server.js --verify` to enter the relay layout with seed 42, start through the room manager and print the third step's navigation, collision and gameplay projection. For a standalone executable, add `--aot` to the build and run the script named by `server.json` with `--verify`.

For local play, `takten dev` supplies a loopback proxy, ephemeral credentials and guest access. The [multiplayer module](src/multiplayer.ts) is available through `multiplayer()` from the game entry. In a player Scope, yield `login({ provider: "guest" })` and `join(directory, requestId)`. A join completes after the client installs the complete view and receives its control start. An eliminated player receives a result-only view. Use `view.firstTick` to gate input and `view.stats().blocked` for delayed state. The scoped worker obtains fresh tickets on connection loss, network changes and foreground resume. Release held actions before playing again. Yield `result()` after closure and close the Scope on leave.

For paired development (`--room-peers 2`), the development host supplies `TICKET_SECRET` and receives the loopback URL over IPC. The server prepares one waiting room with 32 authored slots; the first compatible party opens a 15-second window and starts early at 32 ready players. At the deadline the manager freezes complete ready parties and assigns each vacancy to a bot.

For standalone hosting, replace the sample HTTPS and WSS domains in [takten.json](takten.json) and rebuild. Set `REGION=cn`, `API_ORIGIN` and `ROOM_ORIGIN` to match the build. Supply the allowed HTTPS `CLIENT_ORIGIN`, listener `HOST` and `PORT`, a writable `DATABASE_URL`, an `ACCESS_KEY_ID` and two distinct high-entropy keys of at least 32 bytes in `TICKET_SECRET` and `ACCESS_TOKEN_SECRET`. Enable guests explicitly with `ALLOW_GUEST=true` or configure a provider with both `WECHAT_APP_ID` and `WECHAT_APP_SECRET` or both `DOUYIN_APP_ID` and `DOUYIN_APP_SECRET`. HTTPS and WSS registration, host Origin behavior and binary negotiation of `takten.v1` still need verification on each mini-game host.

The server prepares one room with 32 authored slots. Two authenticated, ready players start the simulation. Seat grace lasts 30 seconds and the idle limit is 60 seconds. Allow 240 seconds for shutdown, including up to 210 seconds of play and 5 seconds of settlement. The server records each player's survival status at the committed terminal step, or an interrupted outcome on early shutdown. Restart with the same database and signing configuration to read committed results.

## Predicted spatial profile

[The shared declaration](src/online.ts) runs 60 simulation steps and 30 snapshots per second. The dedicated host occupies seat zero. Player seats 1–32 map to slots 0–31. [The scene entry](src/royale/composition.ts) gives the match its own entity. [The prepared host](src/server/rooms.ts) and `configureOffline(mode)` use that layout. `configureRoom(options)` accepts an already authenticated transport for an embedded predicted client.

The host publishes the round and visible poses. The private checkpoint carries the local slot, motor, life, squad, kit and action state. On disconnect a bot takes over at the next committed step. Return before 30 seconds to reclaim the same actor after a new baseline and control generation. At expiry the bot keeps control.

[Packet fixtures](src/prediction.test.ts) measure the `royale-3` profile. One command costs 12 bytes and a six-command batch costs 140 bytes. A 172-byte checkpoint brings the snapshot header and private state to 223 bytes. With all 31 other actors visible and a round record, the full baseline occupies one 1,470-byte part. A 1,197-byte ordinary packet carries the round and 24 newly visible actors. The delivery scheduler defers the remaining seven.
