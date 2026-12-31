# @takten/net

One machine hosts the simulation. Input synchronization supports 16 seats. A dedicated replication host reserves seat zero and admits up to 63 remote players.

| Mode          | Choose it for                                                  | What is sent                          | Needs                             |
| ------------- | -------------------------------------------------------------- | ------------------------------------- | --------------------------------- |
| `rollback`    | Action games: own controls respond within `inputDelay` steps   | Input                                 | `deterministic` and `rollback`    |
| `lockstep`    | Slower games with many units: never corrects, acts later       | Input                                 | `deterministic`                   |
| `replication` | Drop-in games where every machine runs a simulation of its own | Changed components of chosen entities | Nothing; excludes the other modes |

Rollback and lockstep compute **one shared result** on every machine. If a player must decide about their own hits, and nobody may overrule them, use replication: each entity has an owner whose machine decides.

## Authoritative hits

Use one `createHitHistory(maxActors)` per room timeline. Record placement and use `app.onAfterStep(() => history.record(app.stepIndex, poses), { committed: true })` for each completed step, including catch-up. Ticks increase strictly. Keep the history across connection changes. Reset on scene changes and every restore, then rebuild the required lookback from the matching authority inputs. `history.has(tick)` distinguishes an empty commit from missing evidence.

- Each pose carries the actor's network `id`, a `life` changed on reuse or respawn, a `jump` changed on discontinuity, `alive`, `center`, `radius` and `halfHeight`. IDs and generations are unsigned 32-bit integers. Use a new identity before a generation overflows.
- For multiple capsules, use `createHitHistory(maxActors, maxShapesPerActor)`. Pass one pose per shape in any order, with a stable unsigned 32-bit `shapeKey` (default zero). All shapes of one actor must agree on life, jump and alive state. Duplicate keys and capacity violations reject the entire commit. Omit a shape to remove it at that boundary.
- `history.stats` reports the retained column count, occupied and available shape slots (`shapes` and `capacity`), and typed array bytes for 16 committed columns and for scratch (staging column and ordering indices). Each live row uses 32 bytes plus 4 bytes when a shape limit is supplied. For 32 single-shape actors the committed rows use 16 KiB.
- `history.sample(tick, fraction, visit)` lends each pose to the callback in ID then key order. Copy any retained fields, including the centre. A positive fraction (1–255, in units of 1/256 tick) requires the same living actor, generations and key at the immediate next tick. Zero reads a single commit. Finish the callback before querying or writing the same history again.
- Call `selectHitTime(latestTick, earliestTick, stepRate, evidence)` once per action. Supply the last displayed instant and server measurements, or use `unavailable` or `server` as the evidence kind. Save the decision, evidence and cover revision with the command. The rewind limit is the smaller of 12 ticks and 200 ms. A valid display time already includes network delay.
- Cast from the current authoritative muzzle against committed cover, excluding the shooter, sensors and actor proxies. Supply its distance (or `undefined`) to `firstCapsuleHit(history, decision, ray)`. Call it once per pellet with a live eligibility check. Equal distances favor cover, then lower ID, then lower shape key. Copy the returned hit before the next cast if you need to keep it. If cover changed since the selected view, record the switch to current time before resolving the action.

