# Lampwright

A sample action game seen from above. A lamplighter carries a flame into two dark rooms and lights the cold lamps there. The flame is also their health. Moths attack it in groups, and Snuffers slam the floor, which puts lamps out again. All lamps of the cellar open the gate to the glasshouse, and all lamps there bring the dawn.

It shows how these parts of the engine fit together:

- rooms and prefabs as documents, with a switch between scenes (`scenes/`, `prefabs/`, `src/rooms.ts`)
- only the first room loads before the game starts, and the second one during play (`src/preload.ts`)
- tile maps that collide, carry the navigation mesh and throw shadows (`assets/*.tilemap.json`)
- moths that take turns as a squad, and Snuffers with a behaviour tree (`assets/*.tree.json`, `src/foes.ts`)
- characters with a state machine for their animations (`assets/*.machine.json`)
- hits with squash, flash, particles, sound, a short freeze, camera shake and rumble (`src/combat.ts`, `src/feel.ts`)
- keyboard, mouse, touch and gamepad, and menus for all of them (`src/setup.ts`, `src/ui.ts`)
- settings and progress in a save, texts in English and Chinese (`src/saves.ts`, `src/messages.ts`)
- tests of a whole run, its replay and rollback (`src/lampwright.test.ts`)

`scripts/art.ts` draws all pictures and `scripts/sounds.ts` synthesizes all sounds.

## Run it

From the root of the repository:

```bash
bun packages/tools/cli/src/main.ts dev examples/lampwright
bun test examples/lampwright
```

|          | Move           | Strike                    | Dash                              | Pause       |
| -------- | -------------- | ------------------------- | --------------------------------- | ----------- |
| Keyboard | WASD or arrows | Space or J                | left Shift or K                   | Escape or P |
| Mouse    |                | left button               | right button                      |             |
| Touch    | left half      | large button              | small button                      | top right   |
| Gamepad  | left stick     | lower or left face button | right face button, right shoulder | Start       |

Striking a cold lamp lights it. One whose light is enabled in the scene burns from the start.

The editor's play button and `--scene` of the CLI start a run in that room, without the title (`scene` in `src/main.ts`).

The clip of the strike says when it hits, with events at two of its keys (`assets/hero-strike.clip.json`), so a retimed clip moves the hit. The times of the foes' attacks are in code (`src/foes.ts`), and their clips were made to match by hand.

Lighting a lamp emits a gameplay noise at its pedestal. The navigation mesh carves out each pedestal, so propagation starts at its nearest walkable edge and pays the approach distance. The room shares eight sight rays and 128 hearing expansions per step. Moths can wake on later steps and remember the original lamp position even with the master bus muted.

A Snuffer sees only what is in front of it, so it can be passed behind its back, though it hears a lamp being lit. While it winds up a slam, the ground the slam reaches is a costly area of the navigation (`DANGER` in `src/setup.ts`), so moths go around it unless there is no other way.

## Tested and measured

- A bot (`src/testing/bot.ts`) plays from the title to the last lamp through the keys, in about 50 seconds of game time. The recording gives the same state after every step, and so does a rollback of 3 steps at every step, the switch of rooms included.
- Whole runs recorded in Chrome (3,113 steps) and in another Chromium browser (4,194 steps, with the current rules) replay in Bun without a divergence.
- Builds for the web, WeChat and Douyin pass their size checks with 2.6 MB each. The only warning is that there is no appid.

Times of a whole run by the bot in a release build, in Chrome 158 on one Mac, at 1280 x 720 and a pixel ratio of 2. `src/run.bench.ts` says how to repeat it. Some packages of the engine have changed since.

