# Sunshift

Deliver a flare to the harbor beacon. The clock starts with your first move or jump. Falling in the water brings the courier back to the pier. Losing the crate resets the harbor.

From the repository root, start the game with the web client alone. The project's server entry is a command-line replay verifier.

```fish
bun run takten dev examples/physics3d --no-server
```

| Action  | Keyboard       | Gamepad    | Touch                 |
| ------- | -------------- | ---------- | --------------------- |
| Move    | WASD or arrows | Left stick | Lower-left stick      |
| Jump    | Space          | A          | Jump                  |
| Fire    | F              | X          | Fire                  |
| Restart | R              | Start      | Restart or Play again |

Press **P** to dispatch 32 maintenance workers on the upper quay. Their motor-driven capsules follow two circuits around the delivery lane. Inspect the `patrol` map in the editor to see the upper and lower surfaces. The one-way `lift` opens when loading ends. Record the same crossing with the crew using `bun examples/physics3d/scripts/record.ts --patrol`. This writes `.takten/sunshift-patrol.replay`. Add `--clients` to embed that run in both mini-game qualification builds. For desktop capture set `SUNSHIFT_PATROL=1` alongside `SUNSHIFT_REPLAY=examples/physics3d/.takten/sunshift-patrol.replay` in the screenshot command below.

1. Push straight up until the crate covers the pressure pad. Let the gate swing open.
2. Walk right through the gate and up the ramp. Step fully onto the lift. You can keep holding right against the tower as the lift rises.
3. At the top, jump right onto the roof. Release the stick when you land.
4. Fire once from the roof. The flare aims at the beacon automatically. The timer stops on impact.

## How the level works

