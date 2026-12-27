# Suncrest · Hydro Basin Royale

Deploy from a dropship into a 512 × 512 m sunlit temperate highlands valley anchored by the Hydro Basin reservoir. Thirty-two operators compete in Solo or Duos. The six-round Apex Ring closes around the survivors. The 3D hexagonal plasma storm wall, warning countdown, tactical map and spatial hum follow the same ring state.

## Play from the repository root

Run `bun packages/tools/cli/src/main.ts dev examples/suncrest` and open the printed URL. Choose **Solo**, **Duos** or **No-Fill**. Enter starts Solo. Local games fill vacant slots with bots. The URL shortcuts are `?duos` and `?duos&no-fill`. Pass `--no-server` for offline development.

- **Online development** — Choose **ONLINE** or append `?online`. Choose the mode, then Ready and Queue. To form a duo, invite the partner by their displayed ID. The partner chooses Join, both choose Ready and the leader queues. Cancel releases the party. Use separate `?online&peer=A` and `?online&peer=B` URLs to keep each tab’s reconnect session distinct.
- **Paired development** — Run `bun packages/tools/cli/src/main.ts dev examples/suncrest --room-peers 2`. Open the complete printed link once. A and B queue automatically. Focus a peer to control it and use Reconnect B to exercise recovery. The server holds a disconnected seat for 30 seconds. Reconnect installs a fresh checkpoint before restoring control.

| Action                                                     | Keyboard and mouse                                                               |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Look and aim (Pointer Lock)                                | Mouse move (or arrow keys)                                                       |
| Fire, aim down sights, toggle ADS hold/tap                 | Left mouse button, Right mouse button, T                                         |
| Swap OTS shoulder (left / right)                           | Q                                                                                |
| Launch after countdown, jump, climb & mantle               | Space                                                                            |
| Steer or move, skydive boost, break away from jumpmaster   | WASD, X, Z                                                                       |
| Sprint, crouch or slide-jump at speed                      | Shift, C (also Ctrl)                                                             |
| Tap-Strafe (air lurch)                                     | Mouse WheelUp / rapid W                                                          |
| Draw first or second weapon, holster, reload, fire mode    | 1 / 2 / 3, R, B                                                                  |
| Throw ordnance (frag, cryo-arc, thermite)                  | G                                                                                |
| Quick heal or open the healing wheel                       | 4 (also H) / V                                                                   |
| Pick up, open a supply bin or inspect a death box          | E                                                                                |
| Revive a downed partner or recover them at their death box | Hold E for 300 or 360 uninterrupted steps respectively (5 or 6 seconds at 60 Hz) |
| Tactical ping / cancel ping                                | F / Middle mouse button                                                          |
| Open inventory or full tactical map while moving           | Tab / M                                                                          |
| Open or close the pause menu                               | Escape or P                                                                      |

During a rescue, stay on the same floor within 2 m and keep a clear line of sight. Taking damage interrupts the hold. Release E to inspect a nearby box in local play. Online inventory transfers are unavailable. The map and inventory preserve movement while blocking fire and ADS until release.

Run `bun test examples/suncrest/src` for gameplay checks. Capture the full 11-screen seed 42 showcase set (lobby tabs, champion intro, carrier flight, skydive, ground OTS, indoor station, inventory, tactical map and heal wheel) with the following command.

```sh
bun packages/tools/cli/src/main.ts screenshot examples/suncrest/scripts/vfx.ts examples/suncrest --seed 42 --size 1280x720 --out-dir /tmp/suncrest-42
```

## Royale content contract

[Valley](scenes/valley.scene) uses the [districts](tables/sites.csv) at `valleyX` and `valleyZ`. Game code reads generated references from `@project/tables` through `app.get(Tables)`. The [shared profile](src/royale/valley.ts) defines 0–20 m terraces, the carved Hydro Basin, roads, approaches and highland contours. Each district expands the station footprint by `1.375` on XZ while preserving the 3.2 m storeys. The ground floor, upper floor and roof group the physical parts and visuals. Each of the ten buildings has a spatial audio zone. Tagged floors and stairs select wood or metal footsteps, while outdoor terrain selects `earth`, `water` or `hard` surface acoustics, impact bursts and slide trails (`earth-trenches`, `water-splashes`, `slide-dust`).

| Surface Key | Environment               | Impact / Trail Cues                          |
| ----------- | ------------------------- | -------------------------------------------- |
| `earth`     | Sunlit highland turf/soil | `earth-impact` dust burst & `earth-trenches` |
| `water`     | Hydro Basin shallow water | `water-splash` droplets & `water-splashes`   |
| `hard`      | Concrete, rock, interior  | `metal-spark` sparks & `slide-dust`          |

Run `bun examples/suncrest/scripts/valley.ts` after editing station geometry, relief, routes or site coordinates. The script regenerates the scene and prints the navigation digest. The build compiles navigation from the [authoring recipe](src/authoring.ts). The [valley tests](src/royale/valley.test.ts) compare the shipped digest with a new bake. Run `bun packages/tools/cli/src/main.ts types examples/suncrest` to regenerate bindings.

