# Tether

A sample game for two. Each player steers a puck that drags a weight on a rope. Reeling the rope in makes the weight swing faster, and a weight that arrives fast enough costs the other puck one of its three lives. Whoever wins three rounds wins the match.

It shows how these parts of the engine fit together:

- one simulation for a match online and for two people at one keyboard (`src/match.ts`)
- rollback over the relay, rooms with a code, and coming back after a lost connection (`src/lobby.ts`)
- physics with joints, and hits that emit sounds, particles, camera shake and rumble exactly once despite rollback (`src/match.ts`, `src/effects.ts`, `src/feel.ts`)
- an interface that reads the simulation and never writes to it, and names a winner only when it is certain (`src/hud.ts`)
- tests of whole matches: `syncTest`, and two processes over a real relay (`src/*.test.ts`)

All art is drawn from shapes. `scripts/sounds.ts` synthesizes the sounds.

## Run it

From the root of the repository:

```bash
bun packages/tools/relay/src/main.ts --port 4710 --host localhost
bun packages/tools/cli/src/main.ts dev examples/tether --port 3140
```

Open `http://localhost:3140/` in two windows. "Create room" shows a code, "Join room" in the other window asks for it. "Two players, one keyboard" needs no relay.

|               | Move           | Reel                 |
| ------------- | -------------- | -------------------- |
| Online        | WASD or arrows | Space or right Shift |
| Orange, local | WASD           | Space                |
| Blue, local   | arrows         | right Shift          |

The address takes options that simulate a bad connection: `?delay=40&jitter=20&loss=0.03` holds everything this window sends back for 40 to 60 ms and drops 3% of the unreliable messages. Both windows together make up the round trip. `?relay=ws://host:port` uses another relay.

`?debug` puts the app on `globalThis.engine`, also online.

```bash
bun test examples/tether
```

## What happens when a player is gone

- The player who is offline reads "Connection lost, Reconnecting…". The game tries again every 1.5 seconds, 20 times.
- The other one reads who is missing, and the room code. The fight stands still.
- Back in the same seat, both see a countdown, and the fight goes on from where it was: same score, lives, positions and speeds.
- A reloaded page can return too: "Join room" fills in the last code.
- If the host leaves, the match is over. There is no host migration.

## Measured

On one Mac, in two windows of desktop Chrome at 1280 x 767 and a pixel ratio of 2, with `delay=40&jitter=20&loss=0.03` in both. Scripts pressed the keys. No phone, no second computer and no real network has been tried, and no two people have played it.

- Round trip shown by the game: 98 to 107 ms.
- 100 frames and 60 steps per second in both windows. The longest frame of the client in 8 seconds was 29 ms.
- 1 to 3 steps were predicted at a time. In 8 seconds there were 47 corrections that ran 90 steps again.
- How far the first guess of a step was from the final one, over 850 to 1,300 steps including countdowns, in world units (a puck is 30 wide): the opponent's puck was off by more than 0.5 in 10 to 13% of the steps, by 2.3 to 2.9 at the 99th percentile, and by 6.9 at most. The own puck was off by more than 0.5 in about 1%.
- What smoothing (`SmoothCorrection2D`) changes for the opponent's puck, in a later run with both copies side by side in one browser window. Each window drew 9,051 frames, about 8,000 of them with a moving puck. Each frame was compared with the final position, as it was shown and as it would have been without smoothing:

  |                                         | Host         | Client       |
  | --------------------------------------- | ------------ | ------------ |
  | Largest jump from one frame to the next | 5.9 to 1.7   | 4.8 to 1.7   |
  | The same, 99th percentile               | 1.3 to 1.0   | 1.4 to 1.0   |
  | Frames with a jump of more than 1       | 2.0 to 0.6%  | 2.1 to 1.2%  |
  | Mean distance to the true place         | 0.08 to 0.10 | 0.09 to 0.11 |

  Smoothing does not hide long frames. In another run, the main thread of both windows was blocked for 0.1, 0.2 or 0.4 seconds every 5 seconds, 18 times in all. The opponent's puck, without and with smoothing:

  | Frames                         | Largest jump, host | Largest jump, client | Jumps of more than 2.5, both | Mean distance, host | Mean distance, client |
  | ------------------------------ | ------------------ | -------------------- | ---------------------------- | ------------------- | --------------------- |
  | Before the first freeze        | 4.7 to 1.6         | 4.8 to 1.6           | 36 to 0                      | 0.07 to 0.08        | 0.08 to 0.10          |
  | Up to 0.5 s after a freeze     | 27.5 to 13.8       | 19.3 to 18.0         | 21 to 10                     | 0.34 to 0.98        | 0.20 to 0.56          |
  | The others between the freezes | 7.2 to 1.8         | 4.9 to 1.8           | 25 to 0                      | 0.07 to 0.09        | 0.09 to 0.11          |

  An earlier run on a busy Mac had jumps of 16 and 18 with smoothing. Long frames cause jumps of that size, but that run did not record its frame times.