|                                        | CPU as it is                 | CPU slowed down 4 times      |
| -------------------------------------- | ---------------------------- | ---------------------------- |
| Work per frame: median, p95, p99, max  | 1.2, 1.8, 2.2, 59 ms         | 5.0, 7.8, 9.6, 238 ms        |
| Of that, a step: median, p95, p99, max | 0.5, 0.7, 0.9, 54 ms         | 2.1, 3.3, 4.4, 216 ms        |
| Draw calls: median, max                | 22, 26                       | 22, 26                       |
| Fullest moment, with 6 foes            | 45 objects, 23 draws, 2.2 ms | 44 objects, 23 draws, 9.5 ms |

- Until the first frame, a release loads 57 files with 2,357 kB, of which 1,692 kB are code. With both rooms it would be 64 files with 2,403 kB.
- The longest step is the switch of rooms. The table is from before its navigation mesh was baked by the build, see the first gap.
- The first 60 frames are not in the table. The longest of them took 71 ms, and 290 ms with the slower CPU. The first load in a fresh browser had one of 734 ms; nobody has looked into it.
- The last run, with the engine as of 2 December 2026, was in another Chromium browser, in a window of 2364 x 1158, while other programs kept the Mac busy. Work per frame: median 1.9, p99 2.9, max 65 ms. Of that, a step: 1.2, 1.8, 58 ms. Draw calls: 22, at most 26. Whether the engine itself has become slower since the table is not known.

Not tried: a phone, a real gamepad, and any client of WeChat or Douyin. Nothing was uploaded. Touch was only tried with made-up events in desktop Chrome, and not striking while the stick is held. Only scripts have played it, no person yet.

## Gaps

Places where something was missing, hard to find or surprising, or where the source code of the engine had to be read. Those at the top cost the most.

### Rooms and loading

1. The step that switches rooms is still the longest. In a Chromium browser on a busy Mac it took 15 and 17 ms (15.5 and 15.1 ms in a second measurement), and 38 and 43 ms without the navigation mesh that the build bakes (`plugins` in `takten.json`). The game has to load that file by hand (`src/preload.ts`), and `createTestGame` does not serve it. Neither number was measured on a phone.
2. A step cannot wait for files, so the game has to know before every step that could enter a room. `src/preload.ts` holds the time from the press of a button, and from the opening of the gate, until `prepareScene` is done. Without a network it says so, and offers to try again once the engine has given up; `src/preload.ts` has to put that together from the rejected `prepareScene` and `Assets.failures()`, which lists the files of the whole game. A map that is missing on the server ends the game with an error.

### Characters and rendering

3. Lights add up until the floor is white, where a lantern comes near a lamp or at dawn. There is no setting for the whole picture, so every light was turned down by hand.
4. A layer with `sort` also has to say `space`, although every other layer may leave it out.

### Project, tools and documentation

5. `takten new` makes no `package.json` for a project inside this workspace, which needs one for the typecheck of the repository. That typecheck does not know `@project/documents` either; `types/project.d.ts` declares it again.
6. A release has no hook for measuring, so `src/run.bench.ts` is an entry of its own.
7. `takten screenshot` cannot show a step of a recording. Pictures from the middle of a game need a script in a browser.
8. `takten dev` reloads the page when any file of the engine changes, which loses a recording that is still running.
9. `createTestGame` has no short way to replay a recording, to run `syncTest` with recorded input, to press a key for one frame, or to wait until a save is written. `src/lampwright.test.ts` does all four by hand; for the second, the name of the hook `input.sample` had to be found in the source.

Solved while this was written: compiled files such as state machines can be used in tests (`createTestGame`), `createGameApp` waits for the assets of the first scene, direction keys that are still held when a menu closes reach the game, buttons with an `action` can be reached with arrow keys and gamepad inside a menu, `activeDevice` follows what the player does in menus, `pointer.world()` aims with the mouse in the simulation, players can have bindings of their own from the start, `Senses` can look somewhere else than along the rotation of its transform, buttons on a phone are large enough for a finger whatever the `scale`, `label` follows a change of language, a box can let touches through without its content doing the same, the parameters of state machines have types, effects and clips that only code plays are loaded before the first step, and `takten apply` and MCP can rename a file together with its references.
