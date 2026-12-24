# Frostline · Valley Royale

Deploy from a carrier into a 512 × 512 m snow valley. Thirty-two operators compete in Solo or Duos. The six-round Apex Ring closes around the survivors. The 3D storm wall, warning countdown, tactical map and spatial hum follow the same ring state.

## Play from the repository root

Run `bun packages/tools/cli/src/main.ts dev examples/frostline` and open the printed URL. Choose **Solo**, **Duos** or **No-Fill**. Enter starts Solo. Local games fill vacant slots with bots. The URL shortcuts are `?duos` and `?duos&no-fill`. Pass `--no-server` for offline development.

- **Online development** — Choose Online or append `?online`. Choose the mode, then Ready and Queue. To form a duo, invite the partner by their displayed ID. The partner chooses Join, both choose Ready and the leader queues. Cancel releases the party. Use separate `?online&peer=A` and `?online&peer=B` URLs to keep each tab’s reconnect session distinct.
- **Paired development** — Run `bun packages/tools/cli/src/main.ts dev examples/frostline --room-peers 2`. Open the complete printed link once. A and B queue automatically. Focus a peer to control it and use Reconnect B to exercise recovery. The server holds a disconnected seat for 30 seconds. Reconnect installs a fresh checkpoint before restoring control.

| Action                                                     | Keyboard and mouse                                                               |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Launch after the countdown, jump on foot                   | Space                                                                            |
| Steer or move, dive faster, detach from jumpmaster         | WASD, X, G                                                                       |
| Sprint, crouch or slide at speed                           | Shift, C (also Ctrl)                                                             |
| Rotate the camera                                          | Q / E                                                                            |
| Aim and fire                                               | Mouse or arrow keys, left mouse button                                           |
| Aim down sights, switch hold/toggle                        | Right mouse button, T                                                            |
| Draw first or second weapon, holster, reload               | 1 / 2, 3, R                                                                      |
| Prime and release ordnance                                 | Hold and release 4                                                               |
| Quick heal or open the healing wheel                       | H / V                                                                            |
| Pick up, open a bin or interact with a death box           | F                                                                                |
| Revive a downed partner or recover them at their death box | Hold F for 300 or 360 uninterrupted steps respectively (5 or 6 seconds at 60 Hz) |
| Open inventory or tactical map while moving                | Tab (also B) / M                                                                 |
| Open or close the pause menu                               | Escape or P                                                                      |

During a rescue, stay on the same floor within 2 m and keep a clear line of sight. Taking damage interrupts the hold. Release F to inspect a nearby box in local play. Online inventory transfers are unavailable. The map and inventory preserve movement while blocking fire and ADS until release.

Run `bun test examples/frostline/src` for gameplay checks. Capture the [seed 42 deployment](scripts/vfx.ts) at steps 202, 262 and 802 with the following command.

```sh
bun packages/tools/cli/src/main.ts screenshot examples/frostline/scripts/vfx.ts examples/frostline --seed 42 --size 1280x720 --out-dir /tmp/frostline-42
```

## Royale content contract

[Valley](scenes/valley.scene) uses the [districts](tables/sites.csv) at `valleyX` and `valleyZ`. Game code reads generated references from `@project/tables` through `app.get(Tables)`. The [shared profile](src/royale/valley.ts) defines 0–20 m terraces, roads, approaches and contours. Each district expands the station footprint by 2.5 on XZ while preserving the 3.2 m storeys. The ground floor, upper floor and roof group the physical parts and visuals. Each of the ten buildings has a spatial audio zone. Tagged floors and stairs select wood or metal footsteps. Snow and ice use different pitch and slide loops.

Run `bun examples/frostline/scripts/valley.ts` after editing station geometry, relief, routes or site coordinates. The script regenerates the scene and prints the navigation digest. The build compiles navigation from the [authoring recipe](src/authoring.ts). The [valley tests](src/royale/valley.test.ts) compare the shipped digest with a new bake. Run `bun packages/tools/cli/src/main.ts types examples/frostline` to regenerate bindings.

Use the [CSV primary keys](tables/) as stable source IDs. The [schema](src/tables.ts) checks model paths relative to `assets/`.

| Source                                                                                        | Path                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Weapons, attachments, backpacks, Evo, helmets, knockdown shields, healing, ordnance and props | `<id>.voxel` for each row except the empty backpack `none`                                                                               |
| Ammunition                                                                                    | `ammo-<id>.voxel`                                                                                                                        |
| [Audio](tables/audio.csv)                                                                     | `<id>.wav` for one take, `<id>-a.wav` through the requested take count for variants                                                      |
| [Effects](tables/effects.csv)                                                                 | Combat and rescue bursts use `<id>.vfx.json`. The [movement batches](src/royale/trails.ts) use each cue ID as the renderer emitter name. |