- The results of six rounds were final 19 to 40 ms after the first guess on the host and 120 to 238 ms after it on the client, which waits for the next comparison with the host. Before, the game waited for 10 steps (167 ms) and could still be wrong.
- After a cut the client had its seat again in 1.9 seconds, 1.5 of which are the wait before the first try. The countdown of 2 seconds follows, so it could steer again after about 4.

`src/online.test.ts` plays a match at five times the speed with a delay of 45 ms, a jitter of 25 ms and 5% loss per machine. Ten copies at once passed on a busy machine. It compares the state hashes of the steps that both machines computed and that were final, at least 90% of the client's. It leaves out the steps after `session.finalStep` at the cut: the client's last input never reached the host there, so the two rightly differ.

## Gaps

Places where the engine made this game work around something, or where the documentation was not enough. Those at the top cost the most.

### Network

1. `lost` does not say whether the host ended the game or the connection failed. `lobby.ts` compares the text of the reason.
2. `readSeats` knows only the seats of a session, so a match on one device needs a mode of its own.
3. `actionsInput` also sends the pointer and the size of the canvas, which the README of `@takten/net` says are guessed wrong while the mouse moves. This game needs neither. Not measured.
4. The headless platform has no real sockets. `netPlayer.ts` connects `platform.sockets` to `WebSocket` by hand.
5. At several times real speed the relay's default limits are too low. The test raises them.

### Input and interface

6. `defaults` of `defineActions` gives each player keys of their own from the start. This game switches between one player with all keys and two who share them, so `actions.ts` still calls `unbind` at run time. Two people at one touch screen are not covered.
7. A focused `TextInput` looks ready, but keys do nothing until Enter or a click opens it. That includes one with `autoFocus`.
8. Space confirms in the interface and is a natural key for a game. Whoever still pressed it at the end of a match started the rematch without having seen the result. `hud.ts` shows the buttons 1.2 seconds later.
9. A focused button that becomes disabled passes the focus on to its neighbour. Pressing "Rematch" twice left the match, so the button only looks disabled.
10. While a `FocusScope` is open, keys that a test emits vanish without a hint, and so does `uiKey(...)`.

### Physics and rendering

11. Contact events have no impact speed, and after the physics step the velocity has already changed. `Motion` keeps the one from before.
12. `Line2D.points` are not interpolated between steps. The rope moves 60 times per second while the bodies at its ends are interpolated, and it does not follow the smoothing of a correction. The bodies hide its ends.

### Project, tools and documentation

13. There is no owner for launch options such as the relay's address. `launch.web.ts` reads the query itself.
14. The game has to choose the backends for audio, text and rendering with `platform.name === "headless"`.
15. `import.meta.env.BUILD_ID` is undefined outside a bundle, for example in `bun test`.
16. `takten dev` reloads the page whenever a file of the engine changes, and cannot be told not to.
17. `core/` and the backends have no README. `world.destroyImmediate`, `getTarget`, `eachSource`, `points.set(i, value)` and most of `App` had to be looked up in source code or typings.
18. `docs/components/Camera2D.md` says `"#rrggbb"` and `0xRRGGBB` for `clearColor`. Scenes accept only the first.

Solved since: recording a networked game (`?debug`), `onFinalEvent` for the winner, `Physics2DSettings.paused` while a player is away, `badConnection` in front of a real transport, and `SmoothCorrection2D` for corrected positions.

Solved while this was written: `createTestGame` opens the project in a test, which took 25 lines and a look into `createGameApp.ts` before. `record: false` is needed for network clients, and for `syncTest` over a whole match, which did not finish in 120 seconds with recording.