The ECS snapshot ring restores a whole World. The [snapshot-interpolation vault](https://github.com/geckosio/snapshot-interpolation#vault) finds neighbours by timestamp. Hit testing needs read-only, consecutive tick lookups with life and teleport checks, so the room stores just the target columns.

## Rollback and lockstep

```ts
const actions = defineActions({ move: vector({ ... }), fire: button({ ... }) }, { players: 4 });

const app = yield* buildApp(
  createApp({ deterministic: true, rollback: true })
    .use(logPlugin)
    .use(inputPlugin(actions, platform.input))
    .use(netPlugin({ mode: "rollback", seats: 4, input: actionsInput(actions), version: BUILD_ID }))
    .use(gamePlugin),
);
app.get(LiveInput).assignDevices(0, "all");

// The host:
const session = hostGame(app, {
  clock: platform.clock,
  transport: relayTransport(platform, { url: relayUrl, onRoom: showCode }),
});
// Everyone else:
const session = joinGame(app, {
  clock: platform.clock,
  transport: relayTransport(platform, { url: relayUrl, join: code }),
});
```

`startLoop(app, platform.clock)` stays as it is: the session decides how many steps a frame runs. Systems read the input of a seat with `readInput(app, actions, seat)`. Players come and go as part of the simulation:

```ts
const seats = readSeats(app);
return () => {
  for (let seat = 0; seat < 4; seat++) {
    if (seats.joined(seat)) spawnPlayer(seat);
    if (seats.left(seat)) removePlayer(seat);
  }
};
```

- **Input format.** `actionsInput` sends everything `@takten/input` samples, also the pointer and the canvas size. A pointer that moves all the time is guessed wrong all the time. `blockInput` takes a format of your own: a few bytes, coarse angles, only what the game uses. `isValid` refuses blocks that no honest player can send.
- **`inputDelay`** (steps, may change at any time). More delay means fewer corrections. Lockstep stutters when it is shorter than the way to the others, twice that between two clients.
- **`maxPrediction`** (12) bounds both how far a machine runs ahead of the input it has and how many steps one correction re-runs. When it is reached, everybody waits; `stats.waitingFor` names the seat. See [Distant players](#distant-players).
- **Joining** works at any time, also for spectators (`spectator: true`) and after a lost connection (`session.reconnect(transport)` gives the old seat back if it is free). The host sends its state, at most 512 KB per second for all who join, and the input since. It goes out in bursts that pass before the next one, so a slow connection makes joining take longer and does not stop the others. A newcomer that receives nothing for `timeout` seconds is removed, and one that is slow but steady has `maxCatchUp` seconds (60) until it plays; see [Slow connections](#slow-connections). Without `rollback`, players can only join before the first step: use `minPlayers`.
- **Leaving.** When a player is silent for `timeout` seconds, the seat becomes empty. The same happens to one for whose input everyone had to wait that long, in one go or little by little; whoever holds the game up less than a third of the time stays. What a player did in their last steps counts only as far as others have it already, half a second ahead at most. A kicked player is gone by then too, and the next one in the seat always starts with `joined`. If the host leaves, the game ends for all: host migration is left out on purpose, because every machine would have to agree on the last state first. A host in a hidden browser tab gets no frames and is gone after `timeout`.
- **Closing.** After `session.close()` the App goes on alone with live input. The seats of the others become empty, so `left` fires for them, and the own seat stays taken. `@takten/input` then feeds player 0 from the devices assigned to it: a former client in seat 1 that plays on assigns its devices to player 1.
- **Recording.** List `NetSeats` in the `inputs` of a recording, next to the input resource. A client that joins starts a new recording with the state of the host.

### Slow connections

`maxCatchUp` of `netPlugin` limits how long a machine may take from connecting until it plays, and later how long it may be more than a second behind, for example after a desync or as a spectator. Each machine keeps the input of that time: 4,200 steps by default at 60 steps per second, `byteLength` + 1 bytes each per seat. Whoever takes longer is removed. If it waited for data most of the time, the reason is `CONNECTION_TOO_SLOW`. A player for whose input everybody had to wait too long gets the same reason when their round trip is above a second. The reason travels behind what is still queued, so on a very slow connection it arrives late. Show it and do not try again, because that leads to the same:

```ts
client.onEvent((event) => {
  if (event.type !== "lost") return;
  if (event.reason === CONNECTION_TOO_SLOW) showTooSlow();
  else retryLater();
});
```

The connection has to carry the state within that time, less what running the missed steps takes (up to about 7 seconds here), and the input of the game beside it. Measured over the development relay with a throttled TCP connection, for a newcomer to a game of two with the default of 60 seconds and inputs of 3 bytes. The sizes are for data that does not get smaller by packing; zeros cost nothing.

| State    | Upload of the host: got in / too slow | Download of the newcomer: got in / too slow |
| -------- | ------------------------------------- | ------------------------------------------- |
| 200 KB   | 0.1 Mbit/s / see below                | 0.08 / 0.05 Mbit/s                          |
| 500 KB   | 0.16 / 0.12 Mbit/s                    | 0.12 / 0.1 Mbit/s                           |
| 1,500 KB | 0.4 / 0.3 Mbit/s                      | 0.3 / 0.25 Mbit/s                           |
| 4,000 KB | 0.8 / 0.6 Mbit/s                      | 0.7 / 0.6 Mbit/s                            |

The input of the game takes about 35 kbit/s per client, all of it from the host's upload. A slow download of the newcomer did not hold up the others. With 0.4 Mbit/s of upload or more they stood still for 0.05 seconds at most, and with 0.1 to 0.2 Mbit/s for up to about 0.65. At 0.08 Mbit/s there is hardly room for the input of two clients, and the player who was already there was lost. States also wait while the game waits for input.

Several newcomers at once get their states mostly one after the other, those with a faster connection first, so that those who play keep playing. Whoever joins behind someone with a slow download does not wait for them: at 0.08 Mbit/s the slow one needed 45 seconds for 200 KB, and two others who came a second later got in within 3.5. Six with 200 KB each at 0.6 Mbit/s of upload got in within 35 seconds, and the player who was already there stood still for 0.2. With five at 0.36 Mbit/s the last one was removed after 60 seconds. Its reason is then "took too long to catch up", and trying again can help, because the others are done.

These numbers are for connections that lose nothing, like `relayTransport`. Over a lossy transport, input is repeated until it is acknowledged, which takes more bandwidth.

### Distant players

A client gets the input of another client through the host, so it arrives after both their ways to the host. Once that is more than `maxPrediction` + `inputDelay` steps, every machine waits for it and the whole game runs slower. Steps per second with Box2D and 300 bodies over `MemoryNetwork`, each client the given time one way from the host, `inputDelay` 2, for `maxPrediction` 8 / 12 / 16:

| Players               | Jitter | 60 ms        | 100 ms           | 150 ms             |
| --------------------- | ------ | ------------ | ---------------- | ------------------ |
| A host and one client | 0      | 60 / 60 / 60 | 60 / 60 / 60     | 60 / 60 / 60       |
| A host and one client | 20 ms  | 60 / 60 / 60 | 60 / 60 / 60     | 59.9 / 60 / 60     |
| A host and two        | 0      | 60 / 60 / 60 | 51.1 / 60 / 60   | 35.1 / 47.7 / 59.8 |
| A host and two        | 20 ms  | 60 / 60 / 60 | 46.0 / 59.9 / 60 | 32.6 / 44.4 / 56.0 |

The default of 12 covers two clients at about 100 ms one way each. A game that expects players farther apart can compute what it needs from the two largest one-way times to the host, in milliseconds:

```ts
const steps = Math.ceil((farthest + secondFarthest + jitter) / (1000 / stepRate)) - inputDelay + 2;
const maxPrediction = Math.min(16, Math.max(12, steps));
```

Each machine reserves `maxPrediction + 1` local history slots. Prediction windows of up to two steps use full storage. Longer windows share unchanged pages. Override either with the local `netPlugin` option `history: { storage: "pages" }` or select `"full"` on the same layout. `session.stats.history` reports [ring memory use](../ecs/README.md#snapshots-and-determinism). Spectators load self-contained canonical checkpoints. Time is only spent when input arrives late: far apart, one correction runs up to `maxPrediction` steps in one frame. Measured with Box2D on an Apple M5 Pro, median and 99th percentile in milliseconds:

| Steps run again         | 8         | 12        | 16        |
| ----------------------- | --------- | --------- | --------- |
| 100 bodies              | 1.2 / 2.5 | 1.8 / 3.1 | 2.4 / 3.8 |
| 300 bodies              | 2.9 / 5.3 | 4.6 / 7.4 | 5.8 / 9.1 |
| Copies, World of 2.2 MB | 19.9 MB   | 28.7 MB   | 37.5 MB   |
| Copies, World of 1.0 MB | 9.4 MB    | 13.6 MB   | 17.7 MB   |

A phone is several times slower. A game with many bodies on slow phones should measure one correction on such a phone before it goes to 16. `maxPrediction` is part of the fingerprint and fixed when the App is built, so a game that derives it from measured times has to measure before it builds the App. A later step could be a limit below a fixed maximum that the host sets during the game.

### When machines disagree

The host sends hashes of its final states and each client compares them. On a difference the client emits `desync`, loads the host's state and plays on. After five repairs in a minute it is removed. The same limits apply as for joining. Meanwhile the client's input goes on in time with the host, so nobody waits for it.

```ts
session.onEvent((event) => {
  if (event.type !== "desync") return;
  const { step, lastEqualStep, differences } = event.desync; // the client only: which entities and fields
});
```

States are compared every `checkpointEvery` steps (10), so the fault lies between `lastEqualStep` and `step`. During development set it to 1: then it is exactly step `lastEqualStep`. `differences` is empty when a resource, the RNG or the bookkeeping of entity slots differs. Usual causes are `Math.sin`, the wall clock, and state outside the Arena.

### Presentation

Steps run again after a wrong guess. Show what happens in the simulation with `app.onceEvent`: it does not repeat an event of a step that runs again, and still delivers one that only appears in the corrected step. An event that the correction moves by up to 3 steps counts as the same one (`tolerance`). `app.onStepEvent` calls its listeners every time a step runs. With `logPlugin` a step logs only the first time, so a record that only appears in the corrected step is missing.

```ts
app.onceEvent(
  Hit,
  (ev) => ev.target,
  (ev) => sparks(ev.x, ev.y),
); // the key says what counts as the same event
```

What would be embarrassing to show by mistake waits until it is certain. `onFinalEvent` calls once for an event that no correction can take back: on the host when it has all input of the step, on a client when the state after it was the same as the host's. States are compared every `checkpointEvery` steps, so a client hears of it up to that much later. It hears nothing of what happened before a state it loads, so after a desync or a lost connection read the result from the World. Without a session every step is final at once. `session.finalStep` says where the certain steps end, for state that has no event.

```ts
onFinalEvent(app, RoundEnd, ({ winner }) => showWinner(winner));
```

A corrected entity jumps to its new place. With `smoothCorrectionsPlugin` from `@takten/net/smoothing` the picture slides there instead, for entities with `SmoothCorrection2D` and everything below them (`ChildOf`). It catches up at `speed` (90 world units per second) and `turnSpeed` (10 radians per second). A correction by more than `snapAbove` (40 units) is shown at once, and so is a state loaded after a lost connection or a desync. A lower `speed` makes jumps smaller and leaves the picture in the wrong place for longer.

The offset lives in `DrawnOffsets` of `@takten/transform`, outside the Arena, so steps, hashes and snapshots are the same with and without smoothing. Everything that asks `DrawnTransforms` moves along: pictures, lights, particles, views and interface that follow an entity. Two things do not. Points that the simulation computes, like those of a `Line2D` between two bodies, stay where they are. And with `Camera2D.follow` the simulation moves the camera itself, so a correction makes it jump unless the camera has `SmoothCorrection2D` too, or the game uses `LocalCamera.follow`.

Measured over about 100 ms of round trip with 3% loss, for an opponent whose body is 30 wide: the largest jump within one frame fell from 5.9 to 1.7 units on the host and from 4.8 to 1.7 on the client, while the mean distance to the true place rose from 0.08 to 0.10 and from 0.09 to 0.11. **Smoothing does not hide long frames.** In two windows that froze together for 0.1 to 0.4 seconds, the largest jump only fell from 27.5 to 13.8 units on the host and from 19.3 to 18.0 on the client. All jumps of more than 2.5 units came within half a second of a long frame; otherwise the largest was 1.8.

To pause a networked game, let the simulation decide: `Physics2DSettings.paused` stops the physics on all machines in the same step, and a rollback takes it back like everything else. `app.time` has no effect during a session.

How often players hear something that did not happen that way: 686 impacts between two players, physics and tiles at 40 to 80 ms one way with 2% loss gave 702 sounds, and 698 impacts at 70 to 110 ms with 10% loss gave 739. No impact stayed silent. Of the surplus, 9 of 16 and 14 of 41 were impacts that a correction moved by more than the tolerance. The others were guessed and never happened. Doubling the tolerance removes 2 and 4 more.

### Finding what is out of sync

Without a network: `syncTest(app, { steps: 600, depth: 12 })` from `@takten/net/synctest` runs every step again after going back 12 steps, as many as `maxPrediction`, and returns the first step and the fields that differ. It finds state that is kept outside the World. `input` writes the input of a step; without it the game runs on its own.

### Cost

Restoring the World and running 8 steps again, median and 99th percentile in milliseconds (`bench/rollback.bench.ts`, Apple M5 Pro). The cost grows with the steps: 12 take about half as long again. A phone is several times slower, and this has to fit into one frame together with everything else: lower `maxPrediction` or raise `inputDelay` if it does not.

| 500 entities, size of a snapshot | Bun 1.4.5 (JavaScriptCore) | Node 26 (V8) |
| -------------------------------- | -------------------------- | ------------ |
| Movement only (42 KB)            | 0.07 / 0.10                | 0.07 / 0.13  |
| Bouncing bodies (1.1 MB)         | 4.4 / 6.7                  | 4.7 / 5.9    |
| Bodies in a pile (1.3 MB)        | 4.9 / 7.2                  | 4.9 / 6.8    |

About one second of state copies is kept to compare with the host: 8 of them by default, 62 with `checkpointEvery: 1`. Prediction history follows the local prediction window.

## Replication

```ts
const Hit = defineNetMessage("Hit", { target: u32(0), damage: i32(0) });

const app =
  yield *
  buildApp(
    createApp()
      .use(
        replicationPlugin({
          version: BUILD_ID,
          components: [
            replicate(Transform2D, {
              interpolate: { x: "linear", y: "linear", rotation: "angle" },
            }),
            replicate(Health, { isValid: ({ hp }) => hp <= 100 }),
          ],
          messages: [Hit],
        }),
      )
      .use(gamePlugin),
  );

// The host decides what exists and who owns it.
const world = hostWorld(app, { transport, clock: platform.clock });
world.onEvent(
  (e) => e.type === "join" && world.share(spawnPlayer(), { owner: e.player, kind: PLAYER }),
);

// Clients complete what arrives.
const world = joinWorld(app, { transport, clock: platform.clock, onSpawn: addSprite });
```

- `share` makes an entity exist everywhere. Destroying it on the host removes it everywhere. Clients ask for entities with a message.
- The owner's machine decides about the shared components; what others write there is not sent. `Networked.owner` tells systems whether to simulate an entity. `setOwner` moves it, and the host takes over what a leaving player owned.
- `hostWorld(app, { isVisible: (eid, player, had) => ... })` decides who gets which entities, e.g. those near the player. The others do not exist on that machine: they cost no traffic, and a modified client cannot see them. An entity that becomes visible arrives complete, through `onSpawn`. Use a larger range while `had` is true, or entities come and go at the border. With 500 moving entities and 50 near each player, the host sends a fifth.
- A component is sent as a whole when one of its fields changed. Lost packets are not repeated; the newest value is sent instead. Interpolated fields are shown `interpolationDelay` (130 ms) in the past.
- `world.jump(eid)` makes others see the entity at its next position at once, after a teleport or a respawn. Otherwise they see it slide there.
- A player may not add shared components to their entity or remove them, unless `replicate` says `optional: true`. `isValid` checks what players send, never what the host decides.
- All machines should have the same `rate`: the delay follows the machine that the news comes from, and the host passes on what clients send at its own rate.
- A number that is not finite is an error on the machine that has it, with the entity and the field.
- Messages arrive exactly once and in order. Those of one frame travel together. More than 1000 per second to one machine, after a burst of ten times as many, is an error where they are sent. With `defineNetMessage(name, schema, { reliable: false })` a message may get lost, but it never holds up others, and never arrives twice or after a newer one of its kind: for what the next one replaces anyway, like where a player points. `send` on a client reaches the host, which can pass it on. A shooter claims a hit, the host forwards it to the owner of the target, and the owner's machine subtracts the health.
- When shared targets belong to the host and several players claim hits on the same target at once, use `defineClaimChannel(name, { claim, result })` in `replicationPlugin({ claims: [...] })` with `hostClaims(host, channel, { targetOf, settle })` and `joinClaims(client, channel)`. The host orders claims across all senders by arrival, deduplicates `(slot, seq)`, holds claims whose target has not spawned yet (`{ status: "pending" }`, `!host.wasShared(id)`) up to `maxPending`, `maxPendingPerSlot`, and `maxPendingSteps` (purging on `leave`, `reset`, and `close`), and broadcasts each `{ status: "settled", result, killerSlot }` reliably to every view with `order`, `claimSlot`, `claimSeq`, `killerSlot`, and `own` (`killerSlot === slot`), so a target dies and drops once while kill-attributed effects run only on the winner's machine.
- Entity fields (`eid`) cannot be shared, because each machine has other entity ids. Use `Networked.id` and `world.entity(id)`.

## Predicted worlds

Declare the player's intent, private checkpoint and public columns in one portable module. Install the same plugin in each App. A command uses the ECS field default when input is missing. Mark the fields to keep for two steps with `hold: "movement"` or `hold: "facing"`. Scalars without a scale must be representable exactly as integers or finite floats of their declared width. A scaled integer stores `(value - origin) * scale` rounded to nearest with ties away from zero. Bounds, flag names and code order refer to the stored value.

```ts
import { createApp } from "@takten/core";
import { defineComponent, f64, i8, i16, u8 } from "@takten/ecs";
import { definePredictedWorld, fixedLayout, replicate } from "@takten/net";

const Token = defineComponent("Token", { x: f64(), privateCount: u8() });
const position = replicate(Token, {
  fields: [["x", i16(), { scale: 100 }]],
  interpolate: { x: "linear" },
});
export const world = definePredictedWorld({
  version: "board-1",
  stepRate: 30,
  snapshotRate: 15,
  command: fixedLayout([["move", i8(), { hold: "movement" }]]),
  self: fixedLayout([
    ["x", f64()],
    ["count", u8()],
  ]),
  components: [position],
  events: [],
  model: () => ({
    advance: (state, { command }, dt) => ({ ...state, x: state.x + dt * command.move }),
  }),
});
export const remotePlayers = 4;
export const client = () =>
  createApp({ stepRate: world.profile.stepRate, deterministic: false, rollback: false }).use(
    world.plugin,
  );
export const host = () => client().use(world.authority.plugin);
```

Set `server.prediction` in `takten.json` to this module's project-relative path. Import it from the actual client and server entries. `takten check --json` and MCP check inspect both builders and return `featurePlans[].prediction` with the artifact ID, both wire identities, rates and byte costs. Include selected `collisionInputs[scene]` from `@project/documents` and solver digests in `simulation`. Change `version` with game rules. A texture replacement can change an artifact ID independently of this handshake.

Call `hostWorld` with the authenticated `resolvePeerAuth`, `maxPlayers: remotePlayers + 1` and `maxSpectators: 0`. Share actors on the host and call `world.bindHost(session, projection)`. The projection consumes one resolved command per seat, supplies the complete private state and returns one visibility priority per public actor. If placement takes several steps, return false from `placed(seat)` until it completes. Use `session.send(message, payload, seat, action)` after applying recipient policy. Set `disposition` on a terminal message to its action-kind field and preserve the original actor, generation and sequence across delayed outcomes.

`priority(id, seat, known)` returns `"hidden"`, `"urgent"`, `"near"` or `"far"`. The host sends removals first, then urgent, near and far changes. Actors at the same priority take turns independently for each recipient. An accepted or queued delta moves its actors to the back. If the transport declines a write or a whole record cannot fit, the actor keeps its turn for the latest visible state. Smaller records can fill the remaining space. Higher priorities and backpressure can exhaust the available budget.

Declare the same sparse component capacities on both roles. The handshake checks these limits. Each recipient can reuse a row in the packet that releases it or in a later packet. When actors exchange rows at the same priority, the host reserves space for the releases needed by the actor that has waited longest. A release alone keeps the holder's other changes in line. If a transfer spans packets, the host can hold one row in each affected component for the waiting actor. Other components and spare rows remain available, including for actors entering view. A component can be absent until installation on its new holder. Prediction uses the reliable lane on transports where datagrams can be lost or reordered.

On the other end, call `world.bindClient(joinWorld(app, options))` once. After `firstTick` is defined, call `submit(command, displayedTick)` once per input step. Read `state()` for local prediction, `checkpoint()` for committed private state and `sampleRemote(id, displayedTick)` for a spatial declaration. A third `true` argument to `submit` suppresses new input. An absent public component yields no motion sample. Release the binding by closing its session or App scope.

Subscribe with `onCheckpoint(frame => …)` to observe every accepted checkpoint in order. The matching public entities are available via `session.entity(id)` during the callback. This lets a game discard a queued effect when its source disappears and returns during one display frame. A multipart baseline triggers one callback after assembly and before its buffered events. Prediction reconciles after draining the packets. Call the returned function to unsubscribe.

The binding drives the client fixed-step accumulator. It drains ordered replica changes and events before sampling, then corrects from the newest private checkpoint, including changes with an unchanged input ACK. The 64-record history retains canonical commands. Up to 16 pending steps replay synchronously. Longer suffixes replay eight per frame with the previous complete pose visible. A gap, 33 pending commands or three stalled frames requests a fresh baseline. Keep model transitions pure and pass an originating input sequence to `emit` for a delayed action.

On frames without a step, call `preview(command)` to evaluate one step from the current prediction. Register `onCue` for feedback, then map the original identity in the session message callback through `resolveCue`. Use `onResult` to bind accepted objects or remove rejected, cancelled and expired visuals. Its fifth argument identifies the original preview frame when a later fixed sample promoted that preview to a canonical command. Keep cue kinds stable. The binding retains at most 256 outstanding previews and actions for three seconds. Its event sequence survives visual eviction.

Sample remote actors at `displayTick`. Each motion result is borrowed until the next call on that client. The sampler interpolates public fields and extrapolates confirmed movement for at most 100 ms. Capture the candidate tick and call `presented(tick)` only in the corresponding `Render.onPresented` callback. A previewed action keeps this instant across later draws. Matched echoes and post-consumption queue depth adjust input production by up to 1%, or 3% for a sustained error. Fixed dt stays constant.

During a control reset the previous complete view stays drawable until the replacement arrives. Playback resumes at the later of the display tick and the replacement tick. Actors with confirmed motion on the same timeline may use velocity from the new view immediately. After first sight, a jump, a change of kind, a timeline seek, a World restore or a connection change, extrapolation requires observations on two distinct host ticks.

For spatial actors, use `onCorrection` to accumulate the bare pose difference in a per-root `SmoothCorrection3D`. Reset it when rebinding the root or restoring the World. Sample once at `FRAME_ORDER.poseInput` with real frame time, clip against cover, add the returned yaw offset and publish the basis through `setPresentationBasis3D` before camera evaluation. The output can reuse a presentation scratch vector. The clip callback borrows the uncorrected origin for that call. Pass `snapped` to invalidate dependent histories on a cut.

For replay, install `world.authority.plugin` and pass `world.authority.resource` in `createRecorder({ inputs, committed: true, ... })`. Simulation systems read `world.authority.read(app.world, seat)`, including substitutions, control generations and the optional `selectHistory` decision. Check `world.authority.verify(recording)` before playback through `ReplayPlayer` on the same simulation assembly. The recorder captures the complete Arena input and hashes each successful step.

For an authenticated frozen match, bind a separate `observation` projection with both `readSelf(seat)` and `priority(id, seat, known)`. Supply only fields and public actors authorized for this viewer. The server calls `room.seats.observe(seat)` to discard pending commands, queued outcomes, private state and interpolation history. The new checkpoint has correction `"observation"` and no input start. After placement, `room.seats.activate(seat)` starts a fresh generation and baseline exchange. `room.seats.retire(seat)` ends the seat permanently and optionally captures the projection's `result(seat)` for an owner-only return. These transitions persist across connections.

### Protocol 5, predicted replication

Hello and Welcome carry the registered fingerprint and room fence. Each following ordered binary frame starts with one type byte. Types 5–7 use a 28-byte little-endian prefix including that byte, committed tick, send time, echo, echo age (u16), rate (u8), packet, newest receipt and the 32 preceding receipt bits. Other integers below are u32 unless marked. Only accepted writes enter the 64-packet receipt window.

| Type | Contents after the prefix                                                                                                                                                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 5    | Generation, first sequence, count and suppression flag (u8 each), then 1–6 records of view tick, fraction (u8) and fixed command.                                              |
| 6    | Generation, consumed sequence, skipped bitmap, contiguous depth and flags (u8 each), event watermark, self ID, fixed checkpoint, record count (u8), then whole public records. |
| 7    | Operation (u8), generation and value. Operations 0–6 are ping, pong, ready, start, resync, baselineApplied and retire.                                                         |

Retire names the last announced generation and carries the minimum generation for subsequent views. Snapshot flag 16 marks an observation. A public record begins with ID and flags (u8). Removal ends there. Entry adds owner zero, header version (u8 each) and kind (u16). A live record carries changed and present masks (u16), jump (u8), and each changed present component in slot order, with moving duration (u16) for interpolated slots. Deltas target 1,232 bytes and fit in 2,048. A baseline repeats its frozen checkpoint across at most eight 4 KiB parts within one second. Only a validated tail installs the complete view and acknowledges its tick.

Type 4 has its own one-byte prefix followed by entries of index (u8), event sequence, tick, actor ID, control generation, original input sequence and fixed payload. The host flushes events before related state. Reliable messages fit in 2 KiB. Each peer has space for 128 events or 16 KiB and 64 inbound frames or 64 KiB.

Use the codecs and replica helpers from `@takten/net/testing` to verify a game's packet fixtures. Compare the complete frame with an independently written byte sequence, including the timing and delivery headers. A packet receipt acknowledges delivery. Only a committed checkpoint acknowledges command consumption.

## Transports

`Transport` carries bytes between the host and its clients, reliably or not. The package contains no address, key or secret.

`send(peer, bytes, reliable)` returns `accepted` or `queued` when the adapter owns the exact byte range. A queued write waits for drain before the next submission. Report it through `isBackpressured(peer)`. Return `dropped` for a declined write and `closed` for a retired connection. A failed required write ends that generation. Replaceable changes stay dirty until accepted, including prediction deltas on a reliable lane. Return `undefined` from `waitingBytes` when the host has no byte counter.

Pass the verified ticket as `expectedRoom` on join, reconnect or live replacement. Welcome establishes identity. Predicted clients receive `activated` after complete baseline installation and control start, or with `control: false` for a result-only view. Check `firstTick` before submitting input. A state gap of 250 ms sets `stats().blocked`. A playing connection with 1.5 seconds of silence emits `lost`.

- `relayTransport(platform, { url, join })`: one WebSocket per machine, on the web and in mini games (there `wss://` on a domain listed in the console). Everything is reliable and ordered, so one lost packet delays those behind it.
- `MemoryNetwork`: all machines in one process, with latency, jitter, loss, reordering and duplicates from a seed. For tests.
- WebRTC and others: implement the members of `Transport`. WebRTC is left out on purpose, because it needs a signalling service of its own and mini games do not have it.

For development there is a relay: `bun packages/tools/relay/src/main.ts` (`--port 4710 --host localhost`). **It is not a production service**: no TLS, no accounts, one process, and limits that stop accidents, not attackers. A real one speaks the frames in `src/relayProtocol.ts`.

To try a game on one computer as if the connection was bad, put `badConnection(transport, { clock: platform.clock, latency: 60, jitter: 20, loss: 0.03 })` in front of any transport. `bandwidth` limits the bytes per second. The conditions apply to what this end sends, so wrap both ends. Reliable messages never overtake each other. The simulator inherits `transport.lossy` by default. Set `lossy: false` to keep all accepted messages in order, including over a lossy transport. `cut()` stops both directions without telling anybody, and `restore()` lets through what was held up.

The relay lets one address join 30 times and try 10 wrong codes per minute, and closes a connection that sends more than 1 MB or 2000 messages per second for a while. Tests and tools that run faster than real time raise the limits in `startRelay`.

## What peers can and cannot do

Messages from peers are checked for size, rate, steps, seats and values; buffers are bounded. Who breaks the rules is disconnected with a reason, and the others play on. Peers are known by their connection, never by what a message says.

Playing without a trusted server leaves this open:

- **Modified clients see everything.** In rollback and lockstep every machine has the whole state. Hidden units and cards are not hidden. Replication can keep them back with `isVisible`.
- **Aimbots and scripts** send input that an honest player could have sent.
- **The host decides.** It can hold back input, remove players, and change its own game: clients repair themselves to the host's state. Clients also load that state as it is. Its size, layout and hash are checked, its contents cannot be, so a hostile host can make a client's game misbehave or fail. It cannot run code there. Join only hosts you trust, or run the host yourself (`plays: false`).
- **In replication the owner decides**, so a modified client can ignore damage to its own player. `isValid` and checks in message handlers limit what it can claim.
- **Anyone with the code can join**, and can take an empty seat. The relay sees all traffic.

This suits friends who play together. Ranked games need a server that simulates or checks them.