Each gun faces −Z with its origin at the operator's grip. Its `cycle` clip links the [motion rig](motions/) to the editable model. Fit an attachment at the socket named by its table row, with no extra rotation or translation. Optics share the same rail. The [supply bin](assets/supply-bin.voxel) uses the `open` clip. The [death box prefab](prefabs/death-box.prefab) gives its tier trim a separate emissive surface.

The [station prefab](prefabs/station.prefab) uses 4.8 m floor tiles, 3.2 m storeys and two flights to the roof. Place its origin on the ground floor. The carrier, station and spruce have corresponding `-far.voxel` models for distant views. The `models` package contains voxel models, clips, animation machines and spatial effects. The `valley` package supplies shared textures and `audio` supplies the sound bank. The [operator rigs](src/operators.ts) share the Ranger motion library, with separate equipment and landing layers. The [orthographic camera](src/royale/cameraBlends.ts) tracks deployment, combat, rescue, observation and rematches.

Weapon intervals, reloads, recovery and transitions use 60 Hz steps. RPM equals `3600 / interval`. Spread and kick use degrees and start with provisional tuning. Attachment multipliers use integer percentages. Apply each once to the base value before rounding. Motion uses metres, seconds, degrees and fixed steps. The physics checkpoint owns achieved velocity, support, posture height and jump windows.

## Valley server

Build with `bun run takten build examples/frostline --target server`. The [server integration test](src/server/duel.test.ts) starts the built entry, exercises reconnection and checks persisted outcomes.

For local play, `takten dev` supplies a loopback proxy, ephemeral credentials and guest access. The [multiplayer module](src/multiplayer.ts) is available through `multiplayer()` from the game entry. In a player Scope, yield `login({ provider: "guest" })` and `join(directory, requestId)`. A join completes after the client installs the complete view and receives its control start. An eliminated player receives a result-only view. Use `view.firstTick` to gate input and `view.stats().blocked` for delayed state. The scoped worker obtains fresh tickets on connection loss, network changes and foreground resume. Release held actions before playing again. Yield `result()` after closure and close the Scope on leave.

For paired development (`--room-peers 2`), the development host supplies `TICKET_SECRET` and receives the loopback URL over IPC. The server prepares one waiting room with 32 operator slots; the first compatible party opens a 15-second window and starts early at 32 ready players. At the deadline the manager freezes complete ready parties and assigns each vacancy to a bot.

For standalone hosting, replace the sample HTTPS and WSS domains in [takten.json](takten.json) and rebuild. Set `REGION=cn`, `API_ORIGIN` and `ROOM_ORIGIN` to match the build. Supply the allowed HTTPS `CLIENT_ORIGIN`, listener `HOST` and `PORT`, a writable `DATABASE_URL`, an `ACCESS_KEY_ID` and two distinct high-entropy keys of at least 32 bytes in `TICKET_SECRET` and `ACCESS_TOKEN_SECRET`. Enable guests explicitly with `ALLOW_GUEST=true` or configure a provider with both `WECHAT_APP_ID` and `WECHAT_APP_SECRET` or both `DOUYIN_APP_ID` and `DOUYIN_APP_SECRET`. HTTPS and WSS registration, host Origin behavior and binary negotiation of `takten.v1` still need verification on each mini-game host.

The server prepares one room with 32 operator slots. Two authenticated, ready players start the simulation. Seat grace lasts 30 seconds and the idle limit is 60 seconds. Allow 240 seconds for shutdown, including up to 210 seconds of play and 5 seconds of settlement. The server records each player's survival status at the committed terminal step, or an interrupted outcome on early shutdown. Restart with the same database and signing configuration to read committed results.

## Predicted spatial profile

The [network declaration](src/royale/network.ts) uses 60 steps and 30 snapshots per second. Player seats 1–32 map to slots 0–31. The [prepared host](src/server/valley.ts) and local [playable entry](src/royale/play.ts) share the simulation. The private checkpoint carries the current operator’s motion, equipment, action, life and ring state. Reliable events carry weapon, movement, ordnance and confirmed hit cues. The [replay test](src/server/valley.test.ts) verifies the recorded decisions and final state hash and rejects a mismatched component layout before playback.
