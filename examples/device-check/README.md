# Device Check

Testing the engine on real phones, split into two parts, on one iPhone and one Android phone each:

1. **Automated checks**: runs the engine's self-check suite and produces copyable report text at the end. About 3 minutes per run, with around 1 minute of interaction and listening. Run mobile browser, WeChat, and Douyin on each phone (6 runs total). Run WeChat first; it matters most.
2. **Splash screens**: verifies what appears when offline, when files are missing, or when startup errors occur. WeChat and Douyin only (4 runs total, about 10 minutes each). See [Splash screens](#splash-screens).

## Before you start

On your computer, run `bun install` once at the repository root, then change into this directory:

```bash
cd examples/device-check
alias takten="$PWD/../../packages/tools/cli/src/main.ts"
```

Run the remaining commands from this terminal window. Next, run `bun test` and verify it passes. If it fails, the simulation code changed without updating the expected hashes—the phone will definitely show `FAIL`, so do not proceed yet.

Re-test and rebuild after every code change: the expected hashes are bundled into the build, so results from an older build are invalid.

On the phone:

- Turn off silent mode (check the side mute switch or Action button on iPhone), raise volume above half, and disconnect Bluetooth headphones (Bluetooth adds audio latency).
- Turn off Low Power Mode, which caps frame rate to 30 fps.
- Close other apps playing audio.

## Open the check page

Steps marked **Account required** need your own account or AppID and cannot be delegated.

### iPhone Safari and Android Chrome

No account needed.

1. Computer: `takten build --target web`, then `bun serve.ts`. It prints this computer's addresses prefixed with interface names; Mac Wi-Fi is usually `en0`. If macOS asks whether to allow incoming network connections, choose **Allow**.
2. Phone: connect to the same Wi-Fi and disable rotation lock ("Portrait Orientation Lock" in iOS Control Center; enable "Auto-rotate" on Android).
3. Phone: open the `en0` address (including `http://` and port) in Safari on iPhone or Chrome on Android. You should see **Start checks** centered on a dark page. If it fails to open, try the next listed address; corporate or hotel Wi-Fi often blocks device-to-device traffic, so switch to a phone hotspot instead.
4. Phone: follow [Steps on the phone](#steps-on-the-phone).
5. Computer: press Ctrl-C after finishing both phones to stop the server.

### WeChat

1. Computer: `takten build --target wechat`. Warnings about a missing appid are normal.
2. Computer (**Account required**): sign in to WeChat DevTools, choose **Mini Game** → **Import**, select `dist/wechat` in this directory, and enter a **Mini Game** AppID you are a member of (Mini Program AppIDs do not work). Subsequent rebuilds preserve this AppID so you do not need to re-import.
3. Computer: click **Preview** in the toolbar to display a QR code.
4. Phone (**Account required**): scan the QR code with WeChat (your account must be a project member of this Mini Game). You should see a landscape dark page with **Start checks** in the center.
5. Phone: follow [Steps on the phone](#steps-on-the-phone).

To generate QR codes from the CLI instead of using DevTools, see "The first time with real accounts" in [packages/tools/release/README.md](../../packages/tools/release/README.md).

### Douyin

1. Computer: `takten build --target douyin`. Warnings about a missing appid are normal.
2. Computer (**Account required**): sign in to Douyin DevTools, choose **Mini Game** and import `dist/douyin`. Select the built-in **test account** for preview or use a Mini Game AppID you are a member of. The [test account requires a linked Douyin account](https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/dev-tools/game-debug/real-machine-adjust). If prompted, check which account you are linking before confirming.
3. Computer: click **Preview** to display a QR code.
4. Phone (**Account required**): scan the QR code with Douyin. You should see a landscape dark page with **Start checks** in the center.
5. Phone: follow [Steps on the phone](#steps-on-the-phone).

## Steps on the phone

1. **Start**: tap **Start checks**. Automated checks run first for 20 seconds to 1 minute, showing colored dots and flames and finally a lit stone floor; do not touch the screen or rotate the phone.
2. **Touch** ("Hold the screen with two fingers, then lift both together"): touch with two fingers simultaneously, then lift both together. It should advance automatically once released without tapping **Skip**.
3. **Sound**: automated audio checks run first (~10 seconds in browser, ~25 seconds in WeChat and Douyin). You will hear overlapping ambient sounds—do not touch the screen. Then answer the prompts:
   - "Tap the square several times...": tap 5+ times at varying speeds, then pick whether sound and flash happen together.
   - "Did every tap make a sound?": answer based on what you heard.
   - "Where did the two taps come from?": listen for left then right. Record the reported device path, pan method, rate and recovery with the listening result for each host. Repeat with wired stereo headphones if the speakers sound centered. The background check reports the path again after resume.
   - "When the beat changes pitch...": listen through all 4 changes (~14 seconds) before answering.
   - "You will hear 5 taps, then 5 more...": listen through all 10 taps (~10 seconds), then pick whether the second 5 echoed and whether there were crackles or static.
4. **Background and return** ("Return to the home screen..."): go to the home screen, wait 5 seconds, and return to the check page. **Do not tap the screen right after returning**; listen for the music beat (twice a second), the steady looping hum and a single extra tap. Report which layers you heard before touching the screen, then confirm the tap. If any sound was missing, listen again after answering. The report keeps the first result for each sound and records recovery after touch separately. On each mini-game host, repeat with a phone alarm scheduled while the game is away. Dismiss the alarm before returning. Copy the interruption event counts and listening result together. Zero events means the host reported no interruption during this check.
5. **Rotate the phone**: once results appear, rotate the phone to landscape and back to portrait in browsers; WeChat and Douyin lock to landscape, so rotate the phone 180 degrees (upside down). After each rotation, text should fill the screen cleanly without distortion or clipping behind notches/rounded corners, and vertical scrolling should work. Whether WeChat/Douyin rotates the canvas 180 degrees or stays fixed are both fine—just note which occurred.
6. **Copy**: after rotating, tap **Copy report** in the top-left; the button should change to **Copied**. If tapping does nothing or requires tapping offset from the button, touch coordinates after rotation are broken—record that.

Answer honestly; selecting "No sound" is still a useful result.

## What to send back

**Good result**: no red `FAIL` lines, `touch`, `simulation`, `Box2D`, and `Box2D, restored` all show `PASS`, and rotation has no issues.

Whether good or bad, send back the copied report text along with: phone model, OS version, where it ran (Safari, Chrome, WeChat, or Douyin, plus its version), and rotation behavior (the page cannot detect rotation itself).

When something goes wrong, also include:

| Situation                         | Include                                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------- |
| Any `FAIL`                        | Nothing extra; the report text explains why                                                     |
| Fails to open or stays black      | Screenshot including any dialog text; in WeChat/Douyin also capture red DevTools console errors |
| Stuck for over 1 minute           | Screenshot showing the name after `Checking:`                                                   |
| Rendering, touch, or rotation bug | Screen recording and the step number                                                            |
| "Copy report" shows failure       | Full top-to-bottom screenshots of the report                                                    |

In WeChat, copying may fail if the AppID has not declared clipboard access in its privacy guide. Exclude AppIDs, QR codes, and account names from screenshots and recordings.

## Reading the results

| Prefix | Meaning                                                                |
| ------ | ---------------------------------------------------------------------- |
| `PASS` | Matches expectation                                                    |
| `FAIL` | Does not match expectation (shown in red)                              |
| `INFO` | Measured value (neither pass nor fail, used to compare devices)        |
| `SKIP` | Not run (for example tapped **Skip**, or unsupported on this platform) |

- `simulation` and `Box2D` showing `PASS` means this phone computed the exact same state as the desktop for all compared steps. Multiplayer and replay rely on this.
- `mediump: overflows with 16 bits` is informational, not an error: this phone uses 16-bit `mediump`, so custom shaders must declare `highp`.
- The three numbers in timing lines are median, 95th percentile, and maximum in milliseconds. iPhone browsers have 1 ms timer resolution.
- `lit floor, normal maps` is the combined CPU + GPU frame time for the lit stone floor in milliseconds: `off` has no normal maps, while `1/4` and `1/2` are normal buffer scales. Outside parentheses is the median; inside are min and max. Use this to decide whether low quality settings should enable normal maps.

## Splash screens

Verifies what players see before the game's first frame appears. A script builds the three mini games; phone and computer must share the same Wi-Fi.

### Setup

On subsequent runs (e.g., on another phone), re-run the same command to keep the saved AppID. If the computer's IP address changed, click **Preview** again for a fresh QR code.

1. In this directory, run `bun startChecks.ts wechat` (or `douyin`). It lists this computer's addresses; pick the Wi-Fi one (usually `en0` on Mac) and run it again, e.g. `bun startChecks.ts wechat 192.168.1.20`.
2. Wait until it prints three folders: `1-remote`, `2-picture`, and `3-error`. **Keep this terminal window open**: the first mini game downloads files from this computer (~20 seconds).
3. Import each of those three folders into DevTools using the same AppID as above. Under **Details** → **Local Settings**, enable "Do not verify valid domain names...".
4. Click **Preview** and scan the QR code (re-click if it expires). After opening on the phone, tap `···` in the top-right → **Open Debug**, and the mini game will restart. Without debug mode enabled, the phone cannot download from this computer.

All three mini games share one AppID, so only one can live on the phone at a time: finish one before scanning the next.

Before starting steps 1, 2, 3, and 6, delete the mini game from the phone first, then scan to open and re-enable debug mode; otherwise cached files on the phone prevent re-downloading.

"Go offline" means enabling Airplane Mode and verifying Wi-Fi is also off (iPhone can keep Wi-Fi active in Airplane Mode). After "restore network", wait until the phone reconnects to the same Wi-Fi.

### Steps

| Step | Mini game   | Action                                                                                                  | Expected behavior                                                                                                                                                                                                                     |
| ---- | ----------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `1-remote`  | Open with normal network and wait ~20 seconds                                                           | Shows loading text and percentage until the game appears (a single small sprite in the center), then loading hides with no black-screen gap                                                                                           |
| 2    | `1-remote`  | Go offline while the percentage is advancing, wait a few seconds, then restore network                  | Shows offline/retrying text (note whether it truncates). After reconnecting, downloading resumes automatically without tapping anything; percentage may pause up to 20 seconds before climbing                                        |
| 3    | `1-remote`  | Same as step 2, but stay offline for 1+ minute; tap retry once the dialog appears, then restore network | Dialog shows offline status with a single retry button. Tapping it while offline returns to retrying; after reconnecting, progress resumes without resetting (may pause up to 20 seconds), and no dialog remains once inside the game |
| 4    | `2-picture` | Open and tap the continue/start-anyway button                                                           | Dialog names the missing file with retry and start-anyway buttons. Tapping start-anyway dismisses the dialog and shows an empty scene (the missing sprite)                                                                            |
| 5    | `3-error`   | Open                                                                                                    | Dialog shows startup-failure text and `test`                                                                                                                                                                                          |
| 6    | `1-remote`  | Switch WeChat or Douyin language to English, repeat step 3, then switch back                            | Text is in English; the button uses the host's own label and tapping it retries                                                                                                                                                       |

Record pass or fail for each step, attaching screenshots on failure. Also record phone model, OS version, and WeChat/Douyin version once per device.

Return to the terminal and press Ctrl-C when done to stop the server.

## Verified and unverified

Rebuilt all three targets on 2026-12-03:

- Web build ran up to "touch" in Mac Chromium 158 and macOS 27.2.1 WebKit with zero `FAIL`s and matching `simulation` and `Box2D` hashes. Rotating WebKit from portrait to landscape on the start screen kept the button centered.
- WeChat package was 2,403,830 bytes and Douyin package was 2,170,716 bytes (both under the 4 MiB main-package cap). Both booted and rendered their first frame in a mock mini-game environment that records API calls without real display or audio output.

On 2026-12-02, the web build ran end-to-end on Mac WebKit (portrait and landscape) and headless Chrome. After adding `lit floor`, WebKit portrait ran end-to-end again with zero `FAIL`s (two-finger touch and background checks were skipped on desktop); `lit floor` was also tested standalone in landscape and Chrome.

`startChecks.ts` generated the three mini games once each for WeChat and Douyin on Mac; downloaded files matched the build in ~20 seconds.

On 2026-12-23, the Douyin CLI generated a preview QR code for the sound checks with its built-in Mini Game test ID. The WeChat CLI rejected the default guest ID with `APPID_ERROR`. Phone playback, the DevTools menus and the local download-domain setting still need verification.

After modifying `src/simulation.ts` or engine simulation code, `bun test` will flag stale hashes in `src/expected.ts`.

## Recorded 2D workloads

Open the [three-frame sample](bench/room-sample.takten-frames) in **Performance → Device Frames**. It is an intentional excerpt from the first warmed desktop WebKit run of this public example on 2026-12-30, seed 7, WebGL2, 960 × 540 at DPR 2. It keeps original frames 94, 409 and 693 with all 688 replay steps. Missing ranges 95–408 and 410–692 exercise the gap display. The capture includes opaque run and revision identifiers, relative scene and texture names and measured counters. The export omits local paths, usernames, host addresses, credentials, logs and network traffic. It contains only public example inputs. The recorded revision precedes subsequent edits, so use a fresh run below for live source navigation.

Run these commands from the engine root with Bun and Node installed. All benchmark files go outside the game project so their bytes cannot change the input revision. The first two commands run in separate terminals.

```fish
bun packages/tools/cli/src/main.ts dev examples/device-check --source disk --no-server --no-services --port 3100
bun examples/device-check/bench/battle.ts http://localhost:3100 /tmp/takten-rooms device-check
bun packages/tools/cli/src/main.ts replay /tmp/takten-rooms/baseline/1.takten-repro examples/device-check --source disk --json
```

The runner uses the public Play controls and a 960 × 540 window. Seed 7 enters a room with 600 moving sprites, 40 labels, eight shadow-casting lights and emitters. After warm-up, the recorded phases are 300 battle frames, 54 transition frames and 246 restart frames. The clicks include zero-step layout submissions. The room switch is an input command in the replay. **Enter battle** and **Leave battle** exercise the same switches manually. **Start checks** also runs the 2,000-sprite case and the separate physics checks.

The production workload requires a local Eggsplode checkout with the development commands `arena-ready` and `arena-status`. Serve a second checkout on another port and append its URL to the runner command to alternate the two builds. The runner fixes the engine seed to 1, enters solo play through the lobby, checks the starting weapon and player count, then moves through D, S, A and W in 60-frame blocks. It checks kills, hits taken, input bytes and state hashes. The game maps a development seed to unsigned 32 bits and reserves zero by mapping it to 1. A resumed game uses the save's seed.

```fish
bun packages/tools/cli/src/main.ts dev ../eggsplode --source disk --no-server --no-services --port 3101
bun examples/device-check/bench/battle.ts http://localhost:3101 /tmp/takten-eggs
bun packages/tools/cli/src/main.ts replay /tmp/takten-eggs/baseline/1.takten-repro ../eggsplode --source disk --json
```

Each folder contains `summary.json`, five original `.takten-frames` files and their embedded `.takten-repro` recordings. Round −1 measures the first navigation including any initial development build. Round 0 is a warm control with capture off. Rounds 1–5 each record 600 submissions. Input time is the elapsed time at the first click, response time is the return of the click call after its requested frames. Play advances as fast as the host can render. Use normal host scheduling for phone interval qualification.

### Reconciliation across runtimes

```fish
bun build examples/device-check/bench/recovery.ts --target=node --format=esm --outfile=/tmp/takten-recovery.mjs
bun /tmp/takten-recovery.mjs > /tmp/takten-jsc.json
node /tmp/takten-recovery.mjs /tmp/takten-jsc.json > /tmp/takten-v8.json
```

Both runtimes instantiate the same Box2D binary and run the two-seat input schedule in `src/simulation.ts`. Each delay of 0, 1 or 10 steps has sixty ten-step bursts. Compare the last confirmed hash and ordered contact pairs at **every** step. The first mismatch reports the runtime, delay, platform entity, step and both records. The output includes the binary digest, corrected step counts, reconciliation time and whole-burst time in milliseconds.

### Device Frames

Open the project in the editor before starting the dev server so generated project files are included in the recording revision. Use `--source session` for an editor snapshot or `--source disk` with a saved project and no pending edits. Keep that revision open for navigation.

Use a pinned development page (`?debug&seed=7` for real-time play, `?play&debug&seed=7` for tool-driven play). Mini-game diagnostics require a dedicated output directory.

```fish
bun packages/tools/cli/src/main.ts build examples/device-check --target wechat --device-frames --out /tmp/takten-wechat-dev
bun packages/tools/cli/src/main.ts build examples/device-check --target douyin --device-frames --out /tmp/takten-douyin-dev
```

Call `engineDevice.attach("battle")` in the device console. Mark phase boundaries with `engineDevice.phase("transition")` and `engineDevice.phase("restart")`. Save the string from `engineDevice.stop()` as a UTF-8 `.takten-frames` file and open it in **Performance → Device Frames → Open trace**. The last finished string remains in `engineDevice.export()` after disconnection. A timeline seek ends capture. A corrected prediction retains its observed costs and loses its exact replay link. A matching project revision, code, content and layout are required to follow a recorded actor into Play. Presentation actors stay identified by World and generation on the original frame.

For a remote handoff, supply a fresh, random 32–128 character URL-safe pairing token through `TAKTEN_FRAME_PAIR` and set `TAKTEN_FRAME_EDITOR` to the local editor's HTTP origin including its port before starting the dev server. On the editor machine, enter the dev server's loopback WebSocket origin and the token in **Device Frames**, then choose **Attach**. Within 120 seconds call `engineDevice.pair(origin, token)` on the device, using the device-reachable WebSocket origin. Web clients must share the dev server's origin. Native socket clients may omit Origin. **Stop and read** transfers one completed capture. **Detach**, expiry and either socket closing end the single-use pairing. A fresh server session and token are required for a new pair.

Trace v1 caps a window at 600 frames, 30 seconds and 8 MiB including replay. The transport queues at most two messages and 8 MiB per peer. Each row keeps up to 64 passes, splits and uploads each. Missing frame IDs and unattributed uploads stay visible. Replay requires a continuous recording from step zero within 72,000 steps and 2 MiB. Pending GPU results have at most 250 ms after the final frame and must match renderer submission, generation and timeline. Explicit stop finalizes immediately. Only valid timings enter GPU quantiles.

### Phone qualification

Start a fresh pinned run for **20 rooms · 10 min**. Each room lasts at least 30 seconds. Suspend and return once in each room, then tap once. Disconnect and restore the network during the run. Save the report and `engineDevice.reproduction()` immediately after completion. Check the screen, audio and input on each return. The mixer state and one stopped voice are recorded separately from what the listener heard. The host must provide heap samples for the memory gate.

Use `decodeDeviceTrace` from `@takten/build/reproduction` on each trace and `gameplayIdentity` from `@takten/build` on the pinned reference. Supply `GameplayEvidence` to `qualifyGameplay(candidate, baseline)` with the matching target audit, full soak reproduction JSON, per-transition steps and hashes, hardware, OS, runtime, thermal range, build mode, physics identity and first input observations. The result retains the raw runs, per-phase nearest-rank P50/P95/P99, median and range across runs, missing observations, incomparable keys and per-metric verdicts. Budget v1 uses 16.7/33.4 ms at 60 Hz or 33.4/66.7 ms at 30 Hz for P95/P99. Startup, acknowledged input, peak JS heap and correction P95 may grow by 10% over the baseline. Each host and device class is assessed independently. A build, an emulator or a missing reading leaves physical qualification open.
