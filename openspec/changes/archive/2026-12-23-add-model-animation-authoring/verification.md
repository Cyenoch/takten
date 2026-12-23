# Skeletal authoring, agent workflow and acceptance

Revision strings and digests in the requests are illustrative. See the [initial feasibility trials](design.md#evidence-and-alternatives) and the [measured results](#measured-results) from the implemented editor, loader and runtime.

## Agent workflow

Use the existing project catalog and edit authority. Provide `motion.inspect`, `motion.preview` and `motion.export` with matching CLI JSON inputs under `takten motion`. Register `motion.edit` as a semantic command inside ordinary `edit`. Reuse the [modeling request limits, retry and save contract](../2026-12-23-add-voxel-modeling/agent-workflow.md). Accept model queries even before a motion file exists.

### 1. Find the actual skeleton

```json
{
  "name": "motion.inspect",
  "arguments": {
    "source": "session",
    "expectedRevision": "r12",
    "model": "models/courier.voxel",
    "topic": "joints",
    "ids": ["shoulder.right", "elbow.right"],
    "fields": ["parent", "restLocal", "restWorld", "bindings", "sockets", "users"]
  }
}
```

Discovery returns the stable target path, units, available local and model-space handles, assignment counts, joint slots, motion path and input digests. Filter topics by target, time range, clip, socket, usage and layer. Include per-result coverage and a revision-bound cursor. An agent can ask for a bone ID by picking a rendered joint or resolving the owner of a voxel. A label-only query with multiple results returns the candidates.

For the following small fixture, the voxel source has a 20 × 20 × 10 grid, a bottom pivot at (10,0,5), 0.05 m cells and three geometric parts. The body spans (7,5,3) to (13,16,7), upper arm (5,11,4) to (7,15,6), forearm (5,7,4) to (7,11,6). Each box includes its minimum and excludes its maximum. The right arm is on the model's −X side. The following is the complete starting motion document, created with `motion.edit.input.create`. Omitted rest rotations and socket rotations are identity. Target pivots are absolute in model grid coordinates. Authored keys use local coordinates.

```json
{
  "version": 1,
  "model": "models/courier.voxel",
  "rig": {
    "kind": "skeleton",
    "joints": {
      "body": { "pivot": [10, 5, 5] },
      "shoulder.right": { "parent": "body", "pivot": [6, 15, 5] },
      "elbow.right": { "parent": "shoulder.right", "pivot": [6, 11, 5] }
    },
    "bindings": { "torso": "body", "upper.right": "shoulder.right", "lower.right": "elbow.right" }
  },
  "sockets": {
    "grip": { "target": "elbow.right", "translation": [0, -0.2, 0] }
  },
  "clips": {
    "swing": {
      "name": "Swing",
      "scene": "Model",
      "duration": 1,
      "tracks": [
        {
          "target": "elbow.right",
          "path": "rotation",
          "interpolation": "LINEAR",
          "keys": [
            { "time": 0, "value": [0, 0, 0, 1] },
            { "time": 0.25, "value": [-0.5, 0, 0, 0.866025404] },
            { "time": 1, "value": [0, 0, 0, 1] }
          ]
        }
      ]
    }
  }
}
```

### 2. Preview one elbow change

The caller wants the grip to clear a target at `[-0.2, 0.55, 0.2]` m. The fixture changes the elbow from −60° to −90° about its local X axis. The target is in pivot-relative model space. The parent and torso must stay still.

```json
{
  "name": "motion.preview",
  "arguments": {
    "source": "session",
    "expectedRevision": "r12",
    "commands": [
      {
        "name": "motion.edit",
        "input": {
          "file": "motions/courier.motion3d.json",
          "expectedModelDigest": "courier-a",
          "changes": [
            {
              "kind": "setKey",
              "clip": "swing",
              "target": "elbow.right",
              "path": "rotation",
              "space": "local",
              "time": 0.25,
              "value": [-0.707106781, 0, 0, 0.707106781]
            }
          ],
          "guards": {
            "unchangedTargets": ["body", "shoulder.right"],
            "contacts": [
              {
                "clip": "swing",
                "socket": "grip",
                "time": 0.25,
                "space": "model",
                "point": [-0.2, 0.55, 0.2],
                "maxDistance": 0.001
              }
            ]
          }
        }
      }
    ],
    "clip": "swing",
    "times": [0, 0.125, 0.25, 1],
    "camera": "side",
    "images": "strip"
  }
}
```

Expected grip position at contact before editing is approximately (−0.2, 0.45, 0.173205) m. After editing it is (−0.2, 0.55, 0.2) m. The start and end match. At the half-angle sample the grip is approximately (−0.2, 0.408579, 0.141421) m. Report any penetration near a bend independently of the grip condition. The contact guard alone proves only its named point and time.

### 3. Evaluate, commit and deliver

- Inspect inputs, affected local tracks, inherited changes to children, skin ownership, sockets, changed time intervals and any dependent game users. Return float32 delivered samples separately from the authored comparison. Expose source and delivered cost, seam and contact results, requested and covered times, diagnostics, candidate digest and optional aligned images. A text-only caller can request the same measurements. The strip holds one camera, scale, lighting setup and image size across the before and after frames.
- Pass the exact previewed `commands` to `edit` at `r12` with a new idempotency key. A lost reply retries the same request. A stale revision, changed model digest, missing target or guard failure rejects the batch. Read the new source and refresh the edit intent before retrying a conflict. Save all dependent files and reviewed contributors through the existing session. Export with the selected model, current revision and expected candidate digest. Return the verified GLB, game dependency list and content hash. Read the resulting selector in the placement inspector and compare the held pose with a game capture.
- For rig creation, bind, unbind, reparent, mirror, pivot edit and socket assignment, use persistent part and target IDs. Use `reach` with start, middle, end, target, pole, space, time and residual limit, or `aim` with target, axes, angular limit and time. Return solved local rotations for inspection. Recompute them from the reviewed input at commit. For take creation, copy, key selection, retime, trim, split, delete, interpolation and masking, use take ID and property. Require explicit collision resolution. Expose the operation definitions through schema discovery. Use ordinary clip, state-machine and scene commands in the same batch where dependencies cross documents. Every command reports a field path and affected target or time on failure.
- For a cross-model copy supply the source model, scene, selector, source model and motion digests, destination take ID and selected targets. Preview the mapping, omitted channels and destination samples. Repeat the checks at apply, including the absence of a motion file if either source had none. Undo the destination edit in one step.

## Sampling and quality checks

1. Resolve poses from normalized source and emitted channels over the union of key times, clip boundaries, both sides of each STEP change, requested contacts and a declared regular sample rate. Default to 60 Hz. Limit each request to 2,048 distinct samples and four rendered times. Split longer intervals with a continuation bound to inputs and sample policy. A required guard evaluates its entire stated set or fails with a work-limit error. Keep image bytes within the shared image limit. Intervals between samples remain unchecked.
2. Compare normalized rotations using `2 × acos(clamp(abs(dot(a,b)),0,1))`. Measure local translation in the source frame and reported world positions in meters. Initial delivery tolerances are 0.1 mm on representative meter-scale landmarks, 0.05° on orientations and 1e−5 on scale. Report authored and actual errors. Verify imported cubic quaternion sign handling, a near-antipodal pair and a full rotation split into multiple keys. Compare derivative discontinuities on both sides of a loop separately from endpoint position and orientation.
3. For a planted boot measure maximum horizontal world displacement from its first contact projected onto the supplied ground plane, plus maximum absolute height error. For a moving platform use the support frame. For a hand measure distance and orientation to a nominated grip. Solve a reachable wrist, an unreachable foot, a straight elbow with a collinear bend hint and an aim target at the pivot. Compare keyed and live results, residuals and restored socket positions. Report worst time, actual value, threshold and coverage. A floating hand pivot says little about the boot. Sample each named landmark. Measure interval speed and seam velocity with adjacent time samples.
4. For a segmented rig compare posed neighboring partitions at requested times. Broad-phase world bounds identify pairs. For candidate cells use separating-axis tests on transformed boxes, including edge cross products and face normals. Treat touching with zero overlap as contact. Limit the number of narrow-phase pairs, report truncated coverage and surface the first offending part IDs, time and overlap. Report an intentional allowed joint overlap separately. For imported soft skins use nominated landmarks and frame inspection. Avoid certifying continuous clearance from sampled frames.
5. Include a game-camera frame, silhouette and wireframe with and without bone overlays. Review full-resolution crops of hands, feet, weapon grip, underarm, elbow, shadows, back-facing marks and any newly exposed edges. Check legibility at actual game size and two close-ups around contact. Review keyboard access, overlay stability, pointer capture, narrow layouts, stale status, disabled controls and time display at noninteger frame rates.

## Acceptance workloads

| Public path                                            | Required evidence                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Imported [Fox](../../../../examples/spatial/README.md) | Create the head turn, edit a copy of Walk, preserve Survey, Walk and Run, compare decoded skin attributes and all unaffected samples, check two independent actors and a second camera. Verify an actual vertex moves. Reorder nodes, exercise duplicated names and replace an incompatible skeleton.                            |
| Voxel character                                        | Construct the example manually and via CLI and MCP. Verify correct slot order, rest identities and the grip coordinates. Add mirrored limbs and a moving weapon. Check packed byte weights, palette edits, trim, changed part IDs, rebind, undo and reopened motion.                                                             |
| Prop                                                   | Open a hinged box. Test a single-node rigid motion, a two-joint skin and a static export. Verify 12 versus 24 triangles, both inner sides after separation, correct bounds across poses, and rejection at 20 triangles.                                                                                                          |
| Action and replay                                      | Run Idle → Run → Swing, blend an upper-body attack with locomotion, interrupt before contact, then let another attack complete. Verify one hit, no duplicate effects, correct grip, masks, multiple wraps, reverse policy, zero-delta seeks, a held sample, restore during transition and identical step hashes headlessly.      |
| Movement                                               | Accumulate translation and yaw through a loop. Stop at a wall, traverse moving support once and restore mid-motion. Test an actor with a scaled visual child and rigid movement root. Compare requested and achieved motion.                                                                                                     |
| Agent                                                  | Run the same correction by text alone and with images. Include an ambiguous bone, a wrong side, an impossible contact, an edit racing a reimport, a lost reply, stale pagination and cancellation. Require zero silent retargets, guard bypasses or duplicate writes. Record actual attempts, time, tokens and successful tasks. |
| Packaging                                              | Build from session and disk through the installed toolchain. Test override, remote and local package access, a stale second selector, missing motion, duplicate sidecars and an interrupted generation swap. Decode a standalone GLB independently. Verify the prepared game contains only referenced runtime data.              |

**Compatible-rig fixture.** Prepare two GLB variants of the courier with matching rest hierarchies and a grip socket authored on each. Give the second outfit different geometry, a cuff below the elbow and a reordered skin joint array with correspondingly remapped joint indices and inverse binds. Copy the first character's Swing to the second. At 0.25 s compare both grips and check that the cuff follows the destination elbow. Independently sample a weighted landmark on that cuff. Deliberately retain the old slot in a negative control and verify that the landmark check detects the error even when the socket is correct. Rebuild the destination after removing the original take. Repeat with a rotated rest axis, indistinguishable elbow candidates, an extra parent and a reimport racing the copy. Require located failures and zero partial edits. Exercise the same transfer through the workspace, CLI and MCP.

## Performance gates to measure

Use the [reference host and timing protocol](../2026-12-23-add-voxel-modeling/verification.md#performance-methodology). Measure desktop and browser editing, Web and desktop gameplay, and both mini-game hosts. Record versions, display resolution, physical hardware versus simulator, frame samples and scene contents. These are proposed targets.

- Edit 24-, 64- and 128-joint rigs with 10-second and 60-second takes. Capture 200 scrubs, 100 key drags during a build and 50 alternating open and close cycles. Target p95 input-to-pose ≤ 33 ms on a 64-joint desktop rig, no modeling task blocking the UI for 50 ms and zero retained workers, listeners and instance resources after closing.
- Render 1, 16 and 64 independent 32-joint actors at up to 2,000 triangles each. Vary one and two cameras, one versus three live contributions, visibility, shadows, sockets and restoration. Sample at least 600 warmed frames per configuration. Compare direct playback with controller playback at matching poses. Report simulation, pose evaluation, animation uploads, CPU and GPU frame time when available, draw calls, submitted triangles, distinct mesh bytes and skeleton memory. Target ≤ 2 ms p95 fixed-step animation work and ≤ 16.7 ms p95 total frame time for 16 actors in one unshadowed 720p desktop view. Target ≤ 33.3 ms p95 for eight such actors on a named mobile reference device.
- Record peak and steady memory, loading cost, cold and warm compile, transferred bytes and cost per additional actor. With the same clock and live scene, a second refreshed camera must add zero duplicate pose solves. Verify stable storage after 50 replacement or disposal cycles. Retain and investigate measured misses independently of visual acceptance.

## Measured results

The December 22–23, 2026 runs used the [voxel reference host](../2026-12-23-add-voxel-modeling/verification.md#measured-results), Three 0.188.0 and the spatial project. Use the [example workflow](../../../../examples/spatial/README.md#animate-the-owl-and-fox) to reproduce the Fox strip, inspect playback and build each target. The following commands run the CPU workload and focused tests from the workspace root.

```sh
env NODE_ENV=production bun examples/spatial/bench/model.ts
bun test packages/features/animation packages/tools/media/tests/motion.test.ts packages/tools/media/tests/modelBuild.test.ts
bun test packages/tools/cli/tests/modelLayers.test.ts packages/tools/cli/tests/modelTools.test.ts examples/spatial
```

### Poses, playback and replacement

- A 30° head turn on the original Fox moved 224 of 1,728 vertices at 0.5 seconds through the compiled model and loader. The other instance, the return pose and repeated samples had zero vertex differences. Survey, Walk and Run remained selectable. Tests covered cubic trim derivatives, reordered skeletons, changed bind axes, competing copies, ambiguous labels and renaming across prefab boundaries.
- The clothed courier added volume around the elbow. With the pivot at grid Z = 5, the upper and lower arm overlapped by 0.0250 m and 0.0433 m at 0.125 and 0.25 s. Moving the pivot to Z = 6 and offsetting the grip by −0.05 m along local Z preserved its rest position. With `allowedOverlaps: []`, source and delivery checks found zero penetrations at 0, 0.125, 0.25 and 1 s. The grip moved less than 1e−15 m relative to the elbow over 17 samples. The endpoints matched. The grip's velocity changed by 1.151 m/s across the seam of this single swing.
- The second outfit added a cuff and reversed the joint array. CLI and MCP previews agreed, MCP applied the copy and the destination rebuilt after removal of the source GLB and motion document. At 0.25 s the independently weighted cuff landmark missed its reference by 9.57e−9 m. Retaining the original joint slot (2 instead of 0) in a control moved it off target by 0.18028 m. Both grip positions had zero error. In the editor, Review previewed Swing on the second outfit. After Accept copy and Save, disk readback found one Wave track targeting `elbow.right` with three keys.
- The four-joint owl's body and wings form a 72-triangle skinned mesh. Its head follows a neck socket. The game uses Watch, Flutter and Cheer. With seed 42, recording, playback and a depth-12 rollback check all ended at `7243d523` after 150 steps. Playback verified all 150 steps. An isolated build without the `ModelHold` registration reproduced the earlier `42104ecb` result. Restoring the registration restored the current hash. The current player rejected the control recording with `LAYOUT_MISMATCH` before comparing any steps. CLI and MCP layer inspection agreed with recorded simulation playback. A Rapier controller run covered root movement against a wall, a moving support, independent input, teleport, pause and rollback.
- A failed reload retained the previous instance, parts and revision. A successful one replaced the clip set and renderer together. Tests restored held poses on both sides of publication with reordered nodes and variable morph widths. Other cases covered reverse endpoints, interruption, capture capacity, cross-world targets, source release and stale conversions.
- The dev server test suspended a converted model during a new over-budget edit, a configuration reload and a plugin source reload. After each failure the previous descriptor and both resources were byte-identical. A subsequent valid edit published the next generation. The CLI also checked first-page loads after a same-content engine write and a real engine change.
- Independent local installs from two sets of 63 packages produced identical package digests. An editor and a persistent MCP client observed three configuration changes. Preview, save and restart yielded identical GLBs of 11,948 bytes for the motion fixture and 2,180 bytes for the voxel fixture. Invalid revisions, duplicate registration and missing dependencies failed before publication.

### Guarded correction

Two fresh live projects ran the [worked elbow correction](#agent-workflow) over MCP, once with text and once with a 6,465-byte PNG strip. Each scripted run made 13 requests including the negative controls and retries. The sequences took 659 and 632 ms after connection. Both returned the same candidate hash and byte-identical 5,648-byte GLBs. Token usage was unavailable. The sampled grip moved from (−0.2, 0.45, 0.173205) to (−0.2, 0.55, 0.2) m. Maximum socket error was 1.45e−9 m or less. The original pivot produced four penetration reports even though the grip passed. The clothed courier check above tests the corrected pivot separately.

Both runs rejected a left elbow on the right-only rig, an unreachable grip, a stale model digest and a stale page. Canceling a preview left the session revision intact. Discarding the accepted edit reply and resending the identical key returned the previous receipt. Both export retries matched the on-disk digest. The separate rig and transfer checks covered indistinguishable elbows and a source GLB changing after review.

### Interaction and runtime cost

The Chrome 158 editor run used a 1280 × 720 viewport at DPR 2 on a 100 Hz display. A joint drove each cube in the 24-, 64- and 128-joint rigs. Each 10- and 60-second take received 200 seeks. Input to WebGL draw submission measured 11.5–12.6 ms p95 across six cases, including 11.7 ms on both 64-joint takes. A separate 104 key drags overlapped 35 Web builds. Input to draw took 16.9 ms p95. Release through session refresh took 678.6 ms at p95, including automation round trips, waiting for the inspection status to clear and two more frames. No 50 ms editing task was observed. After 50 open and close cycles the view released its workers, listeners and instance resources. The browser heap after collection grew from 56.5 to 57.3 MiB.

In a fresh Chrome 158 session, the service took 3.51 s to announce its URL. For a selected 64-joint GLB the first Animate click reached a pose draw in 314.2 ms. Five reopens took 101.7–140.4 ms with a median of 109.9 ms. All twelve inspect and source responses succeeded. The separate 50-cycle measurement included selection and waiting for the timeline to settle. Opening the 24-, 64- and 128-joint rigs took 619, 630 and 729 ms at p95. Closing took 90, 90 and 101 ms. Sampled JS heap peaked at 90.7 MiB and backing storage returned from 85.0 to 79.6 MiB.

Electrobun 2.0.8 also ran all six rig and duration combinations in a hidden 1280 × 720 WKWebView at DPR 2. Each run discarded five seeks and measured 200 scripted ArrowRight events, ending at 6.8333 s with no clock mismatch. Time to WebGL submission in the 10- and 60-second takes was 4/4 ms at p95 for 24 joints, 5/4 ms for 64 and 4/6 ms for 128. The slowest measured seek took 11 ms. The hidden window excludes display presentation. The underlying dock's entrance animation stayed at its initial 8 px translation and zero opacity while hidden. All three animation dialogs had zero horizontal overflow.

A second desktop run sent AppKit mouse events through the editor's own window. WebKit reported trusted pointer events and capture. The window was ordered on the desktop but occluded by the lock screen. Each of six cases discarded five moves and measured 200 ruler scrubs. All 1,200 playhead readings agreed with the expected frame within 0.02 s. Input to draw submission took 6/8, 10/8 and 8/11 ms at p95 for the 10/60-second pairs at 24, 64 and 128 joints. One 64-joint sample took 71 ms, of which 10 ms preceded the listener. Repeating all six cases produced no time mismatches. Each p95 was at most 9 ms, with a single 90 ms sample on the same 64-joint take. WebKit did not provide long-task attribution.

A third 64-joint run recorded one 111 ms seek. Listener entry came 3 ms after the event timestamp. Relative to entry, bubbling finished at 1 ms, the first model draw returned at 105 ms, the post-draw microtask ran at 108 ms and a MessageChannel callback ran at 116 ms. In a separate 103 ms sample, 64 ms elapsed between listener entry and the motion panel's sampling code. Pose sampling took 1 ms and the renderer took 5 ms. No single measured WebGL call took 10 ms or more. In a control with the panel left idle for 2.6 s after opening, host polling observed a 64 ms gap around the initial press, before the measured movements. Both 200-scrub series in that control had a 9 ms p95.

Reversing the order of the rigs moved the longest delay to the first 24-joint take (87 ms). The following 64-joint takes peaked at 19 and 23 ms. With only Assets open, WebKit spent 33 ms dispatching the first pointer-over event before the press. The 111, 103, 87 and 74 ms peaks occurred in the middle of the first take, about 3.1 seconds after navigation, in both rig orders.

A further 1,200 measured scrubs tracked React's event dispatch, scheduler messages, the timeline handler and WebGL calls. All playheads matched. The 64-joint takes measured 10 and 7 ms at p95. The longest sample took 74 ms. Listener entry came 11 ms after the event timestamp. The event dispatch callback took 34 ms. A separate scheduler callback started 36 ms after listener entry and ran for 27 ms. From panel entry through renderer return took at most 23 ms across all six cases. The seek handler and pose calculation each took at most 1 ms. No instrumented callback reached 50 ms during the measured scrubs. WebKit supplied no task trace for the earlier 111 ms outlier.

To test the 50 ms task budget, the driver recorded pointer entry, independent MessageChannel callbacks and React scheduler callbacks during each 200-move series. A 102 ms seek included a single 72 ms scheduler callback. With only one injection of the test driver, pressing at 2.78 s produced a 77 ms peak at 3.17 s. Pressing Assets first at 1.51 s and starting the scrub at 2.74 s still produced a 76 ms peak at 3.16 s. With the first press at 3.76 s, the peak during movement was 12 ms. Moving over Assets alone reproduced a 34 ms dispatch delay. In the same window an empty page processed 500 moves without a 10 ms delay.

Time Profiler recorded WebKit preparing the occluded page for suspension and reclaiming script memory. The next pointer dispatch decoded cached JavaScript and compiled functions again. The editor now serves source maps separately through Bun's linked output. The entry script shrank from 60,723,556 to 12,842,783 bytes. In paired traces, 34 and 8 main-thread samples respectively included cached script decoding during the slowest seek. The editor resolved an actual stack frame to the Web variant of the project source. Chrome loaded all 12 editor scripts for the 64-joint workspace and requested zero maps during normal use. Each link returned a valid version 3 map when fetched separately.

| Linked maps, 1,200 moves per run                  | 64 joints, 10 / 60 s p95 | Slowest seek | Longest tracked callback | Largest interval between observed task entries |
| ------------------------------------------------- | -----------------------: | -----------: | -----------------------: | ---------------------------------------------: |
| First run                                         |                 7 / 9 ms |        40 ms |                    25 ms |                                          38 ms |
| Repeat                                            |                 7 / 9 ms |        46 ms |                    26 ms |                                          37 ms |
| Time Profiler                                     |                 9 / 9 ms |        54 ms |                    28 ms |                                          43 ms |
| Original editor sources with external test driver |                7 / 10 ms |        49 ms |                        — |                                          44 ms |

All 4,800 playheads matched within 0.0003 s. The profiled 54 ms seek included 16 ms before listener entry, 10 ms to scheduler entry and 28 ms in that callback. For the interval column, sort pointer entries, driver message deliveries and any recorded scheduler entries by page time and measure adjacent gaps from the first measured event through the last submitted draw. One driver channel alone saw an 80 ms gap in the repeat. The page handled another message and a pointer event during that gap. No measured scrub blocked these turns for 50 ms after the fix. The last run omitted the editor source probes and scheduler instrumentation. These figures end at draw submission in the occluded window.

All 104 key drags overlapped Web builds, spanning 29 successful builds. Each captured move produced a pose draw and each release triggered one inspection. Input to draw submission took 7 / 10 / 16 ms (median / p95 / max). From release to completed inspection with the status cleared, the figures were 311.5 / 479 / 521 ms. The first attempt reached only 32 drags before timeout as background timers were running at one-second intervals. The completed run scheduled the test driver from the host. Fifty alternating opens and closes took 370 and 13 ms at p95 respectively, including selection on open. After each close the probe found zero live pose contexts, workers or tracked listeners. None of the 50 dialogs overflowed horizontally.

The game fixture adds 28 animated children to the owl's four weighted joints. It exercises sampling and the joint palette on a 72-triangle actor. The extra joints have no independent vertex weights. The CPU run measured a first compilation of 79.23 ms and warm uncached p95 of 24.30 ms over 30 trials. The GLB used 47,380 bytes including 2,048 inverse-bind bytes and 6,896 animation bytes. One loaded mesh used 11,152 bytes. Each additional skeleton used 2,304 bytes.

The packaged game used Chrome 159, WebGL2 on Metal, 1280 × 720 at DPR 2, 120 warmup frames and 600 measured frames per run. There were 60 combinations and eight repeated controls, totaling 40,800 measured frames. The matrix included 1, 16 and 64 animated actors, direct playback, one or three controller layers, a second view and directional shadows. The table shows p95 milliseconds for 16 actors with a single unshadowed view.

| Driver       | Fixed animation | Interpolated pose | Frame CPU |   GPU | Callback interval |
| ------------ | --------------: | ----------------: | --------: | ----: | ----------------: |
| Direct       |           0.020 |                 — |     0.960 | 1.181 |            18.160 |
| One layer    |           0.280 |             0.205 |     1.360 | 1.346 |            18.100 |
| Three layers |           0.615 |             0.515 |     1.975 | 1.256 |            18.390 |

Each row submitted 18 draws and 1,155 triangles. The two controller cases sampled 496 and 1,504 channels. A second refreshed view shared the solved poses and doubled palette uploads from 36,864 to 73,728 bytes per frame. The 64-actor three-layer run took 2.080 ms of fixed animation at p95. Six restore and replay cases matched state hashes. All ten image comparisons, including matched direct and controller playback and voxel and GLB controls, produced zero differing RGB pixels across 3,686,400 pixels per pair. Repeated hide and restore checks covered 50 disposal cycles.

The initial headless run met the fixed-step target for 16 actors. Its browser timeline p95 reached 16.67 ms while actual callback spacing reached 16.715–18.48 ms, exceeding the 16.7 ms target. Two more headless runs with empty callbacks measured 16.82 and 16.80 ms at p95. Clear-only controls measured 18.23 and 18.24 ms. The three-layer actor case measured 16.805 ms. Across 5,400 frames in the nine headless controls and game runs, no browser frame timestamp gap exceeded 1.5 times the median refresh period.

The same workloads then ran in windowed Chrome on the 100 Hz display. Each row below covers 600 frames after 120 warmups. All game frames returned GPU timings, with zero GL errors or outstanding loads. The 4,200 intervals across the five game cases, empty callbacks and clear-only controls all stayed below 16.7 ms. The controls had p95 intervals of 11.89 and 11.64 ms. These measurements end at the browser callback.

| Workload                | Fixed animation p95 (ms) | Pose p95 (ms) | CPU p95 (ms) | GPU p95 (ms) | Callback median / p95 / max (ms) |
| ----------------------- | -----------------------: | ------------: | -----------: | -----------: | -------------------------------: |
| Direct, 16 actors       |                    0.035 |             — |        2.030 |        1.840 |             9.99 / 11.55 / 12.11 |
| One layer, 16 actors    |                    0.550 |         0.400 |        2.435 |        1.822 |            10.00 / 11.56 / 12.09 |
| Three layers, 16 actors |                    0.985 |         0.895 |        2.580 |        1.664 |            10.00 / 11.46 / 12.17 |
| 100 voxel props         |                        — |             — |        1.920 |        1.868 |            10.00 / 11.59 / 12.40 |
| 100 exported GLBs       |                        — |             — |        1.930 |        1.800 |            10.00 / 11.59 / 12.15 |

### GPU memory

Separate Chrome memory traces sampled each process about twice per second. The table reports effective sizes in MiB. GPU process and renderer WebGL accounting overlap. Peaks are sample maxima. The steady column gives the median of the middle samples. These runs did not contribute frame timings.

| Workload                | Samples | GPU peak | GPU steady | GPU after asset release | Renderer WebGL peak |
| ----------------------- | ------: | -------: | ---------: | ----------------------: | ------------------: |
| Three layers, 16 actors |      17 |   343.89 |     293.33 |                  230.03 |              112.51 |
| 100 voxel props         |      17 |   320.96 |     270.39 |                  215.97 |               98.45 |
| 100 exported GLBs       |      18 |   315.44 |     264.87 |                  201.91 |               84.38 |

The three-layer view owned 11,152 geometry bytes, 38,160 texture bytes and 36,864 skeleton bytes. Each prop scene used 7,240 geometry bytes including instances and 2,240 texture bytes. The difference in renderer WebGL peaks came from drawing buffers of 103,219,200 and 88,473,600 bytes. Both prop runs reported 8,704 bytes of WebGL buffers. Releasing assets cleared geometry, textures, skeletons and instances. The camera retained its 58,982,400 target bytes until teardown. After context closure all three renderer WebGL totals were zero and GPU process accounting was 12.79 MiB. The first active frames in windowed runs occurred at 162.72, 151.18 and 149.08 ms from page time origin respectively.

### Host coverage

- Web, WeChat and Douyin builds retained three models, three game clips and one state machine. The planar desktop build retained only the two PNGs. The game import graph excluded the modeling tools. The default WebKit audit measured 27–30 draws and the perch close-up used seven.
- Chrome covered editing, cancellation, undo, save followed by a second edit, remapping and a return to the selected scene entity. WebKit opened `owl.voxel` through Assets and entered Animate. The [Electrobun runs](../2026-12-23-add-voxel-modeling/verification.md#editor-hosts) stepped the 30 fps clock from 0 to 0.0333 s with ArrowRight. Ghosts, Path and Review kept the pose viewport fixed at 821 × 551 and 501 × 421 pixels. Review displayed the sampled path.
- Chrome released pointer capture while the button was still down during a transform. The provisional translation reverted to zero and saving preserved the original motion document. A scripted drag in Electrobun moved the handle to [0.0162, −0.0199, −0.0019] m in the wide window and [0.0212, −0.0260, −0.0025] m in the narrow one. Dispatching `lostpointercapture` during the drag restored [0, 0, 0], removed the draft and left the translation at zero after pointer release. This exercised the cancellation handler with synthetic input. OS-level capture in the visible macOS window remains unverified.
- A tap on stone two scored one point in WeChat DevTools (game test account, SDK 3.18.1, 844 × 390, DPR 3), Douyin DevTools (4.33.0, 852 × 393, DPR 3), Safari on an iPhone 17 Pro Max simulator (iOS 26.5) and System WebView 157 on a Pixel 10a emulator (Android 17). In WeChat the game restarted after timeout. In WebView the in-game Restart control returned the HUD to zero catches and 15 seconds. The initial WeChat run with an invalid project identity failed with code 10. The successful WeChat test package contained 19 files totaling 2,890,901 bytes.
- On the same Pixel emulator, Chrome 149 with SwiftShader returned the complete victory frame through RGB readback and zero GL errors, but its screen was black. A separate solid-color WebGL2 page also failed in all eight combinations of alpha, antialiasing and drawing-buffer preservation. A 2D canvas was visible. The WebView test used a temporary Android host and the regular Web build.
- In the regular Web build, the canvas received a WebGL loss and restoration at the same draw count. Clicking stone two after restoration scored one point. In a separate run the game spent 3.60 s in a background tab. The instanced draw counter stayed at 441 until the page became visible, then advanced to 639. Both screenshots showed one catch and 14 seconds remaining. Both runs finished with zero WebGL errors and no page exceptions.
- The 1280 × 720 hunt and 960 × 720 perch scripts captured the catch, cheer, idle, wing lift, jump and landing. Full-resolution inspection checked that the feet met the perch on landing, the head followed the neck and the lifted wings cast separate shadows. The courier strip also exposed the inner elbow at the bend.
- Eggsplode uses an animated voxel chest for elite and boss drops. Its offline bake produced four repeatable 128 × 128 PNGs, played at 15 fps by the existing sprite animator. Running the game's bake script against a clean install of the packed `@takten/media/model-bake` entry produced byte-identical files. A 245-step run and replay ended at score 542 with hash `37965540`. The comparison with the former pickup at step 83 matched `2141874008` in both builds.

### Packaged replay and subpackages

The simulation recording used seed 42 at 60 Hz and selected stones 2, 3, 2, 4, 3, 2, 3, 4, 2, 3 at 56-step intervals. The round ended with ten catches at step 557. The CLI verified all 560 recorded boundaries after the initial state and finished at `3d6051a3`. The recording and a fresh CLI recording agreed on code `a2a3b1ef3a857411`, content `2f1e374fce885594`, layout `9bd218b7` and initial state `c24c07fa`. The longer hashes in the CLI JSON receipt identify the project snapshot. Changing only Watch's left wing rotation at 1.5 s preserved the final simulation hash but produced `incompatible` on `contentHash` and exit status 1. Restoring the original file restored verification.

Separate test builds played the same recorded inputs with `ReplayPlayer` and recomputed every state hash. The test driver used its own build identity. All 560 hashes agreed across Web, WeChat, Douyin, iOS Safari, Android Chrome and Android WebView. The arm64 macOS AOT application ran at 2048 × 1152. It matched all 560 steps of the presentation-only recording with the same inputs, planar layout `ba4c1016` and final hash `8e6c6d23`.

Both mini-game hosts ran the owl through a 21,684-byte local subpackage. The remote variant delivered 11 files totaling 21,670 bytes per host, with one request per file. The files covered the owl body, head, buffers, textures, three clips, machine and roost scene. The test copies allowed a loopback HTTP server in developer tools. Their game scripts matched the generated packages byte for byte. After stopping the server and clearing the test result, each project reopened from cache and matched all 560 steps offline.

WeChat reproduced a restart failure after an interrupted first download. Its recursive file status call returned a single directory status for an empty directory and rows with `stats` for populated directories. Douyin returned rows with `stat`. The file store now reads both host contracts and reports a storage error if a file occupies the cache directory. WeChat recovered from the original empty directory. The independent follow-up ran 132 tests with 583 assertions covering both return shapes, callback errors, shared downloads, retries and release.

### Simulator performance

Each timing run used one unshadowed view, seed 1, 120 warmup frames and 600 measured frames. Each row reports p95 callback intervals in milliseconds. The eight- and sixteen-actor cases used three layers with 32 joints per actor. The 100 props shared an instanced draw. The runs compared 30 steps of state and socket transforms after restoring step 21. All matched the Web reference, with zero pending loads.

| Host                                                     | 8 actors | 16 actors | 100 props |
| -------------------------------------------------------- | -------: | --------: | --------: |
| WeChat developer tools                                   |     23.7 |      24.5 |      22.2 |
| Douyin developer tools                                   |     17.5 |      25.1 |      18.0 |
| iOS Safari, 440 × 796 at DPR 3                           |     17.0 |         — |      17.0 |
| Android Chrome, 411 × 813 at DPR 2.625, readback only    |     28.1 |         — |      40.7 |
| Android WebView 157, SwiftShader, 923 × 411 at DPR 2.625 |     41.2 |         — |      45.6 |
| Android WebView 149, SwiftShader, 923 × 411 at DPR 2.625 |     65.6 |         — |      66.6 |
| Android WebView 149, host GPU, 923 × 411 at DPR 2.625    |     22.6 |         — |      21.7 |

The workloads ended at step 690 with hashes `4fbc605f`, `6da50d34` and `acc56161` and issued 10, 18 and 3 draws respectively. Dashes indicate unmeasured combinations. WebView 157 used an 1846 × 822 buffer and the emulator's SwiftShader renderer. It missed 33.3 ms for both workloads even after the suite finished. Fixed animation for eight actors took 0.9 ms and frame CPU took 2.4 ms at p95. With the repository tests running, the callback intervals reached 95.9 and 150.3 ms. The GLB comparison appears in the [voxel results](../2026-12-23-add-voxel-modeling/verification.md#editing-and-gameplay).

A clean Pixel 10a emulator on Android 17 ran the same builds twice with WebView 149.0.7827.5 at 1846 × 822. The first boot used the Apple M5 Pro GPU. A second boot with software graphics reported SwiftShader. Only the hardware-accelerated emulator met the 33.3 ms target in both workloads. For eight actors, fixed animation took 1.8 and 2.0 ms at p95 respectively, and frame CPU took 4.7 and 5.8 ms. All six workloads including the GLB controls had zero pending loads, matching restore checks and zero WebGL errors. Both configurations reproduced all 560 Web hashes, won the round with ten catches and ended at `3d6051a3`. The physical phone budget remains unverified.

### Shared integration checks

After the voxel camera and editor source map fixes, `bun run test` passed 7,177 tests across three partitions in 467.35 seconds, with 16 skips and zero failures. The isolated workspace used the same source files as the working tree. A separate run with the macOS host library present passed two of the skipped tests, covering the native ABI and packaging of startup mode, layout and the main asset. The other skips covered PostgreSQL, Redis, RustFS and a case-sensitive filesystem. A focused run passed 159 model, CLI and media tests.

The final release build packed and verified all 63 packages. Verification covered package contents, manifests, publint, Node.js ESM, TypeScript NodeNext and Bundler consumers, three game templates, editor startup, the admin build and API export. Both projects passed `bun run check`. Regenerating the component and command references left all 129 pages identical. Strict OpenSpec validation passed all 28 items before archival. The Eggsplode checks covered the bake script, game type checking, formatting, lint and 489 outline uses.
