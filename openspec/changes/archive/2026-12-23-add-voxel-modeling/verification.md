# Voxel acceptance and performance plan

The fixture oracles and budgets below define the acceptance plan. [Measured results](#measured-results) record what ran, where it ran and which checks remain open.

## Geometry oracles

Compare the final decoded GLB against an independent small-grid reference that enumerates signed faces directly. For each axis plane rasterize its triangles at face centers with a consistent half-open shared-edge rule. Also compare oriented area, edge partitions, triangle intersections, bounds and vertices. Sampling centers alone misses a thin crack. Decode the PNG independently and sample the UV of every expected center. Check six orientations with an asymmetric pattern, gutters, chart reuse and the selected glTF sampler.

| Fixture                                                          | Required result                                                                                                                                                                                                                    |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Empty, one cell, two face neighbors, diagonal pair               | Editable empty state, then 12, 12 and 24 triangles respectively. A diagonal touch has zero support area. Exercise zero direction rays, edge and corner ties, inside picks and a clipped layer.                                     |
| 12 × 10 × 6 painted head                                         | 720 solids, 504 unit faces, 12 triangles. Preserve all colors through the [worked correction](agent-workflow.md). The guarded move changes four colors and zero occupied positions.                                                |
| 32³ uniform cube and checker-painted cube                        | 32,768 solids, 6,144 unit faces, six rectangles, twelve triangles each. Crossing a 16-cell edit boundary has zero effect on final count. Share repeated charts by bytes.                                                           |
| 5³ one-cell shell, tunnel, thin wall and arch                    | A closed shell has 98 solids, 204 exposed faces and 24 triangles. Opening it changes the exterior flood. Protect thin walls, handle gaps and contact counts. Check the interior in a slice.                                        |
| Stepped wedge, T-junction, reversed scans, long collinear border | Preserve all shared edge vertices, outward winding and positive area. Verify a split polygon contributes `2 + inserted boundary vertices`. Inspect a grazing-angle frame for gaps.                                                 |
| Notched 8³ cube                                                  | Filling one optional corner changes 1/512 of the union and at most one depth cell. Exact delivery under 12 triangles fails. Fitting at 12 succeeds only with matching gates. Protect the notch and repeat.                         |
| Many fragments, 128³ occupancy checkerboard, oversized repeat    | Stop at a bounded stage before allocating the naïve surface. Report the limiting resource and keep earlier output and selection. Generate the alternating pattern with four parity classes of repeated points.                     |
| Long history and edits across a boundary                         | Compare incremental grids and exposed faces with full cold evaluation after each step, including lock changes, hiding, parent moves, merge, stamp, undo, redo, cancellation and a competing revision.                              |
| Lantern, gate and courier                                        | Use the [recipes](modeling.md). Inspect silhouette, thickness, floating islands, clearance, contrast, back and underside. For animation use [joint and motion tests](../2026-12-23-add-model-animation-authoring/verification.md). |

Enumerate all 256 occupancies of a 2³ grid. Add seeded odd and even dimensions, asymmetric colors and competing owners. Verify the 16-bit index boundary and byte ceilings from independently parsed buffers, chart reuse with equal-valued distinct IDs, a one-byte budget miss, a lower bound below twelve, an odd ceiling, a nonmonotone search and every failure after a good export. Compare fixed-input bytes on repeated pinned-host runs. Cross-host comparisons check normalized pixels, geometry and selected alternatives. Record codec differences.

## Performance methodology

Use a documented Apple M5 Pro desktop as the initial reference with pinned project versions, 1,280 × 720 viewport, DPR 2 and WebGL2. Record OS, browser or webview, power mode, CPU and GPU, display refresh, worker count and build mode. Test at least the desktop webview and a supported browser separately. Report cold process and cache-hit times separately. Warm up five times, take at least 30 completed builds per workload and 200 strokes including rapid input with overlapping jobs. Report median, p95, maximum, sample count, errors and cancellations. Time the actual requests including encoding, transfer and validation.

| Workload                                                                                   | Initial target on the reference desktop                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An unrelated 2D project                                                                    | Zero voxel workers, model view chunks and game-side voxel dependencies loaded. Compare startup trace and transferred bytes to the prior build.                                                                                                                                                                                         |
| Typical 32³ prop and detailed 64³ lantern, up to 500 operations and 10,000 final triangles | Pointer to next visible stroke p95 ≤ 33 ms. Release to updated editable surface p95 ≤ 50 ms. Zero modeling tasks blocking the UI thread for 50 ms or longer.                                                                                                                                                                           |
| Exact full compilation, warm process with changed content                                  | p95 ≤ 150 ms at 32³, ≤ 400 ms at 64³ and ≤ 1.5 s at 128³ for the solid, shell and repeated-paint workloads. Cached 64³ result p95 ≤ 75 ms in the same process.                                                                                                                                                                         |
| Deterministic fitting, 64³ detailed prop                                                   | Complete the bounded search p95 ≤ 2 s. A replacement request must become current immediately and superseded CPU work must yield or stop within 100 ms.                                                                                                                                                                                 |
| 128³ near-limit and rejected workloads                                                     | Track isolated worker peak including scratch, retained meshes, buffers and codec allocations. Target ≤ 256 MiB incremental peak for the accepted reference models. Reject oversized candidates before unbounded allocation. After 50 open, export, cancel and close cycles, zero live workers and GPU resources owned by closed views. |
| CLI and MCP                                                                                | Report cold start, first response, warm inspect, preview without images, PNG sheet and full export separately. Warm summary p95 ≤ 100 ms at 64³. Page, image and work limits apply to unsuccessful requests too.                                                                                                                       |

Record time in validation, replay, live mesh, surface sweeps, seam splitting, atlas, encoder, validator and image projection. For 128³ test thin slices and fragmented paint separately from solid cubes. Compare cold versus incremental work at equal output. Include main thread, worker, host process and GPU estimates separately. Avoid treating JS heap alone as total memory. Report missed targets with traces and resolve them or revise the target with evidence before acceptance. Keep environment-sensitive benchmarks out of ordinary unit-test timeouts.

## Actual game cost

1. Exercise the spatial example through the installed editor, CLI check, rendered screenshot, rendered audit and packaged game. Keep the existing default budget check. Add an isolated scenario for the new props. Compare the same asset authored as a voxel model and supplied as its exported GLB at the same transform. Compare one, 100 and 500 visible rigid copies with one camera, a portrait refresh and shadows. Log submitted draws, instances, visible triangles per pass, decoded resources, upload bytes, cold load, p50/p95 frame times and peak memory.
2. Match direct GLB draw and residency accounting for equal data. Require shared immutable resources and effective batching for compatible copies. For the reference 100-prop scene with a single view and shadows off, target p95 frame time ≤ 16.7 ms on the desktop and ≤ 33.3 ms on a named mobile reference device. Sample at least 600 warmed frames. Investigate a repeatable regression above 5% against the GLB control. Preserve the seed, camera, density and resolution through comparisons.
3. Build Web, WeChat, Douyin and desktop. Check local and remote subpackage closure, file suffixes, texture orientation, hit tests, loss and recovery and suspension. Inspect a package with spatial rendering disabled. Record target versions, simulator runs and hardware runs separately. Label unavailable evidence. A simulated host cannot establish phone frame time.
4. Check a real author-to-game use in Eggsplode through its 2D pipeline. Derive a suitable prop image from an approved voxel source, integrate it via ordinary image assets, compare it in the existing game view and remove superseded asset-specific workarounds. Preserve gameplay and score replay. The spatial example proves runtime 3D delivery.

## Agent and artist acceptance

Use the same briefs, project state, model version, inference settings, tool-call budget, time budget and random seeds for three conditions. Compare full-document edits with ordinary screenshots, semantic tools with text alone and semantic tools with image feedback. Keep the standard project commands available in each condition. Start each run in a fresh project copy. Include failures and timeouts. Freeze the evaluation set before tuning.

- Ten briefs cover blank creation, asymmetric silhouette matching, the left eye, a suspended handle, a clearance, stamping a fence, a local recolor with shared swatches, a constrained reduction, an impossible budget and recovery from a competing edit. Repeat each three times per condition. Give every brief explicit geometry, permitted change, reference views and cost checks. A correct refusal with evidence passes an impossible task.
- Measure end-to-end task passes, calls to first valid preview, retries, total input and output tokens, image bytes, elapsed time, illegal writes, lost edits, disconnected parts, incorrect colors and budget misses. Score final artifacts with independent readback. Require zero unauthorized changes, silent loss or over-budget successes. Target at least 27 of 30 successful tool-assisted runs with images, and a median of at most six modeling calls for a local correction. Publish counts by task and condition.
- Present randomized, unlabeled pairs at game size and full size to at least three reviewers. Ask which better matches the brief for silhouette, focal detail and palette, allow ties and record reasons for disagreement. Report each dimension separately from hard validity. A side-by-side review and a playable scene are required before claiming visual quality.
- Observe a first-time artist build and revise the lamp, save, reopen, undo a shared edit and place the result. Inspect full-resolution windows and crops at narrow and wide sizes with keyboard and pointer. Check overflow, focus, hover, stale status, dialogs, disabled controls and color-independent indicators. Require a stable viewport through transient states.

[Spatial entry points and default audit](../../../../examples/spatial/README.md) · [Runtime model requirements](../../../specs/system-3d-rendering/spec.md) · [Command and session requirements](../../../specs/module-cli-mcp/spec.md)

## Measured results

The December 22–23, 2026 runs used a development tree based on `b1ce77b5`, an 18-core Apple M5 Pro with 20 GPU cores and 64 GiB of memory, macOS 27.2.1 on AC power in automatic mode, Bun 1.5.0, Effect 4.2.0, sharp 0.35.6 and glTF Transform 4.5.1. The timings below are nearest-rank p95. Run these from the workspace root.

```sh
bun test packages/tools/voxel packages/tools/media/tests packages/tools/cli/tests/modelTools.test.ts
bun packages/tools/media/bench/voxel.ts
bun packages/tools/media/bench/voxel.ts cancel64 50
bun packages/tools/media/bench/voxel.ts tools64 30
```

### Geometry and delivery

Both sweep directions covered all 256 occupancies of a 2³ grid. Tests exercised signed faces, seam partitions, texture sampling, closed cavities, through holes, the reserved index value and early rejection of the alternating 128³ input. The [painted head](../../../../examples/spatial/README.md#edit-one-eye) kept 720 occupied cells, 504 exposed cell faces and 12 triangles after the four-cell eye correction. The moving pair needed 24 triangles, including its contact faces, and failed the 20-triangle limit. The 65,536-color input produced a palette of at most five colors after PNG readback.

The 64³ lantern and the 20 × 24 × 12 courier were reviewed at 48 and 256 pixels from the front, isometric, back and bottom views. The fitted lantern exported as 152 triangles in 10,648 bytes. The three-joint courier with Swing exported as 226 triangles in 20,144 bytes. The CLI receipts matched the reviewed candidate hashes and file digests. An independent GLB readback confirmed both triangle counts. See the [courier motion checks](../2026-12-23-add-model-animation-authoring/verification.md#poses-playback-and-replacement) for the elbow pivot and the change of outfit.

The compiler ran five warmups and 30 changed-color deliveries per fixture. The slowest of the solid, shell and repeated-paint cases took 37.35 ms at 32³, 129.93 ms at 64³ and 694.09 ms at 128³. The extra thin-slice and fragmented-paint cases took 896.34 and 493.52 ms. The largest measured incremental process RSS across those accepted 128³ cases was 33.14 MiB. The rejected case peaked 71.75 MiB above baseline. These measurements include native allocations in the compiler process. [Chrome memory traces](../2026-12-23-add-model-animation-authoring/verification.md#gpu-memory) separately cover the packaged game.

The 64³ lantern had 289 operations. With a 500-triangle ceiling, the search retained the handle opening, filled 64 dimples under the base and reduced 1,212 triangles to 152 in 1,327.36 ms. All 50 cancellations stopped. From the scheduled interrupt to rejection, p95 was 25.45 ms under light load and 199.52 ms during concurrent builds. Of the latter 50 trials, 11 missed 100 ms. Timer dispatch alone took 198.01 ms at p95 and the interval measured from the actual abort call took 38.56 ms at p95. Keep the scheduling delay in the user-visible result.

A cached import took 63.67 ms in the 30-run tool trial. The first disk inspection took 462.15 ms. Warm inspection, preview without images, a four-view sheet and GLB export took 39.07, 629.81, 973.70 and 579.09 ms respectively. A persistent MCP client alternated 30 disk and 30 open-session inspections. The final run measured 63.61 and 8.07 ms. A run under heavy load measured 103.13 and 135.81 ms and exceeded the summary budget.

Two follow-ups each canceled 50 of 50 jobs. From the scheduled time to rejection the quiet run measured 2.90 / 19.78 / 20.95 ms (median / p95 / max). A run alongside six consecutive Web builds measured 9.30 / 14.98 / 17.15 ms. From actual abort dispatch the p95 values were 1.83 and 1.31 ms. The earlier 11 late cancellations under heavy contention remain part of the record.

The same persistent MCP workload ran again in both conditions. Times are in milliseconds. Each row includes 30 disk reads and 30 open-session reads, alternating after five warmups. The tool process started once per row.

| Load                  | Connect | Disk median / p95 / max | Session median / p95 / max |
| --------------------- | ------: | ----------------------: | -------------------------: |
| Quiet                 |   403.8 |   50.13 / 53.39 / 54.21 |         5.41 / 7.83 / 8.16 |
| Concurrent Web builds |   476.2 |   57.13 / 63.50 / 69.04 |        6.26 / 9.75 / 11.41 |

### Editing and gameplay

Chrome 159 on Metal WebGL2 ran 210 paint strokes per case over a copy of the spatial example. Saved operation IDs, coordinates and colors matched every stroke. The measurements end at a browser frame. Physical display latency remains open.

| View          | First visible change (ms) | Release to editable frame (ms) | Main-thread tasks ≥ 50 ms |
| ------------- | ------------------------: | -----------------------------: | ------------------------: |
| 32³ shaded    |                     16.77 |                          22.44 |                         0 |
| 64³ shaded    |                     29.58 |                          30.97 |                         0 |
| 64³ wireframe |                     29.29 |                          31.04 |                         0 |

The two 64³ traces contained 30 and 36 dropped-frame events respectively. The wireframe reused one surface worker through all color changes. Fifty 128³ open, preview, export, cancel and close cycles released all 100 workers, 50 WebGL contexts and owned object URLs. Moving cold evaluation to a worker removed the 51 long tasks observed in the first run. Worker creation through grid transfer took 428.80 ms at p95.

The [packaged game runs](../2026-12-23-add-model-animation-authoring/verification.md#measured-results) included 1, 100 and 500 rigid copies with a second camera and shadows toggled independently. The exported GLB and voxel head had identical 840-byte geometry and 206-byte PNG payloads. The 100-copy single-view case used one instanced draw plus two compositor draws and submitted 1,203 triangles. In reverse order, CPU and GPU p95 were 0.775 and 1.191 ms for voxel and 0.800 and 1.226 ms for GLB. The first pair had higher voxel times. The 500-copy two-view shadow run also showed a transient CPU excess. Its median fell from 3.42 ms in frames 201–300 to 1.31 ms in frames 501–600 with identical draw counts. The first headless callback intervals exceeded the desktop target in both cases. In windowed Chrome at 100 Hz the 100-prop runs each measured 10.00 / 11.59 ms (median / p95) over 600 frames. The voxel run reached 1.92 ms CPU and 1.87 ms GPU at p95, versus 1.93 and 1.80 ms for the exported GLB. Both submitted three draws, 1,203 triangles and the same model resources. See the [timing controls and GPU traces](../2026-12-23-add-model-animation-authoring/verification.md#gpu-memory) for the measured peaks and release checks.

WeChat, Douyin and iOS simulators measured 22.2, 18.0 and 17.0 ms respectively for 100 props. On the Pixel 10a emulator with SwiftShader, System WebView measured 45.6 ms versus 44.5 ms for the GLB. In Chrome 149 the GLB-first pair measured 39.3 and 39.2 ms. Reversing the order gave 42.0 and 46.2 ms for voxel then GLB. A further pair gave 43.9 and 40.1 ms. The difference varied in direction. A separate Android 17 emulator running WebView 149 held the 1846 × 822 buffer, content and browser build constant. With the host M5 Pro GPU it measured 21.7 ms for voxel and 22.0 ms for GLB. With SwiftShader the pair took 66.6 and 67.1 ms. Chrome's presentation failure and the open physical phone target are recorded with the [host results](../2026-12-23-add-model-animation-authoring/verification.md#host-coverage).

### Planar isolation

The unchanged Tether project ran from the base revision `b1ce77b5` and the working tree, each with a frozen offline install. Both Web packages contained 17 files. Total bytes rose from 2,750,816 to 2,759,652. A second build reproduced both sizes. Bun's Web output retained 936 and 942 modules respectively. Neither graph contained the voxel package, media tools, Three or glTF Transform. The working tree included concurrent engine changes.

One fresh editor launch per revision measured 3.01 and 3.48 s to service readiness and 822 and 661 ms from browser navigation to the workspace. Through 60 additional frames Chrome reported 68,161,938 and 64,041,882 transferred bytes, including 67,521,018 and 63,390,144 script bytes. The editor started zero workers in each run. The loaded scripts contained no voxel canvas, model pose viewport or model workspace chunk.

After the [linked source map change](../2026-12-23-add-model-animation-authoring/verification.md#interaction-and-runtime-cost), the Tether editor transferred 14,123,850 bytes through the same 60-frame observation window. Chrome reported 13,482,383 decoded script bytes, zero source map requests, zero workers and zero page errors. Both main and shared chunk maps loaded on explicit request. Their source lists excluded the voxel canvas and model pose views. The repository test suite ran concurrently with this measurement.

### Agent trial

Three Codex Astra operators at medium effort used the same ten briefs, fixed project inputs, a 20-minute budget per condition and at most 12 tool calls per run. Each operator reused its strategy across three fresh projects per brief. Full-document edits used MCP and ordinary renders. The semantic conditions used the CLI with text or text plus PNG feedback. Each cell below gives the total number of calls across three runs. Independent grid and artifact readback passed all three runs in each cell. The rejection and conflict briefs also checked the saved source.

| Brief                       | Full document | Semantic text | Semantic with images | Final check                                  |
| --------------------------- | ------------: | ------------: | -------------------: | -------------------------------------------- |
| Start a lamp                |            15 |            12 |                   13 | 144 cells, 12 triangles                      |
| Match an asymmetric outline |            15 |            12 |                   12 | 52 cells, 36 triangles                       |
| Move one eye                |            15 |            12 |                   10 | Four paint changes                           |
| Lower a suspended handle    |            15 |            17 |                   12 | 216 cells, 64 triangles                      |
| Cut the opening             |            15 |            13 |                   10 | One connected solid                          |
| Repeat a fence board        |            15 |            16 |                   11 | Four boards, 108 triangles                   |
| Recolor one eye             |            15 |            18 |                   15 | Other roles preserved                        |
| Fit a notched cube          |            16 |            10 |                   11 | 511 source cells, 512 delivered              |
| Require ten triangles       |            12 |             6 |                   10 | Rejected, original retained                  |
| Race an external edit       |            24 |            24 |                   21 | Stale edit rejected, external color retained |

Median calls per run were 5, 4 and 3. Median calls to first valid preview were 2, 2 and 1. The three conditions recorded 4, 3 and 4 retries, 37,113, 0 and 53,315 image bytes and 87.339, 103.792 and 91.861 seconds inside tools. The transports measure time differently. Token counts were unavailable. The trial exposed a field-order dependency on save. After canonical serialization, the original handle, fence and recolor commands reproduced the same model digest, candidate hash and cost before and after a disk commit.

Three independent agents reviewed nine randomized pairs at 48 and 256 pixels from the front and isometric views. Pair order used seed 1672026. Each of silhouette, focal detail and palette received 27 ties. Follow-up render checks used a front silhouette for the dark handle, part colors for overlapping fence boards and shading for the fitted cube. A first-time human artist session remains open.

### Editor hosts

The browser checks covered 1440 × 900 and 960 × 700, including save followed by another edit, cancellation, undo and a competing edit. WebKit opened the owl and its animation workspace.

Electrobun 2.0.8 ran the editor service in hidden 1440 × 900 and 960 × 700 windows. The wide window opened the owl from Assets and the narrow one used the command palette. Pressing X twice exchanged the active colors and restored gold. Each grid worker terminated. Both model workspaces had zero horizontal overflow. Closing Animate restored focus to the launching button and the voxel canvas returned to its original bounds. These runs used scripted events while macOS was locked. Physical pointer input and presentation in a visible window remain open.

A separate Electrobun test sent AppKit mouse events to the editor's own 1280 × 720 window at DPR 2. Each 776 × 546 canvas had a 1552 × 1092 buffer. WebKit recorded trusted input and pointer capture for all 630 strokes. The window was occluded by the lock screen. Each case used five warmups, 200 measured strokes and a burst of five. All 630 edits received a successful session response. The saved models matched the browser outputs for every operation, color and coordinate.

The times below are median / p95 / maximum milliseconds. They end at submission of the preview draw, submission of the editable surface and acknowledgment by the session respectively. Session work can overlap subsequent strokes.

| View          | Press to preview | Release to editable surface | Release to acknowledgment |
| ------------- | ---------------: | --------------------------: | ------------------------: |
| 32³ shaded    |      4 / 11 / 15 |                 6 / 10 / 20 |              20 / 30 / 33 |
| 64³ shaded    |     16 / 17 / 35 |                18 / 23 / 34 |              48 / 60 / 66 |
| 64³ wireframe |     16 / 26 / 29 |                19 / 30 / 55 |              40 / 52 / 76 |

Five wireframe releases spent at least 50 ms between listener entry and surface submission. Only nine measured strokes overlapped a prior request in that run. Repeating wireframe first in a fresh process produced 155 overlapping strokes, a 23 ms p95 press and a 26 ms p95 release with a 32 ms maximum. The pointer-up handler took 14 ms at p95 and at most 20 ms in the repeat. The WebKit measurements do not establish main-thread task lengths or physical presentation time.

A further 630 strokes in the original order recorded event and scheduler callbacks. All three saved operation lists matched the prior run. The 64³ wireframe case again had little overlap, with four of 200 presses arriving before the previous receipt. Release to surface submission took 28 ms at p95 and at most 32 ms. From pointer-up listener entry to completion of the stroke edit took at most 14 ms. No measured wireframe release reached 50 ms in this run.

The first desktop paint attempt exposed stale picking immediately after changing the projection. Before the next animation frame, a pointer over the owl's front cell (6, 4, 5) reported (1, 0, 5) in a browser reproduction. Presenting the camera change synchronously on an existing model fixed both the browser regression and the desktop paint run.

In 50 desktop cycles with a 128³ striped shell, all 50 previews and GLB exports succeeded. Each `/download` request returned HTTP 200 and the client read the response into a Blob. The document-level click counter missed the detached download links. A separate disk check found 50 files in the system download folder during that run. Each was byte-identical to the 4,848-byte GLB in the project export folder (SHA-256 `e1ad1f6a6faf41582c036ef2274cfc80d260f86f4e1baf6adf412a0cb4e25aff`). Each close canceled a second preview. All 100 workers terminated, all 50 WebGL contexts were lost and the final counts for owned GL resources and object URLs were zero. Open, preview and export through reading the binary response took 1,546, 868 and 661 ms at p95.

The [host matrix](../2026-12-23-add-model-animation-authoring/verification.md#host-coverage) records packaging, device limits and the Eggsplode pickup. See the [shared integration checks](../2026-12-23-add-model-animation-authoring/verification.md#shared-integration-checks) for the full test run after the camera and source map fixes, installed packages and strict specification validation.