The fixed gangway uses [a rigid GLB proxy](collision/gangway.collision.json) with four vertices and two triangles. Its 72 bytes of physical arrays enter the [shared catalog](src/geometry.ts). The scene adds the 0.5 m body translation. See [collision authoring](../../packages/tools/media/README.md#taktenmediacollision) for selection, proxy choices and review.

Open [harbor.scene](scenes/harbor.scene) in the editor. The scene owns the bodies, colliders, character controller and the revolute joint linking the gate to its support. [Authoring](src/authoring.ts) and [simulation setup](src/setup.ts) share the same [baked collision catalog](src/geometry.ts). The gangway rises 0.8 m.

[Rules](src/rules.ts) read the active crate and plate sensor pair to power the hinge motor. The character's support body controls boarding and rooftop access. The kinematic deck carries the courier up to 3.2 m, leaving a jump to the 4 m roof. A 96 m/s dynamic sphere uses continuous collision detection against an 8 cm target. A contact event with the beacon completes the delivery.

The game uses `@takten/physics3d` with `@takten/physics3d-rapier`, two subdivisions per 60 Hz step and gravity of −18 m/s² on Y. Web and mini games use the spatial renderer with sampled poses in the presentation world. Native uses a top-down harbor map. The headless verifier shares the scene, inputs and simulation setup through `@takten/build/runtime`. The test suite uses `@takten/net` for a spectator joining during contact.

The lift motor follows the deck and the courier listens at head height. The closed gate reduces the motor to a quarter of its distance gain. Opening the gate clears the line to the lift. Hitting the beacon emits a single positioned chime. The route test compares the motor position, obstruction, playback and state hashes with and without presentation, then restores the pre-shot snapshot and crosses the impact again.

## Reproduce a delivery

Run these commands from the repository root after installing the workspace. Record again after changing the game or engine. The replay CLI checks both code and content identity.

```fish
bun test examples/physics3d
bun examples/physics3d/scripts/record.ts
bun examples/physics3d/scripts/record.ts --stress
for name in sunshift stress
    bun run takten replay examples/physics3d/.takten/$name.replay examples/physics3d --source disk --json
end
```

[The route](scripts/route.ts) sends key transitions through the input plugin with seed 42 at 1280 × 720. In simulation steps, wait 40, hold W for 50, wait 35, hold D for 132, wait 90, hold D and Space for 37, wait 22, hold F for 22 and wait 4. Stress mode delivers 25 times in one session with a restart input between runs. Recording fails if any round ends with the beacon dark.

[Gameplay tests](src/sunshift.test.ts) check the first committed ray, falling crate, displayed pose, landing contact, closed gate, water recovery and each leg of the route. They also exercise gamepad and two-pointer touch input. At step 125 the crate rests on the pad. The tests pause, single-step, seek and restore during contact, compare ordered events and hashes with and without presentation at different frame cadences, and join a spectator over an in-memory network. A recorded landscape input stream also plays back in a portrait app.

Press **C** at the lift gate to switch to the courier's protected perspective rig. Drag with the primary mouse button to orbit and scroll to adjust distance. Press **C** again for the wide orthographic route. These controls only change the local picture.

### Server and browser verification

```fish
bun run takten build examples/physics3d --target server --source disk
bun run takten build examples/physics3d --target server --source disk --aot --out examples/physics3d/dist/aot
bun build --compile --aot --trim --no-compile-function-source --outfile examples/physics3d/.takten/trimmed examples/physics3d/src/server/main.ts
for name in sunshift stress
    set recording examples/physics3d/.takten/$name.replay
    bun examples/physics3d/dist/server/server.js $recording
    examples/physics3d/dist/aot/server $recording
    examples/physics3d/.takten/trimmed $recording
end
```

[The server](src/server/main.ts) checks the input layout, starting state and step hashes, stops at the first divergence and prints the final phase and an event digest. Compare that output with the recorder. [The digest](scripts/events.ts) hashes newline-separated JSON tuples of step, event name and payload in delivery order for contact begin/end and sensor enter/exit.

Run the shared binary recording in Chrome through the repository's web replay host, then capture the route in the desktop WebView.

```fish
bun -e '
import { openPlayHost } from "./packages/tools/build/src/playHost"
import { replayWeb } from "./packages/tools/build/src/webReplay"
import { Effect } from "effect"
const dir = "examples/physics3d"
const bytes = await Bun.file(dir + "/.takten/sunshift.replay").bytes()
const run = Effect.flatMap(openPlayHost(dir), host => replayWeb(host, bytes))
console.log(await Effect.runPromise(Effect.scoped(run)))'
SUNSHIFT_REPLAY=examples/physics3d/.takten/sunshift.replay bun run takten screenshot examples/physics3d/scripts/screens.ts examples/physics3d --source disk --size 1280x720 --seed 42 --out-dir examples/physics3d/.takten
bun examples/physics3d/scripts/record.ts --portrait
SUNSHIFT_REPLAY=examples/physics3d/.takten/sunshift-portrait.replay bun run takten screenshot examples/physics3d/scripts/screens.ts examples/physics3d --source disk --size 390x844 --seed 42 --out-dir examples/physics3d/.takten/portrait
```

[The screenshot scenario](scripts/screens.ts) samples live key input, checks every step against the recording, captures the pier, gate, lift, roof and lit beacon, then clicks **Play again**. Live input includes viewport dimensions, so the two screenshot runs use matching recordings.

### Mini-game qualification

From the workspace root, record the route and build two self-playing clients.

```fish
bun examples/physics3d/scripts/record.ts --patrol --clients
```

The command builds a temporary project with the same scene, game entry and package configuration. It embeds the recording and its ordered contact and sensor events in the [verification entry](scripts/device.ts). Import the corresponding directory under `examples/physics3d/.takten/qualification/` into the client tools. Supply app IDs through `TAKTEN_WECHAT_APPID` and `TAKTEN_DOUYIN_APPID` or the corresponding `targets.wechat.appid` and `targets.douyin.appid` fields in `takten.json`.

The host drives the game loop. Each completed step checks the solver step, World hash and ordered events. Inspect `globalThis.sunshiftReport` in the client debugger. A failure records the first divergent step and a diagnostic message. A successful delivery reports `status: "verified"`, the target, build ID, first collider pair and three checkpoints. Each `elapsedMs` measures from game configuration through the completed step, including physics package loading, WASM instantiation and first draw. Host launch and download of the main game precede this interval. The landscape patrol recording on December 23, 2026 produced these cumulative results.

| Step | Event             | State hash | Events | Event digest |
| ---: | ----------------- | ---------: | -----: | -----------: |
|    1 | Crew dispatched   | 1100764868 |     34 |   1176251613 |
|   26 | Crate lands       | 4164788948 |     36 |   3440105008 |
|  432 | Delivery complete | 2691785815 |    102 |   3771700141 |

Check a cold launch and a warm launch on each client. Record OS, client and tool versions, time to first collision and the checkpoints. If startup fails before the first step, check the `physics` entry in `game.json`, the local file under `subpackages/physics/wasm/` and the platform error for the download or WASM instantiation. See the [deployment guide](../../packages/backends/physics3d-rapier/README.md#deployment).

## Measured results

The December 23, 2026 run used macOS on arm64, Bun 1.5.0, seed 42 and deterministic Rapier 3D 0.21.0. The replay CLI, Bun server, compiled AOT server and trimmed AOT server verified every step of each recording. Each server also produced the event counts and digests below.

| Recording        |  Steps | Final phase | State hash | Events | Event digest |
| ---------------- | -----: | ----------- | ---------: | -----: | -----------: |
| Landscape        |    432 | lit         | 2664430402 |     18 |   1047573620 |
| Portrait         |    432 | lit         |  477199757 |     18 |   1047573620 |
| Landscape patrol |    432 | lit         | 2691785815 |    102 |   3771700141 |
| Landscape stress | 10,800 | lit         | 1568167520 |    594 |   3489066897 |

Chrome, the macOS WebKit WebView and both simulated mini-game hosts matched the patrol recording. The WebView captured five checkpoints and completed **Play again**. To capture a patrol, set `SUNSHIFT_PATROL=1` and use `sunshift-patrol.replay` in the screenshot command. All 32 workers were walking at delivery and each had travelled between 4.589 and 5.238 m horizontally.

### Build outputs

```fish
for target in web wechat douyin native
    bun run takten build examples/physics3d --target $target --source disk
end
```

| Target             | Files | Total bytes | Main package bytes | Physics subpackage bytes |
| ------------------ | ----: | ----------: | -----------------: | -----------------------: |
| Web                |    21 |   6,320,741 |                  — |                        — |
| WeChat             |     8 |   6,244,726 |          3,138,819 |                3,105,907 |
| Douyin             |     8 |   3,987,410 |          3,137,776 |                  849,634 |
| Native AOT         |    11 |  86,031,411 |                  — |                        — |
| Server JIT         |     3 |   5,387,128 |                  — |                        — |
| Server AOT         |     2 |  95,938,252 |                  — |                        — |
| Trimmed server AOT |     1 |  86,063,842 |                  — |                        — |

[The subpackage configuration](takten.json) places a single WASM module under `subpackages/physics/` on each mini-game target. WeChat shipped 3,105,893 raw bytes. Douyin shipped 849,620 Brotli-compressed bytes. Both decoded modules passed local `WebAssembly.validate` with SHA-256 `4e9890fd2df60072f9db06a33e4030221249c1b3687b722b2388c21f09e97551`.

The native build used a prebuilt macOS host library and passed `codesign --verify --deep --strict`. Mini-game builds warned about missing app IDs and ES2018 `import.meta`. AOT reported a dynamic `require` in fflate and trimming retained dynamically accessed APIs.

The mini-game tests simulated host callbacks and WebGL. Touch and gamepad tests injected platform events. Open checks include physical controllers, startup in the WeChat and Douyin IDEs and clients, iOS WASM instantiation, and first collision and replay on devices.