Use the [CSV primary keys](tables/) as stable source IDs. The [schema](src/tables.ts) checks model paths relative to `assets/`.

| Source                                                                                        | Path                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Weapons, attachments, backpacks, Evo, helmets, knockdown shields, healing, ordnance and props | `<id>.voxel` for each row except the empty backpack `none`                                                                               |
| Ammunition                                                                                    | `ammo-<id>.voxel`                                                                                                                        |
| [Audio](tables/audio.csv)                                                                     | `<id>.wav` for one take, `<id>-a.wav` through the requested take count for variants                                                      |
| [Effects](tables/effects.csv)                                                                 | Combat and rescue bursts use `<id>.vfx.json`. The [movement batches](src/royale/trails.ts) use each cue ID as the renderer emitter name. |

Each gun faces −Z with its origin at the operator's grip. Its `cycle` clip links the [motion rig](motions/) to the editable model. Fit an attachment at the socket named by its table row, with no extra rotation or translation. Optics share the same rail. The [supply bin](assets/supply-bin.voxel) uses the `open` clip. The [death box prefab](prefabs/death-box.prefab) gives its tier trim a separate emissive surface.

The [station prefab](prefabs/station.prefab) uses 4.8 m floor tiles, 3.2 m storeys and two flights to the roof. Place its origin on the ground floor. The carrier, station and pine trees have corresponding `-far.voxel` models for distant views. The `models` package contains voxel models, clips, animation machines and spatial effects. The `valley` package supplies shared textures (`sky-highlands.png`, `smoke.png`, `spark.png`, UI artwork) and `audio` supplies the sound bank. The [operator rigs](src/operators.ts) share the Ranger motion library, with separate equipment and landing layers. The [OTS perspective camera](src/royale/cameraBlends.ts) tracks lobby staging, carrier flight, close-chase skydive, OTS shoulder-swapped combat, ADS zoom, rescue, observation and rematches, paired with the [highlands atmosphere & AgX post-FX rig](src/royale/atmosphere.ts).

Weapon intervals, reloads, recovery and transitions use 60 Hz steps. RPM equals `3600 / interval`. Spread and kick use degrees and start with provisional tuning. Attachment multipliers use integer percentages. Apply each once to the base value before rounding. Motion uses metres, seconds, degrees and fixed steps. The physics checkpoint owns achieved velocity, support, posture height and jump windows.

## Valley server

Build with `bun run takten build examples/suncrest --target server`. The [server integration test](src/server/duel.test.ts) starts the built entry, exercises reconnection and checks persisted outcomes.

For local play, `takten dev` supplies a loopback proxy, ephemeral credentials and guest access. The [multiplayer module](src/multiplayer.ts) is available through `multiplayer()` from the game entry. In a player Scope, yield `login({ provider: "guest" })` and `join(directory, requestId)`. A join completes after the client installs the complete view and receives its control start. An eliminated player receives a result-only view. Use `view.firstTick` to gate input and `view.stats().blocked` for delayed state. The scoped worker obtains fresh tickets on connection loss, network changes and foreground resume. Release held actions before playing again. Yield `result()` after closure and close the Scope on leave.

For paired development (`--room-peers 2`), the development host supplies `TICKET_SECRET` and receives the loopback URL over IPC. The match starts when both peers are ready. In ordinary development the first compatible party opens a 15-second collection window that closes early at 32 ready players. The manager freezes complete ready parties and assigns each vacancy to a bot.

For standalone hosting, replace the sample HTTPS and WSS domains in [takten.json](takten.json) and rebuild. Set `REGION=cn`, `API_ORIGIN` and `ROOM_ORIGIN` to match the build. Supply the allowed HTTPS `CLIENT_ORIGIN`, listener `HOST` and `PORT`, a writable `DATABASE_URL`, an `ACCESS_KEY_ID` and two distinct high-entropy keys of at least 32 bytes in `TICKET_SECRET` and `ACCESS_TOKEN_SECRET`. Enable guests explicitly with `ALLOW_GUEST=true` or configure a provider with both `WECHAT_APP_ID` and `WECHAT_APP_SECRET` or both `DOUYIN_APP_ID` and `DOUYIN_APP_SECRET`. HTTPS and WSS registration, host Origin behavior and binary negotiation of `takten.v1` still need verification on each mini-game host.

The server prepares one room with 32 operator slots. Two authenticated, ready players start the simulation. Seat grace lasts 30 seconds and the idle limit is 60 seconds. Allow 240 seconds for shutdown, including up to 210 seconds of play and 5 seconds of settlement. The server records each player's survival status at the committed terminal step, or an interrupted outcome on early shutdown. Restart with the same database and signing configuration to read committed results.

## Predicted spatial profile

The [network declaration](src/royale/network.ts) uses 60 steps and 30 snapshots per second. Player seats 1–32 map to slots 0–31. The [prepared host](src/server/valley.ts) and local [playable entry](src/royale/play.ts) share the simulation. The private checkpoint carries the current operator’s motion, equipment, action, life and ring state. Reliable events carry weapon, movement, ordnance and confirmed hit cues. The [replay test](src/server/valley.test.ts) verifies the recorded decisions and final state hash and rejects a mismatched component layout before playback.
