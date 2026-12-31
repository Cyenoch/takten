# @takten/cli

The `takten` command. Everything in it is a plugin on the context of `@takten/tools-host`, also the built-in commands.

```bash
# In a project linking @takten/cli (workspace or external):
./node_modules/.bin/takten <command>
bunx takten <command>

# Or inside the Takten monorepo:
bun run takten <command>
packages/tools/cli/src/main.ts <command>
```

Link `@takten/cli` in a consuming project's `devDependencies` (`"@takten/cli": "workspace:*"` in a workspace, or `"@takten/cli": "link:<path-to-takten>/packages/tools/cli"` / `bun link @takten/cli` in a standalone project) and run `bun install` so `node_modules/.bin/takten` and `bunx takten` resolve locally with Bun. When running `src/main.ts` directly, execute the file itself rather than `bun main.ts`: its first line turns off Bun's habit of downloading packages that are missing.

| Command                                                                                                                                                             | Does                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `takten new <dir> [--template blank\|action-2d\|fullstack-rpc]`                                                                                                     | Creates a game with canvas UI guidance in `AGENTS.md`. The action starter includes a playable TSX HUD.                                                                                                                                                                                              |
| `takten admin init [dir] [--json]`                                                                                                                                  | Creates the editable [admin console](#game-administration) and its local demo in `admin/`.                                                                                                                                                                                                          |
| `takten admin export [dir] [--json]`                                                                                                                                | Packs the project's browser client, TypeScript declarations and OpenAPI 3.1 document into `dist/admin-api/`.                                                                                                                                                                                        |
| `takten dev [dir] [--port 3100] [--host localhost] [--scene target] [--room-peers 2]`                                                                               | Serves the game. After a change it [goes on where it was](#changes-while-the-game-runs). `--host 0.0.0.0` opens it to phones on the network; otherwise it only answers for `localhost`. Add `--room-peers 2` to serve a single paired A/B playtest URL against the configured bundled room backend. |
| `takten editor [dir] [--web] [--port 4310]`                                                                                                                         | Opens the launcher or a project. Use --web or --port for browser editing.                                                                                                                                                                                                                           |
| `takten build [dir] --target web\|wechat\|douyin\|native\|cloudflare\|server\|api\|game-server [--out dir] [--aot]`                                                 | Writes a release to `<dir>/dist/<target>`. Native games always compile to a standalone executable. Server targets opt in with `--aot`.                                                                                                                                                              |
| `takten run [dir] --steps N [--seed S] [--scene target] [--record file \| --synctest D]`                                                                            | Simulates N steps without a screen or input and prints `step N hash xxxxxxxx`. `--synctest` checks rollback, see below.                                                                                                                                                                             |
| `takten replay <recording \| report \| .takten-repro> [dir] [--scene target] [--source disk\|session] [--expected-revision revision]`                               | Plays a recording and reports the first step whose state differs, or a problem report and its error.                                                                                                                                                                                                |
| `takten screenshot [dir \| script.ts] [--script file.ts] [--project dir] [--out file.png] [--out-dir dir] [--step N] [--seed S] [--scene target] [--size 1280x720]` | A picture after `N` steps or after running a strongly-typed TypeScript screenshot scenario. Needs nothing on macOS, and an installed Chrome elsewhere.                                                                                                                                              |
| `takten movie [dir] --sequence <file> --out <file.mp4> [--size WxH] [--fps N] [--seed S]`                                                                           | Exports a spatial timeline and its game audio from a frozen project revision.                                                                                                                                                                                                                       |
| `takten check [dir] [--target name] [--files-target name] [--cursor id] [--limit N] [--frozen] [--ignore-unused-assets <glob>]`                                     | Everything that can be checked: types, scenes and other files, all of `takten audit`, and whether recordings still play the same. Writes no build.                                                                                                                                                  |
| `takten apply <edit.json \| -> [dir]`                                                                                                                               | Runs editing commands on scenes and prefabs.                                                                                                                                                                                                                                                        |
| `takten script <request.json \| -> [dir] --trust-scripts [--source disk\|session] [--expected-revision revision] [--apply]`                                         | Previews a trusted authoring script or commits its reviewed plan.                                                                                                                                                                                                                                   |
| `takten mcp [dir]`                                                                                                                                                  | Lets agents read, edit, run and look at the project, over stdio.                                                                                                                                                                                                                                    |
| `takten audit [dir] [--target name] [--ignore-unused-assets <glob>]`                                                                                                | Stages the selected clients and reports failed checks, unreferenced assets and package sizes.                                                                                                                                                                                                       |
| `takten release`, `symbolicate`, `preview`, `upload`                                                                                                                | See `@takten/release` in `tools/release`.                                                                                                                                                                                                                                                           |
| `takten docs [dir]`                                                                                                                                                 | Writes the project component and command reference and a working game UI example to `.takten/docs`. Start with `llms.txt`.                                                                                                                                                                          |
| `takten types [dir] [--check]`                                                                                                                                      | Writes `.takten/`, which `tsc` needs in a fresh clone. With `--check`, verifies `.takten/` matches current inputs without modifying files.                                                                                                                                                          |
| `takten migrate-vfx [dir] [--json]`                                                                                                                                 | With the Editor closed, validate saved `.vfx.json` files and their target overrides together, then upgrade v1 compositions to v2. A failed upgrade restores earlier files.                                                                                                                          |

Results go to standard output, logs and errors to standard error.
Exit codes: 0 success, 1 the project or the build failed, 2 wrong usage. A replay that differs is 1.

### Selecting a project revision

`dev`, `check`, `audit`, `query`, `run`, `replay`, `movie` and `screenshot` use the authenticated Editor session's accepted changes when one is open. Otherwise they use saved files. Use `--source disk` to inspect saved files alongside pending edits, or `--source session` to require an open Editor. Add `--expected-revision <revision>` to require the revision from a previous result. A closed session, a changed revision or an unavailable source buffer fails the operation. Resolve the reported files or explicitly select disk.

`takten dev` keeps live reload for plain offline use. Attaching to an Editor or selecting a source or revision pins that preview until the server closes. Start a fresh preview to pick up later edits. Plain offline `check` refreshes local generated types. Attached and explicitly selected checks use a private workspace.

`build`, `release` and `check --frozen` always use saved inputs and accept `--source disk` and `--expected-revision <revision>`. Frozen checks verify the existing generated files. Builds verify the inputs again before replacing the previous output.

### For programs: `--json`

`check`, `audit`, `build`, `release`, `run`, `screenshot` and `replay` take `--json` and then print one JSON object, also when they fail:

```json
{
  "ok": false,
  "problems": [
    {
      "severity": "error",
      "code": "document",
      "message": "unknown component \"Playr\"",
      "file": "scenes/main.scene",
      "path": "/entities/player/Playr",
      "entity": "player"
    },
    {
      "severity": "error",
      "code": "types",
      "message": "...",
      "file": "src/main.ts",
      "line": 14,
      "column": 14
    }
  ]
}
```

| Field             |                                                                                                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `severity`        | `error`, `warning` or `info`. `ok` is false, and the exit code not 0, if there is an error.                                                                                                                                                                        |
| `code`            | What found it: `types`, `document` for scenes and other JSON files, `project` for `takten.json`, `bundle`, `recording`, `synctest`, `usage`, or the name of a check such as `sizes` or `scene-assets`. `internal` is an error of the game or of the engine itself. |
| `message`         |                                                                                                                                                                                                                                                                    |
| `currentRevision` | Project revision reported by the session on a stale request.                                                                                                                                                                                                       |
| `file`            | Relative to the project; absolute for files outside of it.                                                                                                                                                                                                         |
| `line`, `column`  | In source files, from 1.                                                                                                                                                                                                                                           |
| `path`, `entity`  | In JSON files: a [JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901), and the id of the entity.                                                                                                                                                                 |
| `target`          | If it only concerns the build for that target.                                                                                                                                                                                                                     |
| `fix`             | What to do, if that is known.                                                                                                                                                                                                                                      |
| `stack`           | Of an `internal` error.                                                                                                                                                                                                                                            |

All but the first three can be missing. The schema is `problemSchema` of `@takten/tools-host`. The `result` of a snapshot operation identifies the input with `source`, `revision`, `codeHash`, `contentHash` and `assetHash`. Runs and captures also report `target`, `launch` and `seed`. To compare a session run with a run after saving, use the same launch and seed and compare the simulation hashes. The revision includes the session identity and can change on save.

| Command  | `result`                                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------------------- |
| `build`  | `target`, `dir`, `buildId`, `files` (count), `bytes`, `aot: true` for executables and `migrations` for servers |
| `run`    | `steps`, `hash`, `initialHash`, `launch`                                                                       |
| `replay` | `verdict`, `diverged`, `summary`, `checked`, available bounds, final hash or first discrepancy                 |

`takten check` plays every file in the folder `recordings/` of the project, made with `takten run --record` or `recording()` in a test,
and fails if one ends differently. Record them again when the game is meant to play differently.

### Client audits

`takten audit` and `takten check` stage Web plus the clients declared in `targets`. Select a subset with `--target web,native` or repeated `--target` flags. The choices are `web`, `wechat`, `douyin` and `native`. Native staging uses the same host and SDL3 libraries as `takten build --target native`.

`--json` lists every requested client under `result.targets`. A successful stage contributes a report. A failed stage appears under `result.incomplete` alongside the other reports.

Use `takten check --target native --limit 20 --json` to page through staged files. For multiple targets, select one with `--files-target native`. Pass `result.filesPage.nextCursor` to `--cursor` on the next request for the same revision and target. MCP `check` accepts the matching `targets` array, `filesTarget`, `limit` and `cursor`.

The five largest local files appear in each report under `topFiles`. For a bundled script, `script.inputs` lists up to five source modules by descending contribution in bytes, with paths breaking ties. The `bun` stage measures the chunks included in that script before host wrappers and subsequent transforms. Generated modules use names such as `@project/documents`. An empty list means the measured script had no positive contributions. The `unavailable` stage indicates missing evidence. Package limits always use the staged file's `bytes`.

For remote subpackages, `remote.groups` shows the cold download for each group. `remote.coldBytes` and `remote.totalFiles` count each published name once across the target. A warm cache can reuse those files. Each paged row marked `remote: true` maps a logical `origin` and group (`package`) to its published `path`. Owners of a shared file can appear on different pages. Only local files count toward `totalFiles` and package sizes.

### Review and publish an effect

Use **Bake** in the effect preview, `takten vfx-bake <request> [dir] --json`, or MCP `vfx.bake`. The CLI reads the same JSON as MCP and accepts `-` for standard input. Keep request files outside the project so preparing approval leaves the reviewed revision intact.

```json
{
  "file": "assets/plume.vfx.json",
  "layers": ["plume"],
  "target": "webgpu",
  "camera": {
    "position": [0, 3.050586364434435, 9.523335698857133],
    "target": [0, 0, 0],
    "orthographicHeight": 6
  },
  "width": 256,
  "height": 256,
  "start": 0,
  "duration": 1,
  "fps": 24,
  "seed": 42,
  "quality": "high"
}
```

The example samples a spatial VFX document at 0 through 23/24 seconds. For a spatial bake, use one noninteractive layer in its own document or a subject contribution explicitly listed in `bakeable`. Capture square frames at a rate that gives a whole number of samples. Aim an orthographic camera at the origin from positive Z with X = 0. Omitting the camera selects height 6 and pitch 0. Perspective `fov` is available for inspection.

Set `trace` to replay recorded inputs and `compareAt` to inspect another time. Review shows the live layer on the left and decoded atlas playback on the right over black and white. CLI JSON carries a base64 PNG in `result.comparison.png` and MCP returns a PNG image block. Capture allows up to 120 frames and 32 MiB of raw pixels. The default page limit is four 2048-pixel pages, adjustable with `maxPages` and `maxPageSize`.

Repeat the request with `accept` containing the returned `candidateHash`, the review's `revision` as `expectedRevision` and a unique `idempotencyKey`. The active project owner checks the reviewed inputs and preceding selection, then switches `.takten/exports/vfx/manifest.json` to the complete generation. The last 256 publication keys return their original receipts on identical retries. Changing the request under a retained key conflicts. A superseded generation expires with its last receipt. For a portable build, copy the accepted `generation` byte for byte to a project file such as `reviews/plume.vfx-bake.json` and use its `candidateHash` as the review SHA-256.

Bind the accepted atlas regions in sample order as `billboard.frames` in the `.vfx.json` document. Set `review.height` to the camera's `orthographicHeight`. For this capture the full 256 × 256 frame covers 6 × 6 world units in preview and in the game. Leave `scale` at its default of 1 to match the live effect. Remove any scale key that previously compensated for the camera height.

### Voxel models and motion

Register `{"use":"@takten/media/models"}` in the project's `plugins`. The CLI reads the same JSON object as each MCP tool's arguments. Use a file or `-` for standard input.

```sh
echo '{"topic":"schema","action":"move"}' | takten voxel inspect - --json
echo '{"topic":"schema","action":"setKey"}' | takten motion inspect - --json
takten voxel preview request.json --json
takten list --source session --json
takten save reviewed.json --json
takten motion export export.json --source disk --json
takten motion bake recipe.json --source session --json
```

1. Use `voxel.inspect` or `motion.inspect` with `topic: "schema"` to discover available actions, units and examples. Supply an action name to get its schema. With a large result, keep the same filters and pass `nextCursor` as `cursor`. MCP includes the page in `structuredContent`.
2. Preview the voxel catalog's `example.command` with `voxel.preview`. A project `file` includes the assets folder, e.g. `assets/models/head.voxel`. Request `images: "sheet"` or `"diff"` for PNGs. The CLI writes a project-relative artifact and MCP returns an image block. Reuse the frame, stage and pixel in `pick` to identify a color writer. A `palette` or `stamp` proposal includes the input digest needed to commit it.
3. For motion, pass an asset-relative `model` such as `models/head.voxel` or `Fox.glb`, or a `file` such as `motions/head.motion3d.json`. Inspect `targets`, `clips`, `tracks` and `keys` by stable ID. Use `motion.preview` with `commands`, a clip ID and times in seconds. A strip covers up to four times. Use `from` and `to` for a narrower sampling interval. Cross-model `copy` returns a guarded command batch and the target mapping.
4. Run `takten apply` or MCP `edit` with the reviewed commands, base `expectedRevision` and a fresh `idempotencyKey`. Retry the exact request if the reply is lost. For session edits, review `list` and send `files`, `expectedRevision` and the shared files' `contributors` to `save`.
5. Export with the accepted revision, `expectedCandidateHash`, model or file, `name` and `format`. Both domains deliver GLB. Voxel export also supports `png`, `palette-json` and `palette-png`. Receipts include a SHA-256 digest and path under `.takten/exports/models/`. The GLB carries visual animation. Keep the motion document for sockets and the listed game assets for masks, markers, events, root motion and state machines.

Use `motion.bake` to preview directional frames. Pass the same recipe with the reviewed revision, candidate hash and previous output digest to publish the complete set. The [media guide](../media/README.md#directional-sprites) covers the JSON recipe, logical asset names, contact measurements and trace comparison.

By default, requests use the open editor's session, including unsaved edits. Explicit `source: "disk"` reads the saved project configuration, plugin registrations and asset directory even with the editor open. On a revision or dependency conflict, inspect the new input and preview the change again. Export checks the revision before publishing the complete file atomically. Retrying an identical export returns the same artifact. A different file at that path triggers a conflict.

Use `pass: "silhouette"` from the front to check a thin handle, `"part"` to distinguish adjacent fence boards, `"shaded"` in an isometric view to check relief and `"albedo"` to compare painted colors.

For an empty or over-budget model, request `voxel.preview` with `stage: "source"` to inspect the drawing. A `source-only` response includes `deliveryFailure`. Its hash identifies the source for palette export. A failed budget check reports measured costs and edit differences where available. A repair preview can report `previousCostUnavailable` when the original model could not compile.

Motion preview and export check linked game clips and both playback selectors against the final delivered model. If a repair fixes a broken binding, `previousStripUnavailable` explains why the strip only includes the repaired model. Compare `overlap` (source) with `deliveredOverlap` at the requested frame times. Review the coverage and `deliveryTolerance` before accepting a result. Set `allowedOverlaps: []` to reject penetration or incomplete coverage, or specify allowed part pairs and their `maxDepth` in meters. Intervals between samples remain unchecked.

Use `motion.inspect` with `{"topic":"layers","model":"owl.voxel"}` to inspect authored playback, including resolved prefab overrides (`stage: "authored"`). Select a playback boundary for the actual contributions (`stage: "active"`). Note that recorded inspection (`recording`) reads the deterministic game World only; presentation-world animations appear in a live MCP `run` or an isolated simulation using the JSON request `step` field once the animated actor is active in the scene (rather than idle on the title menu).

```sh
echo '{"topic":"layers","model":"owl.voxel","step":3}' | takten motion inspect - ./my-game --json
takten run ./my-game --steps 12 --record owl.replay
echo '{"topic":"layers","model":"owl.voxel","recording":"owl.replay","step":3}' | takten motion inspect - ./my-game --json
```

An isolated simulation accepts `scene`, `seed` and up to 3600 steps. In MCP pass `run` from `run_start` to sample the current step without advancing it. An optional `step` must match the run. A recording requires `step` and covers the game World only. MCP recording paths are project-relative. With an open replay, pass `{"op":"motion.layers","step":3,"query":{"model":"owl.voxel"}}` to `replay_query`.

Check `playback`, `snapshot`, `hash` and `coverage.worlds` before comparing observations. Filter with `clip` (delivered selector), `ids` (entity or row IDs), `layer` (one row ID) or `fields`. Reuse a cursor only at the same boundary. Each row identifies the world, actor, component, selector, time in seconds and weight. For a controller, `gameClip` names its asset, `weight` combines the state and clip weights, and `share` is the fraction applied over a captured pose. Cover and additive contributions apply in order. A mask lists stable model node IDs.

### Spatial queries and render audits

```sh
takten query scene.bounds ./game --ids player,crate --json
takten query camera.visible_entities ./game --camera lens --step 30 --seed 12 --json
takten audit render --project ./game --steps 30 --frames 3 --rendered --json
```

Both queries read the resolved scene by default. Add `--step` to inspect a fresh run at a simulation step, or pass a live `run` handle to the corresponding MCP tool. Use `--fields`, `--limit` and `--cursor` to page through the same selection. Pass the returned revision to `--expected-revision` when comparing results.

`scene.bounds` reports planar bounds separately from `sceneBounds3D`. The 3D aggregate includes known boxes only. A model with no reliable extent has `bounds3D: null`. For a 3D camera, `camera.visible_entities` projects entity origins into logical pixels and marks clipped origins. A box crossing the near plane can still be a `frustum-candidate`. Rows marked `unknown-bounds` survive frustum filtering. Neither label establishes pixel coverage. Select a texture camera by ID to query its own viewport.

To measure a surface in a displayed 3D view, pass `--step 30 --pick-x 110 --pick-y 70` or supply `run`, `pickX` and `pickY` in MCP. The separate `surface` result reports a hit, miss, stale frame or unavailable view. A hit includes the World and entity ID. Live queries use `presentation:<entity>` for spatial entities in the presentation World.

`audit render` samples consecutive steps from `--steps`. The default headless run reports available estimates. Use `--rendered` for per-camera work, including held targets, and inspect `diagnostic.spatial` for shared geometry and texture bytes counted once across views. `diagnostic.stats.uploadBytes` covers the frame's transfers. Each sample identifies the step, state hash, cameras and evidence for each metric. A frame with `pending: true` still has content queued for later frames, such as text glyphs. A requested budget such as `--max-gpu-ms 16` fails with `actual: null` when the measurement is unavailable. MCP `audit_render` accepts `steps`, `frames`, `rendered` and `maxGpuMs`.

`screenshot --json` includes the displayed step, hash and cameras for each script checkpoint and final image. Each camera identifies its World, viewport, layer mask and optional texture target. A lost device or incomplete model can make the requested frame unavailable.

#### Check a light at a pixel

Use `--lighting` to find the refreshed view in `diagnostic.spatial.views` and its source IDs in `lighting.lights`. Copy its World, camera, optional seat and texture target, and the selected light's domain and entity. Particle lights require the `birth` field from the same binding. A particle row without a birth ID is local to its captured frame. The coordinates are physical pixels from the view's top left. Use the capture's `lighting.width` and `lighting.height` when converting logical positions.

```sh
takten audit render --project ./game --rendered --steps 30 --seed 16 --lighting --json
takten audit render --project ./game --rendered --steps 30 --seed 16 --lighting-pixel '{"world":"game","camera":65538,"x":320,"y":160,"light":{"domain":0,"entity":65539}}' --max-light-visibility 0.01 --json
```

Hold the camera and exposure fixed. A closed door should keep the direct response at the selected point below the limit. Open the door and verify a positive response at the same pixel. The check needs an explicit pixel request and a positive unshadowed control. The camera, light and coordinates must match the request. Headless runs only supply estimates and cannot satisfy GPU or lighting budgets. A dark control, held view or missing measurement fails the requested budget with `actual: null`. A failing sample exits with status 1. The [lighting capture fields](../../render/README.md#inspect-spatial-lighting) include candidate indices, RGB controls, cache work and probe weights.

If a requested camera or pixel is missing, `lightingError` gives the reason. The audit still reports the active backend, frame measurements and costs of the refreshed views. A table-only capture excludes pixels requested by other observers in the same frame.

Add `"shadowMap":true` alongside `"light"` to include 64 × 64 depth previews for a mapped spot or point light. The audit fails if the requested preview is missing. Omit the field for RGB checks alone.

Use `--max-omitted-lights` for local light budget drops, `--max-suppressed-lights` for missing mandatory coverage, `--max-static-shadow-redraws` for local lights that redraw static casters and `--max-light-upload-bytes` for direct table transfers. Each limit applies to the sum across refreshed views at each step. MCP `audit_render` accepts `lighting`, `lightingPixel` as an object and the corresponding `maxLightVisibility`, `maxOmittedLights`, `maxSuppressedLights`, `maxStaticShadowRedraws` and `maxLightUploadBytes` fields.

### Reviewing collision recipes

Enable [`@takten/media/collision`](../media/README.md#taktenmediacollision). Save requests outside the game directory so editing them preserves the project revision. Use `{"file":"collision/column.collision.json"}` for a single saved placement. This `review.json` refreshes that placement and attaches a ramp to the same prefab.

```json
{
  "recipes": [
    { "file": "collision/column.collision.json" },
    {
      "file": "collision/gangway.collision.json",
      "destination": { "file": "prefabs/dock.prefab", "body": "dock" }
    }
  ]
}
```

```fish
takten collision preview review.json ./game --source session --json
takten collision inspect detail.json ./game --source session --json
takten collision accept accept.json ./game --source session --json
```

MCP accepts the same objects through `collision.preview`, `collision.inspect` and `collision.accept`. For `detail.json`, add `"topic": "geometry"`, `"focus": "collision/column.collision.json"` and `"limit": 1` to the review. Pass `nextCursor` as `cursor` to continue. Geometry rows identify the recipe, part and offset. Use the full page in MCP `structuredContent`.

For `accept.json`, add the preview's `revision` as `expectedRevision` and the entire `candidateHash` as `expectedCandidateHash` to the original review. Resolve issues and preview again if any input changes. Use `--source disk` throughout to review saved inputs. Session acceptance leaves one unsaved edit. Use `list` and `save` to save the reviewed files and any edited source models together.

### Inspecting 3D physics

Use `takten query physics3d.inspect [dir]` or MCP `physics3d.inspect`. The default `shapes` query reads the selected document. Each collider includes its resolved prefab ID, nearest body, world pose, shape, geometry name and layer bits. A joint includes both resolved body IDs, local settings and world anchors. Check `diagnostics` for invalid overrides. Use `--scene` to select a file and `--expected-revision` to pin the project. Planar overlaps use `physics.overlaps`.

```sh
bun packages/tools/cli/src/main.ts query physics3d.inspect ./my-3d-game --limit 5 --json
bun packages/tools/cli/src/main.ts query physics3d.inspect ./my-3d-game --step 30 --query '{"kind":"ray","origin":{"x":0,"y":5,"z":0},"direction":{"x":0,"y":-1,"z":0},"distance":10,"filter":{"layers":1,"sensors":false}}' --json
bun packages/tools/cli/src/main.ts run ./my-3d-game --steps 60 --record physics.replay
bun packages/tools/cli/src/main.ts query physics3d.inspect ./my-3d-game --recording physics.replay --step 60 --query '{"kind":"stats"}' --json
```

Pass the same JSON object as MCP `query`. For example, call `physics3d.inspect` with `{"step":30,"query":{"kind":"pairs"}}` to start an isolated simulation. Supply `{"run":"run-1","query":{"kind":"pairs"}}` with the handle from `run_start` to read the current commit. An optional `step` on that handle must match its current boundary. For a recording, pass `recording` and `step`. MCP paths are project-relative. For an existing `replay_open` handle, send `{"op":"physics3d.inspect","step":30,"query":{"kind":"stats"}}` as the `replay_query` operation.

| Query kind | Result                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shapes`   | Committed collider poses, sleeping flags and joint anchors in a running or recorded game                                                                                  |
| `ray`      | Hits from `origin` along `direction` for `distance` metres                                                                                                                |
| `sweep`    | Hits along the same direction and distance, starting with a `shape` at `pose`                                                                                             |
| `overlap`  | Colliders touching a `shape` at `pose`                                                                                                                                    |
| `pairs`    | Active contacts and sensor pairs                                                                                                                                          |
| `stats`    | Body, collider, joint, awake and active pair counts, physics `imageBytes`, reserved `capacity`, `wasmBytes`, complete `worldBytes` and `solverMs` (null when unavailable) |

For example, use `{"kind":"overlap","shape":{"shape":"sphere","radius":0.5},"pose":{"x":0,"y":1,"z":0}}`. Boxes use half-extents `hx`, `hy`, `hz`. Capsules and cylinders take `radius` and `halfHeight`. Pose rotation defaults to the identity quaternion. Ray, sweep and overlap accept `filter` with 16-bit `layers` and `mask`, `sensors` (default false) and `exclude` (one lifetime or an array).

Read `source`, `snapshot` and `revision` with each page. Runtime results include the selected `step`, World `hash`, committed physics `stepIndex` and full numeric entity lifetimes. A successful miss has zero rows. Missing physics, a request before the first commit and a budget overrun each report a distinct error. Requests allow 3,600 simulation steps from the starting boundary, 60 seconds and 128 KiB per response. Pass `nextCursor` as `--cursor` or MCP `cursor` with the same query and `limit` (default 50, maximum 100). Restoring or replacing a live run invalidates its cursors. Recorded cursors also bind the artifact, checkpoint, state and executing build. Compare `baseline` (the recorder) with `build` (the running game). The `observed` range includes the visited steps. A different code or content hash makes `verified` null even if the observed state hash matches.

### Inspecting 3D navigation

Use `takten query navigation3d.inspect [dir]` or pass the same `query` object to MCP `navigation3d.inspect`. The default `map` query reads the baked surface of the selected project snapshot. Select a scene with `--scene` or name a map with `query.map` when several match. Read `profile` for the agent's clearance, `digest` for the baked map and `revision` for the project.

```sh
bun packages/tools/cli/src/main.ts query navigation3d.inspect ./my-3d-game --limit 5 --json
bun packages/tools/cli/src/main.ts query navigation3d.inspect ./my-3d-game --query '{"kind":"locate","endpoint":{"point":[0,0,0],"horizontal":0.5,"vertical":0.5}}' --json
bun packages/tools/cli/src/main.ts query navigation3d.inspect ./my-3d-game --query '{"kind":"route","from":{"point":[0,0,0],"horizontal":0.5,"vertical":0.5},"to":{"point":[2,0,0],"horizontal":0.5,"vertical":0.5},"partial":true}' --json
bun packages/tools/cli/src/main.ts query navigation3d.inspect ./my-3d-game --step 3 --query '{"kind":"map"}' --json
```

| Query kind | Result                                                                                                                                                                                                                                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `map`      | Polygon vertices, floor keys, area costs and directed links with their actions and open state. An optional `floor` includes links touching that floor.                                                                                                                                                                     |
| `locate`   | Projection of `endpoint`. Supply a world point `[x,y,z]`, horizontal and vertical tolerances in metres, and an optional `floor` to resolve ambiguity.                                                                                                                                                                      |
| `route`    | Both projected endpoints, route status and ordered polygon and waypoint rows. Set `partial: true` to see the reachable endpoint of a disconnected path. Each waypoint's `crossing` refers to the link's `index`. An optional `budget` allows 1–4,096 expansions. Exhaustion returns `capacity` with the limiting resource. |
| `agents`   | Active agents with their full numeric lifetimes, goals, corridors, next corners, traversal actions, requested and solved XZ velocity, and available senses.                                                                                                                                                                |
| `senses`   | Active observers, including those without a navigation agent. Read `sampled` for the last completed sight check and `pending` and `deferred` for unfinished checks. `evidence` identifies the last remembered source (`sight`, `noise` or `none`), alongside `blocker`, `target` and `lastStep`.                           |

For `agents` or `senses`, select a simulation with `--step`, a recording with `--recording` and `--step`, or a live MCP `run`. Filter either query by `lifetime`. Runtime results include the current `step`, `hash`, link `mapRevision`, navigation `limits` and `stats`. The agent and observer pages also report `perception` usage and limits when installed.

Use `--expected-revision` to pin the project. Pass `nextCursor` as `--cursor` or MCP `cursor` with the same source, revision, state, query and limit. Restoring a live run invalidates its cursors. The default page has up to 50 rows, with a maximum of 100. Each request allows 3,600 simulated steps, 60 seconds and 128 KiB of output.

### Inspect a visual effect

Save this request as `shield.json` and run `takten vfx-inspect shield.json ./my-game --source disk --json`. Use `-` to read standard input. MCP `vfx.inspect` accepts the same object and optional `source` and `expectedRevision` fields. Choose `session` to sample accepted unsaved changes in an open editor.

```json
{
  "file": "assets/shield.vfx.json",
  "times": [0, 0.45, 0.7],
  "width": 384,
  "height": 256,
  "seed": 42,
  "quality": "high",
  "target": "webgl2",
  "rendered": true,
  "camera": { "position": [0, 6, 8], "target": [0, 0, 0], "fov": 43 },
  "trace": {
    "anchors": [
      { "time": 0, "position": [0, 0, 0] },
      { "time": 1, "position": [1, 0, 0] }
    ],
    "events": [
      {
        "name": "impact",
        "key": "shield",
        "time": 0,
        "step": 0,
        "occurrence": 0,
        "values": { "direction": [-1, 0, 0], "strength": 1 }
      },
      {
        "name": "impact",
        "key": "shield",
        "time": 0.45,
        "step": 27,
        "occurrence": 0,
        "values": { "direction": [1, 0, 0], "strength": 1 }
      }
    ]
  }
}
```

Use `layers: ["curtain"]` to isolate a contribution. A spatial camera uses vertical `fov` in degrees or `orthographicHeight` in world units. Anchor rotations use quaternions in x, y, z, w order. For a CPU particle program, pass `"particle": {"layer":"sparks","copy":0,"cycle":0,"id":1}` to follow its second birth through compaction. The result includes a trajectory sampled at 60 Hz and at requested times.

Each frame lists `layers` submitted for drawing and gives an `omitted` reason for each skipped layer, including missing output bindings and expired particles. Subjects report their own contributions. `coverage.layers` combines the submitted layers across samples. `coverage.rendered` counts PNG frames with at least one submission. A requested PNG is still available for an empty frame.

Every frame names its revision, request digest, time and backend. CLI returns base64 PNGs when requested. MCP attaches images in sample order. Cost records include measured submission time, shared pass timings and their availability, projected particle coverage estimates and layer budget decisions. A missing device or incomplete frame fails the request.

For a CPU program with read-only sources, copy `result.sourceRevisions` into `trace.sourceRevisions` to repeat an inspection or bake with the same sampled versions. Each track identifies a layer, copy and cycle start in seconds. Its tick rows list revisions in `names` order. A missing tick or unavailable revision fails the request. Bake reviews keep the sampled tracks in `trace`.

Choose `low`, `medium` or `high` and `webgl2` or `webgpu`. Supply 1–120 ordered times within 0–10 seconds, at most 128 anchor keys and 128 events, and dimensions of 1–2048 pixels. Requests are bounded to 256 KiB, rendered RGBA readback to 32 MiB and output to 48 MiB. Set `maxOutputBytes` for a smaller limit.

### Read-only replay inspection

`takten replay-inspect <file> [dir] [--source disk|session] [--expected-revision revision] [--query JSON] [--json]` opens a private project snapshot, answers one query and releases it. The default operation is `open`. The file can be an Editor export, a raw JSON or binary recording, or a problem report. Local `check`, `replay` and `replay-inspect` accept raw recordings larger than the 16 MiB portable reproduction limit. Step K means the boundary after K completed inputs, including overrides at K.

For MCP, call `replay_open` with `{file, source?, expectedRevision?}` using a project-relative path. Pass its opaque `handle` to `replay_query` with `{handle, query}`. The query is the same object as the CLI flag. `replay_close({handle})` is idempotent. Live `run_*` tools use separate handles. Changes made after open require another inspection.

| Query                                                                                                             | Result                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `{"op":"open"}`                                                                                                   | Artifact digest, project snapshot, original identity and outcome, retained interval, recorded cursor and initial setup check |
| `{"op":"seek","step":12,"entity":"player","fields":["Transform2D.x"]}`                                            | Actual cursor, hash and optional field selection. Missing fields appear in `unavailable`.                                    |
| `{"op":"compare","from":11,"to":12,"entity":"player","fields":["Transform2D.x"]}`                                 | Both states and the added, removed or changed fields                                                                         |
| `{"op":"events","from":0,"to":40,"kinds":["transition","edit","fault"]}`                                          | Ordered events with requested steps and navigation targets. Omit `kinds` to include inputs, services and mismatches too.     |
| `{"op":"history","from":0,"to":40,"entity":{"slot":1,"at":12},"fields":["Transform2D.x"]}`                        | Presence, creation, field changes and destruction of the lifetime occupying slot 1 at step 12                                |
| `{"op":"motion.layers","step":3,"query":{"model":"owl.voxel"}}`                                                   | Game World contributions, selectors, times and weights at step 3, with 16 rows per page by default                           |
| `{"op":"navigation3d.inspect","step":3,"query":{"kind":"agents"}}`                                                | Recorded navigation and perception evidence at step 3                                                                        |
| `{"op":"verify","mode":"exact"}`                                                                                  | Match build identity, replay every retained input and check the recorded outcome                                             |
| `{"op":"verify","mode":"candidate","assertion":{"step":40,"entity":"player","field":"Transform2D.x","equals":0}}` | Check the selected build against an explicit scalar expectation                                                              |

Entity selection accepts a scene ID (including the instance path), a stable spawned reference, `{"lifetime":65537}` or `{"slot":1}`. Qualify a reused slot with `at`. The `source` on a state identifies the authored layout and entity when known. `observed` covers boundaries reached, `verified` covers matching evidence for the same build, and `missing` lists the first eight evidence gaps. Check `passed` and `verdict` before using a result.

Each MCP server allows four inspections with a five-minute idle timeout. MCP reads project files up to 16 MiB for inspection. CLI and MCP queries allow 3,600 steps from the retained start, 60 seconds, 16 selected fields, 4 MiB of sampled states and a 128 KiB response. Compare, events and history accept `limit` (default 50, maximum 100). Send `nextCursor` as `cursor` on the same query, artifact and snapshot until it is null. Cancellation and disconnection release inspection resources.

For a second replay, supply `compare.reference` with up to 100 ordered samples. Each sample includes `step` and `hash`. Add the matching `lifetime` and `values` from a seek to attribute a difference to a field. A matching sample at 10 followed by a mismatch at 20 gives `firstDifference.from = 11` and `through = 20`. Consecutive observations can identify an exact boundary even if the final states agree.

#### Replay regression in Cloudstep

Run these commands from the repository root. The last command can run again after editing the game. It tests a specific entity field against the captured input, allowing earlier intentional changes.

```sh
bun packages/tools/cli/src/main.ts run examples/cloudstep --steps 40 --record cloudstep.replay
bun packages/tools/cli/src/main.ts replay-inspect cloudstep.replay examples/cloudstep --query '{"op":"verify","mode":"exact"}' --json
bun packages/tools/cli/src/main.ts replay-inspect cloudstep.replay examples/cloudstep --query '{"op":"verify","mode":"candidate","assertion":{"step":40,"entity":"gate","field":"Transform2D.x","equals":732}}' --json
```

Exact verification requires a matching build and stops at the original fault. Candidate verification uses a fresh launch with compatible input and layout, requires an assertion at or beyond the recorded fault, and reports the original outcome separately from the candidate. A false or unevaluated assertion, missing baseline evidence, incompatible setup or insufficient input returns `passed: false` and a nonzero CLI exit. A fault report ending at 37 needs additional captured inputs for an assertion at 40.

## Project

```text
my-game/
  takten.json
  src/main.ts       exports configure and inputs
  src/authoring.ts  exports registry: which components scenes may use
  scenes/           *.scene; *.prefab can be in any folder
  assets/           everything the game loads
  plugins/          optional: the project's own plugins for the tools
  .takten/          generated: compiled scenes, types, JSON schemas, caches (not in Git)
  dist/             builds (not in Git)
  releases/         archives of `takten release` (not in Git, back them up)
```

`takten.json` (JSONC: `//` and `/* */` comments and trailing commas are allowed); only `name` is required, the rest shows the defaults:

```json
{
  "name": "my-game",
  "entry": "src/main.ts",
  "assets": "assets",
  "startScene": "scenes/main.scene",
  "subpackages": {},
  "orientation": "landscape",
  "viewSize": { "width": 1280, "height": 720 },
  "targets": {
    "wechat": { "appid": "wx...", "budgets": { "main": 4000000, "total": 20000000 } },
    "douyin": { "appid": "tt...", "budgets": { "main": 4000000, "total": 20000000 } }
  },
  "startScreen": {
    "background": "#0c1118",
    "foreground": "#f1f5f9",
    "accent": "#22b8cf",
    "engineBadge": true,
    "showProgressText": true,
    "appearDelayMs": 200,
    "minDisplayMs": 0,
    "texts": { "en": {}, "zh-CN": {} }
  },
  "licenses": { "packages": {}, "assets": [] },
  "plugins": []
}
```

Without an `appid` a build keeps the one in the `project.config.json` it replaces. Budgets are in bytes. `viewSize` is in logical pixels; only the editor reads it, for the frame it
draws around what a camera sees. For `licenses` see `tools/release/README.md`.

### Game administration

Run these commands at the game root with Bun 1.5.0 or later.

```sh
takten admin init
cd admin
bun install
bun run dev
```

Open the sample player URL printed by the demo. Use `/demo/admin` for the role matrix and `/demo/viewer` for read-only access. Stop it before running `bun run check` and `bun run build` in `admin/`. Follow the [starter guide](templates/admin/README.md) to mount the selected operations on your server and deploy the web files. The project owns this copy. Initialization requires an unused `admin/` path and preserves the game's package, lockfile and server configuration.

The installed CLI pins the Takten versions it ships. Running the CLI from engine source adds local package links to the private starter's `overrides` for testing unreleased changes. Remove those overrides when switching to registry releases.

#### Export a standalone client

Set the package name and version in `admin/api/package.json`. Renaming `name` keeps the local `admin/` console working via `workspace:./api`, while independent consumers import by that chosen package name. Assemble the protected groups in `admin/api/src/contract.ts` and bind that `AdminApi` to the Web SDK in `admin/api/src/index.ts`. Keep the contract in static TypeScript modules under `src/` using Effect schemas and the public `@takten/api-client/admin` and `@takten/api-client/web` entries. Export runs trusted project code after checking its imports. It requires the exact API dependencies installed. A custom console team can keep just `admin/api/`, install its dependencies there and export from the game root.

```sh
takten admin export
```

The default archive is `dist/admin-api/project-admin-api-0.1.0.tgz`. The command prints the package identity and absolute archive path. For scripts, read `result.name`, `result.version` and `result.path` from `--json`. A failed export preserves the previous archive. Your release team owns version increments, distribution and deployment order. Re-export after contract edits and upgrade the consuming app to check it against the new types.

In an independent browser project, install the archive with `bun add /path/to/project-admin-api-0.1.0.tgz`. The package root exports the Promise client, its types and the shared credit schema. The API description is available at `@project/admin-api/openapi.json`. The host supplies the operator cookie on the same origin. The client discovers the session and sends its context on subsequent calls. Custom hosts supplying `session.context` directly must use visible ASCII without whitespace (`^[!-~]+$`, for example a UUID or hex digest).

```ts
import { connectAdmin, isAdminError } from "@project/admin-api";

const admin = await connectAdmin();
const params = { playerId: "9007199254740993" };
try {
  const player = await admin.players.get({ params });
  console.log(player.name);
} catch (error) {
  if (!isAdminError(error)) throw error;
  console.log(error._tag);
}
```

For example, to expose a save revision, add this group to the contract, implement `saves.inspect` in the game host and require a save-read permission. Selecting the read-only groups drops wallet and credit calls. Remove corresponding UI actions and unused schema exports when making that change.

```ts
import { AdminAuth, ReadOnlyAdminApi } from "@takten/api-client/admin";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

const saves = HttpApiGroup.make("saves")
  .add(
    HttpApiEndpoint.get("inspect", "/api/admin/players/:playerId/saves", {
      params: { playerId: Schema.NonEmptyString },
      query: { saveSlot: Schema.NonEmptyString },
      success: Schema.Struct({ revision: Schema.NonEmptyString }),
    }),
  )
  .middleware(AdminAuth);

export const AdminApi = ReadOnlyAdminApi.add(saves);
```

After upgrading the package, the consumer can call `await admin.saves.inspect({ params, query: { saveSlot: "cloud" } })`. TypeScript catches calls using the previous field name or a removed group.

### Server builds

`takten build --target server` (also `api` and `game-server`) bundles the configured server entry into `dist/<target>/server.js` with `server.json` next to it. The manifest records the target, entry, script, build id and SQL migrations.

With `--aot`, the same build compiles the bundled server JavaScript into a standalone executable for the build machine (`server`, or `server.exe` on Windows) with Bun's ahead-of-time compiler instead of writing `server.js`. Bun currently marks AOT compilation experimental, so this is opt-in and the default build stays `server.js`. `server.json` then records `aot: true`, the platform and `script` pointing at the executable. The executable needs no Bun install on the target machine, loads `.env` from its working directory at runtime (while `process.env.NODE_ENV` stays fixed to `production` at build time), and does not read `bunfig.toml` by default; import any runtime setup from the server entry or keep using the default JavaScript build if you rely on a `bunfig.toml` preload. Because AOT compiles the bundled JavaScript, it neither type-checks nor uses TypeScript types for optimization; run `takten check` for types. Build on the platform and architecture you deploy to; runtime files read by path and dynamic imports that were not bundled are not embedded. AOT warnings and compilation failures are mapped back to source locations through the bundle source map.

A string `startScene` selects a project-relative layout. Its default is `"scenes/main.scene"`.
Use `"startScene": { "id": "title" }` for a code-only title, or
`"startScene": { "id": "battle", "params": { "difficulty": 2 } }` to launch an exported definition with arguments.
The entry layout and its required assets belong in the main package. Parameters must satisfy the definition's Effect Schema and fit the scene parameter buffer.

### `src/main.ts`

```ts
export const inputs = [actions.resource];
export const configure = (
  options: AppOptions,
  start?: GameStart,
): Effect.Effect<AppBuilder, unknown, Platform>;
```

`configure(options, start)` is an Effect that reads `Platform` (`const platform = yield* Platform;`) and returns the game with all its plugins, not built yet and without the entities of any scene. Everything that runs a
game (releases, `dev`, `run`, `replay`, `screenshot`, the editor) does the rest with `createGameApp` of `@takten/build/runtime`:
run `configure`, add its own plugins, build the `App` with `buildApp` inside a `Scope`, spawn the start scene and wait for its assets and shaders. The result is `{ app, scene, launch }`. So the game:

- spreads `options` into `createApp` last, because `--seed` arrives there;
- takes all input and files from `platform`, never from `window` or `wx`;
- uses a render backend without a canvas when `platform.name === "headless"`;
- lists every raw resource it reads as input in `inputs`, which recordings consist of;
- never calls `startLoop`.

The renderer without a canvas needs no other plugins, but `pixiRender` needs `sprite`, and `pixiTilemap` needs `tilemap`. So `takten check` and every build also
call `configure` as the release would, with a platform named like the target, without building the game:

- **In a process of its own**, which is ended with everything the game started there. `platform` has the files of the game there, no device
  and no downloads. The web has a `location` of `http://localhost/`, a small `navigator`, and a `localStorage` and `sessionStorage` that are empty at first. Mini games
  have `wx` or `tt`, where every use fails for want of a device, and the `navigator` that their release brings along. `process`, `Buffer`, `global` and `Bun` are missing, as on every device.
- **An error** is a plugin that is missing or added too late, by name, and everything else that fails on every device: a plugin added twice, an unknown phase, no
  `configure`, a forgotten import, `localStorage` in a mini game, or `wechatServices()` on another target than `wechat`, and the same for `douyinServices()`. What fails within a second after `configure`, e.g. in a timer, counts too.
- **A warning** is what only fails without a device, such as `document` on the web or a server that does not answer, or takes more than 10 seconds. Missing plugins are not
  found then. It is an error for the web if the code says `"webgpu"` and `pixiRender` was not called before, because the build cannot tell what the release needs.
- **What it gets wrong:** it follows variables such as `const { clipboard: copy } = navigator` by the text of the code, but not into functions that take a global of the browser
  apart: `const ask = ({ clipboard }) => clipboard.readText(); ask(navigator)` is an error although it works on a device. Do that in a `b.layer(...)` or `startup` callback, which only runs when the App is built. The process also has
  what mini games may lack, such as `fetch`, `URL` and `WebSocket`, so it does not find those; use `platform`.

Normal startup calls `configure(options, {})` and enters the configured default. A direct layout request sets `start.scene`, even for the default path. A direct definition request sets `start.definition` with the ID, validated parameters and optional layout. The host enters the target after setup. Games can use the distinction to skip a title for direct play.

```sh
takten run --steps 60 --seed 1
takten run --steps 60 --scene scenes/arena.scene
takten run --steps 60 --scene '{"id":"battle","params":{"difficulty":2}}'
takten run --steps 60 --scene '{"modeFor":"scenes/arena.scene","params":{"difficulty":2}}'
```

Use the same `scene` value as a string or JSON object in MCP `run`, `run_start`, `screenshot`, `audit_render` and test options. A file selects its entities and overlays. `modeFor` selects the single associated definition. For a shared layout the diagnostic lists the available IDs and layout-only play. In the Editor, Play offers the same choices, and Play from Start uses the configured default. Recordings retain the launch intent, mode and canonical parameters.

```ts
export const configure = (options: AppOptions, start: { readonly scene?: string } = {}) =>
  Effect.succeed(createApp(options).use(titlePlugin({ skip: start.scene !== undefined })));
```

A game whose scenes use asset kinds that a plugin resolves also exports `resolveAsset`, e.g.
`(app) => app.get(Animations).resolveAsset`.

### Game UI

Build player-facing UI in Takten TSX with `@takten/ui` and `@takten/ui-kit`.
Open `.takten/docs/game-ui.md` for a [controls dialog](templates/game-ui.md) you can add to the client.
New games include it immediately. Run `takten docs` to regenerate it in an existing checkout.
MCP `ui.guide` returns the same example directly.

To see gameplay input in action, run `takten new arena --template action-2d` and open
`arena/src/hud.tsx`. The Dash button sends the same action as a key or gamepad press.
Use MCP `ui.layout_tree` with a `run_start` handle to inspect the mounted controls.

CLI and MCP `check` flag common browser overlays in game code with a `dom-game-ui` warning.
The location and suggested fix help you move controls onto the canvas before shipping to mini games.
Web hosts and the separate admin console can use HTML.

### Start screen

Every release and `takten dev` show something from the start until the first picture of the game, without code of the game:
the progress, what is wrong while files do not come, and a button to try again. It fades when the first picture is drawn.

| What happens                               | What the player sees                                                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Files come                                 | The Takten emblem (or your `logo`), title, accent progress bar, and percentage readout; hidden during the first `appearDelayMs` (default `200` ms) so fast boots do not flash |
| The network or the server does not answer  | Why, and that it is tried again: for a minute, and at once when the player is back or online                                                                                  |
| That minute is over, or the device is full | Why, and "Try again". The start then goes on where it was; it does not begin again                                                                                            |
| A file is missing or damaged               | Its name, "Try again", and "Play anyway" unless steps of the start scene read it, like a tile map                                                                             |
| The game throws before its first picture   | That it could not start, and the message. "Try again" loads the page again; a mini game has no such button                                                                    |
| There is no WebGL2 or WebGPU               | What helps, if anything does                                                                                                                                                  |

- It counts everything the game loads through `Platform` while starting. So a file that `configure` or a plugin layer awaits holds up the start, also if the game would catch the error. Load what the game can do without later via `app.fork(...)`.
- Every error is in the log as well.
- Declarative web & desktop branding options in `startScreen`:
  - `background` / `foreground` / `accent`: `#rrggbb` colors (default Takten slate `#0c1118`, `#f1f5f9`, cyan `#22b8cf`). Button text ink automatically adapts for WCAG contrast.
  - `title` / `subtitle`: display title (defaults to `name`; set `""` to hide when your `logo` is a wordmark) and optional subtitle.
  - `logo` / `backgroundImage` / `favicon`: project-relative or `assets`-relative `.svg`/`.png`/`.webp`/`.jpg`/`.ico` files (inlined as data URIs, up to 512 KiB each). When omitted, web builds automatically use the built-in Takten splash emblem and SVG `<link rel="icon">`, and macOS `native` `.app` bundles generate `AppIcon.icns` from `favicon` → `logo` → built-in Takten app icon.
  - `engineBadge`: show/hide the quiet bottom `Takten` attribution mark (default `true`).
  - `showProgressText`: show/hide the status + percentage readout under the progress bar (default `true`).
  - `appearDelayMs` (`0..5000`, default `200`) and `minDisplayMs` (`0..10000`, default `0`): control fast-start flash suppression and minimum splash hold before fade-out.
- `texts` has the languages of the game, and each can change texts: `"en": { "retry": "Again" }`. The player gets the best match, like with `i18nPlugin`, and the first one if none fits. The engine has English and Chinese; another language needs all texts, which `StartText` of `@takten/platform` lists. A language that the player chose in the game is not known yet.
- The web page contains the script of the screen, because it has to run before the game has arrived. A server with a `Content-Security-Policy` has to allow it, by its hash or with `'unsafe-inline'`.

**Your own:** `"use": "./src/startScreen.ts"` replaces it on all targets and receives all resolved `StartScreenOptions` (`background`, `foreground`, `accent`, `title`, `subtitle`, `logoUrl`, `backgroundImageUrl`, `engineBadge`, `showProgressText`, `appearDelayMs`, `minDisplayMs`, `language`, `texts`). The default is made the same way.

```ts
import type { StartScreen } from "@takten/platform";

export const startScreen: StartScreen = ({ background, foreground, texts }) => {
  const line = document.body.appendChild(document.createElement("p"));
  return (state) => {
    if (state.status === "started") return line.remove();
    line.textContent = state.problem?.text ?? `${Math.round(state.progress * 100)}%`;
    line.onclick = state.status === "failed" ? (state.retry ?? null) : null;
  };
};
```

It is bundled without the game, so import nothing big. In a mini game there is no `document`; compare `import.meta.env.PLATFORM`.
Do not ask the main canvas for a 2D context there: the game needs its WebGL2 context.

**Mini games** use the host's own loading sign and dialog. All of this is unverified on a device:

- WeChat removes its own cover when the game calls `getContext` ([high performance mode, Q3](https://developers.weixin.qq.com/minigame/dev/guide/performance/perf-high-performance.html)), which is before the files of the scene. From then on [`wx.showLoading`](https://developers.weixin.qq.com/minigame/dev/api/ui/interaction/wx.showLoading.html) (base library 1.1.0) shows the progress as text. It stays until `wx.hideLoading`.
- [`wx.showModal`](https://developers.weixin.qq.com/minigame/dev/api/ui/interaction/wx.showModal.html) shows what is wrong. Labels can have 4 characters, so a 2-character Chinese label fits and `"Try again"` does not: then the host writes its own, and confirm tries again. Android below WeChat 6.7.2 calls `fail` for cancel, which counts as cancel.
- Douyin: `tt.showLoading` and `tt.showModal` have the same names and limits in `@douyin-microapp/typings` 1.3.1 and in the documentation of [mini programs](https://developer.open-douyin.com/docs/resource/zh-CN/mini-app/develop/api/interface/interfeedback/tt-show-modal). They say that the title of the loading sign shows 7 Chinese characters, so the end of a longer localized retrying title may be cut off.

Check on a phone, with a game that has a remote subpackage for its start:

1. Start it in flight mode, after the mini game itself was downloaded: the sign says that there is no network. Leave flight mode: the game starts by itself.
2. Again, and wait for a minute: a dialog with a retry button. Press it in flight mode, then without: the game starts.
3. Between the host's cover and the first picture there is no black screen without the sign, and no sign is left over the game.

### Scenes

`src/authoring.ts` exports `registry`, and optionally `commands` and `dataKinds` for editing. The registry is made of the `./authoring` entries of the packages the game uses and its own components
(see the [Takten README](../../../README.md#authoring-entries)). Only tools load it: a build that contains it, or a plugin, fails.

Every bundle starts with compiling all `*.scene` and `*.prefab` files. Games get the result from `@project/documents`:

```ts
import { documents, names, prefabFiles } from "@project/documents";

const options = { components: app.components, relations: app.relations, resolveAsset, names };
const prefabs = loadPrefabs(prefabFiles, documents, options); // of @takten/scene/runtime
spawnPrefab(app, prefabs.slime, { body: { Health: { max: 50 } } }); // wrong names do not compile
```

Systems switch to any scene of the project with `requestScene(world, "rooms/cave.scene")` of `@takten/scene/runtime`. A game with
systems in the phase `first` that read entities of the scene adds `scenesPlugin` before them.

For completion in a text editor, map `*.scene` to `.takten/scene.schema.json` and `*.prefab` to `.takten/prefab.schema.json`. Agents should not read generated `.takten/scene.schema.json` or `.takten/documents.ts` directly; use `.takten/docs/llms.txt` and the MCP tools (`components`, `list`, `read`, `edit`) instead.

### Animations

Clips, machines, skins and skin sets (`*.clip.json`, `*.machine.json`, `*.skin.json`, `*.skinset.json`) are in the assets folder. Games get the compiled form under
the same path, so `animationPlugin({ readText: platform.fetchText, ... })` works in `dev`, `run` and releases, and they can be in
subpackages. `src/authoring.ts` exports the events that clips may fire as `animationEvents`.

### Changes while the game runs

A changed picture is swapped in the running game, between two frames. The simulation does not notice. Images of bitmap
fonts are the exception, if the font is in the same folder: they count as any other file.

After any other change the page loads again and plays the recorded input from step 0 to the step where it was, with the new
scenes and code. So the game is where the same input leads _now_: if a wall has moved, the player may stand somewhere else.
A long run takes longer to come back, and a counter in the corner shows how far it is.

- An error in a step stays on screen until its cause is repaired. Then the game goes on at that step.
- With other components, another `maxEntities` or other input actions the recording does not fit. The game starts over, and the console says why.
- Loading the page by hand starts over.
- `takten dev` can print into a file of the project. That file is no change if it is named with `>`, or if it ends in `.log`. With `| tee out.txt` the page loads once more for every new text; the same build error is therefore printed only once.
- Only what is in the recording comes back: the seed and the input. What a game got from a server or from its saves may differ.

### Paired local room playtest (`--room-peers 2`)

To test two players in one real authoritative room without juggling duplicate tabs, shared browser storage, or separate server processes, launch the project with `--room-peers 2`:

```sh
takten dev ./my-room-game --room-peers 2
```

- **Single loopback URL.** Opening the printed URL loads Peer A and Peer B side by side as separate browsing contexts from the same revision, each with isolated in-memory storage, its own `App` and input focus, and its own authenticated session against the project's real bundled backend (`server.entry` in `takten.json`).
- **Controller access.** Open the complete link once. Its fragment is an owner-only launch code. The page removes it from history and exchanges it for an in-memory session. The server renews control for that session on each successful backend replacement. The bare origin cannot control the pair.
- **Game integration.** Use `createBundledServer({ pairedDevelopment: true, ... })` for a game that serves guest login, matchmaking and ticket recovery. Send the usual `takten:server-ready` IPC message with `server.url`. The bundled server acknowledges the public origin and uses it in `server.wsUrl(roomId)`. The dev observer follows `Platform.httpSend` for the configured API prefix and `/session`, `/matches` and `/rooms/:roomId/resume`. Use `Platform.connectSocket`, `createPlatformSocketNetTransport` and `joinGame` for the binary room connection. The game owns its login policy and recovery via `autoReconnect`.
- **Focus & local reconnect.** Click **Focus A** or **Focus B** to route device input to one peer at a time; switching focus releases held keys and pointers so the unfocused peer sends neutral commands. Click **Reconnect A** or **Reconnect B** to close only that peer's live WebSocket proxy bridge and exercise normal ticket-based recovery while the other peer continues playing.
- **Validation & isolation.** `--room-peers 2` requires a loopback `--host`, a configured `server.entry`, and the project's ordinary launch intent (rejecting `--no-server`, `--scene`, non-loopback hosts, and unsupported peer counts before binding ports). Signing keys stay in server processes; paired controls and dev IPC never enter Web, WeChat, or Douyin releases.
- **MCP automation.** `takten mcp` exposes `room_dev_start`, `room_dev_status`, and `room_dev_close` with the same project revision selection (`source`, `expectedRevision`), scoped handles, and teardown on close, idle expiry, or cancellation. A trusted local host can start a second stdio session with `takten mcp ./my-room-game --room-observer` and pass the run handle to `room_dev_status`. Only the owning session can start or close runs.

### Recordings

`takten run --record` records a run without input. To record a person, open `takten dev` with `?debug` and call
`engine.saveRecording()` in the console. `takten replay` then says whether the content (any scene, prefab or animation) or the code
(what a headless run contains) changed since.

The same command verifies exported Editor attempts and binary problem reports. The default project input includes accepted Editor changes when a session is attached. Use `--source disk` to verify saved inputs, or `--source session --expected-revision <revision>` to require a particular live snapshot.

```sh
takten run examples/cloudstep --steps 71 --record run.replay
takten replay run.replay examples/cloudstep --json
takten run examples/cloudstep --scene scenes/main.scene --steps 71 --record direct.replay
takten replay direct.replay examples/cloudstep --source disk
takten replay edited.takten-repro examples/cloudstep --json
```

`result.checked` gives inclusive boundaries `from` and `through`, or `null` if verification could not start. A cursor of 66 with an available end of 71 leaves five steps after the Editor's paused frame. The CLI checks the available end and reports a missing suffix. Raw step numbers identify the input consumed. Edited boundary numbers identify the state after applying edits on arrival.

| Verdict            | Exit | Meaning                                                                                         |
| ------------------ | ---- | ----------------------------------------------------------------------------------------------- |
| `verified`         | 0    | The initial state and every checked hash agree.                                                 |
| `reproduced-fault` | 0    | The recorded failing input reproduces the same fault at the expected step.                      |
| `invalid`          | 1    | Decoding or patch validation failed.                                                            |
| `incompatible`     | 1    | A setup field differs, such as the launch, code, content or layout.                             |
| `incomplete`       | 1    | A required hash, service result, failed input or part of the requested interval is missing.     |
| `initial-mismatch` | 1    | The first boundary already differs.                                                             |
| `diverged`         | 1    | The first differing step has expected and actual evidence, or the expected fault did not recur. |

The [report format](../../report/README.md#portable-reproductions) describes compatibility, budgets, evidence phases and permitted service observations.

`takten run --steps 600 --synctest 8` runs the last 8 steps again after every step and names the first field that then differs: state
outside the World, which a rollback does not undo. The game runs with `rollback: true` and without input.
It ends with the hash of a plain run.

### Tests

`createTestGame` starts the game in `bun test`, without a screen, from the project's `takten.json`, scenes and assets:

```ts
import { createTestGame } from "@takten/build/testing";

const game = await createTestGame(import.meta.dir, { seed: 5 });
const [hero] = game.entities(With(Hero));
game.hold("move.right");
game.step(60);
expect(game.app.world.get(hero, Transform2D).x).toBeCloseTo(240);
game.close();
```

- The game runs in the process of the test, so a test imports components, events and contracts from the game's own files.
- `hold(action)` presses the key that the player has for an action, until `hold(action, false)`. Directions are `move.left` and so on, and a wrong name fails with a list of all. For single devices, touches and gamepads there are `game.platform.input.emit` and `setGamepads`.
- `step(n)` runs simulation steps only. `frame(n)` runs display frames of one step each, with the UI, `onceEvent` and everything else that runs per frame; a pause or a hit-stop holds the steps in them.
- `goTo(step)` goes back to that step and forgets the later ones; input that is held stays held. `stateHash` is equal for equal states, and `app.world.snapshot()` and `restore()` work as everywhere.
- `recording()` is for `takten replay`: write it to a file to play the same run again. If the World jumped to a state the run did not step through, the recording starts there.
- Options: `seed`, `scene` (default `startScene`), `viewport`, and `configure`, which replaces the one of `src/main.ts`, e.g. to pass what the game reads from its address otherwise. With `record: false` there is no `goTo` and no `recording()`; use it for tests that run very many steps, or the same ones often, as a network session does.
- An asset that is missing fails the test. When a scene or prefab changed since `.takten/documents.ts` was written, `createTestGame` regenerates `.takten/documents.ts` and refreshes already-imported document exports in-place so the first test run passes; pass `{ frozen: true }` (or set `TAKTEN_FROZEN=1`) to fail with `StaleDocumentsError` when `.takten/documents.ts` had to be regenerated.
- In a fresh clone, run `takten types` once before `bun test`. Files named for a platform, such as `share.headless.ts`, are not picked here.
- To evaluate `.tsx` UI views with compile-time auto-reactivity in `bun test`, configure `[test]\npreload = ["@takten/build/tsx-preload"]` in `bunfig.toml` (included in `takten new` projects).

### Spatial sequence movies

```sh
takten movie . --sequence assets/sequences/intro.timeline.json --out intro.mp4 --source disk --json
```

The project must bind the selected timeline to the scene in `spatial.scene` and use `webAudio()`. Install `ffmpeg` with libx264 and AAC, plus `ffprobe`, on PATH. The output is a new file relative to the working directory. The Timeline editor uses the accepted session revision and writes to `.takten/exports/movies/`.

The defaults are `--size 1920x1080` and `--seed 2026`. The CLI and editor export at 30 fps, or at the sequence step rate for slower clocks. Both dimensions must be even and between 2 and 4096. Use an integer frame rate up to 120 and no higher than the game's step rate. A movie can last up to ten minutes at up to 240 simulation steps per second.

The game starts at step zero in isolated storage. The exporter runs every step through the last one before handoff, including steps between output pictures. The MP4 contains H.264 video in BT.709 and 48 kHz stereo AAC. Use `--json` for the selected revision, launch, frame and sample counts, each picture's step and state hash, and each audio source's scheduled step and sample. Interrupting a capture removes its temporary files.

### Verify a 2D platform room

Run `takten playtest [dir] --json` or call MCP `playtest`. Both read [playtest.json](../../../examples/landing-room/playtest.json) from the same snapshot as the game. Use `--mode inspect` to get the request and revision. Pass `--source` and `--expected-revision` to pin the next operation. The MCP fields are `source` and `expectedRevision`.

The default `search` starts each candidate from spawn using the game's `move.left`, `move.right` and `jump` bindings. Use `--target ledge --claim 33` to verify the first step of a three-step landing. A `witnessed` goal includes actual contact steps, input, verified replay, hashes and Web screenshots at spawn and landing. Decode `attempts[].recording` and `images[].png` from base64. Keep recordings and receipts outside the project. Replay a recording against its original revision with `takten replay file.replay [dir] --expected-revision <revision> --json`.

Read `result.verdict` on CLI and `structuredContent.verdict` on MCP. A successful tool call can report a failed goal. `failed` identifies a reproducible miss or contradiction. `--mode finite` restricts the model to the exact declared candidates and can prove `impossible-within-list` after exhausting them. `--mode headless` omits required visual evidence, so the report stays `incomplete`. The same verdict covers missing captures, unavailable replay, or exhaustion of the shared search budget (512 steps by default, `--budget` up to 2048) or the 8 MiB encoded artifact limit. See the [reference room and repair exercise](../../../examples/landing-room/README.md).

The room declares the fixed step rate, horizontal speed, gravity and jump velocity. `attempts[].controls` records a fresh replay up to each claimed jump with that press omitted. Those steps count toward the same budget. A lift must move up one pixel per step, reverse halfway through its declared period and return to its starting position before the report confirms its phase. Each checkpoint's `visible` list identifies the submitted entity, projected pixel and matching colour for the target and patrolling enemies.

### Scripted screenshots and `@takten/build/play`

`takten screenshot ./shots/arena.ts` (or `takten screenshot [dir] --script ./shots/arena.ts --out-dir ./artifacts`) runs a strongly-typed TypeScript scenario against `PlayedGame`:

```ts
import { defineScreenshotScenario } from "@takten/build/play";

export default defineScreenshotScenario(async (game) => {
  await game.waitForText("Play");
  await game.uiClick({ focusId: "play-button" });
  await game.waitForScene("arena");
  await game.frames({ actions: { "move.right": true } }, 30);
  await game.shot("arena.png");
});
```

`PlayedGame` exposes bounded conditional waits (`waitUntil`, `waitForText`, `waitForFocus`, `waitForScene`), deterministic stepping and UI/input helpers (`frames`, `goTo`, `entities`, `uiTree`, `uiFocus`, `uiClick`), and path-contained screenshot captures (`shot(relativeOutPath)` resolved inside `--out-dir`, `dirname(--out)`, or the current directory). All WebView, route, and server resources are released automatically via Effect `Scope` on success, timeout, or failure.

For programmatic capture scripts in a project, import `PlayedGame`, `defineScreenshotScenario`, `openPlayHost`, `captureScreenshot`, `takeScreenshot`, and `loadScreenshotScenario` from `@takten/build/play` (mapped in `.takten/tsconfig.json`).

### Assets

Game code names a file by its path inside the assets folder: `assets.texture("ui/icon.png")`, `platform.fetchText("rooms/1.json")`.
The generated code maps that to the file of the build (content-hashed on the web). A name that is not in the folder is an error.
Backends that load files on their own have to be given the platform's loader, e.g. `webAudio({ loadBytes })`.

`.takten/assets.d.ts` lists every path per asset kind, so that a wrong one is a type error. Use `takten types` to refresh the project copy. Selected previews and runs generate private copies.
Use `assets.byPath(kind, path)` for paths that come from data.
Images, sounds and fonts go by their extension; `glow.shader.json` is of kind `shader`, and so on for every `<name>.<kind>.json`.

### Subpackages

Mini games download their main package before they start, and the other packages when the game asks:

```json
"subpackages": { "boss": ["boss/**", "music/boss.mp3"] }
```

The patterns are relative to the assets folder, and an asset belongs to the first subpackage that matches. The game awaits
`platform.loadSubpackage("boss", onProgress)` before it asks for one of those files; until then they are an error on every target,
so that a missing call shows up in `takten dev` and not on a phone. That includes the `src` of an audio stream. Spawn scenes that
use them afterwards. Code is always in the main package, and no atlas page mixes packages.

The data of a scene is in the code, unless a subpackage names it:

```json
"subpackages": { "cave": { "assets": ["cave/**"], "scenes": ["scenes/cave.scene"] } }
```

```ts
await platform.loadSubpackage("cave");
const assets = app.get(Assets);
for (const { asset, path } of sceneAssets([providedScene(app.world, CAVE)]))
  assets.byPath(asset, path);
await assets.whenLoaded();
// From now on a system may call requestScene(world, CAVE) and the switch needs nothing more.
```

- `requestScene` before that throws and names the subpackage. Such a scene is not in `@project/documents`.
- Prefabs stay in the code, and so does the start scene.
- A build fails if a scene of a subpackage names an asset of another one, or the start scene one of any. It does not see what prefabs and maps name.
- When loading ends is not part of the simulation. A system that waits for it can act in another step in a replay, so let it reach the simulation as input. `takten run` and `takten replay` load the scenes of all subpackages before the first step.

WeChat (8.0.70 and later, on iOS and Android) can [download a subpackage early](https://developers.weixin.qq.com/minigame/dev/guide/performance/predownload-of-minigame-packages.html),
before or while the game starts. `preload` says which, and for which launches:

```json
"targets": { "wechat": { "preload": { "boss": { "platforms": ["iOS"], "query": { "room": "boss" } } } } }
```

Without `platforms` it is both, and without `query` every launch; with several entries in `query` all have to match. The game calls
`platform.loadSubpackage` as before. WeChat only does this for published versions, so the effect has not been tried; its DevTools plugin
for WeChat Mini Game subpackage preload configuration checks the rules before that.

#### From your own server

What does not fit into the packages can be on a server. Games call `platform.loadSubpackage` as before:

```json
"remoteUrl": "https://cdn.example.com/my-game/",
"subpackages": { "cave": { "assets": ["cave/**"], "scenes": ["scenes/cave.scene"], "remote": true } }
```

1. `takten release --target wechat` writes the files to `dist/wechat-remote`, next to the package. The names are hash and size of the content, so one folder on the server can serve all versions and both hosts. The folder has the files of the last successful build. Let them be cached for good (`Cache-Control: public, max-age=31536000, immutable`).
2. Copy them to `remoteUrl`, before the build. `takten upload` asks the server for every file first, and stops if one is missing.
3. List the domain for `downloadFile` in the console of the host. It needs HTTPS.

The names are part of the code. A version always gets the files it was built with, and new content needs a new version. Files of a version that is still played have to stay; `remote` in the manifest of its archive lists them.

A game keeps the files on the device, so a later start needs no network for them. Files that the version does not use are deleted before the first download. WeChat allows 200 MB for all files of a game.

A download is tried again for a minute, at once when the device is online again, not while the game is in the background, and not for an answer like 404. Meanwhile the progress has a `problem`. Each file is checked against its name. After that `loadSubpackage` fails with a `DownloadError`, and can be called again; files that arrived are kept:

```ts
import { DownloadError } from "@takten/platform";

try {
  await platform.loadSubpackage("cave", ({ loaded, total, problem }) => {
    showProgress(loaded / total);
    showNoConnection(problem !== undefined);
  });
} catch (error) {
  if (!(error instanceof DownloadError)) throw error;
  showRetry(error.problem); // "network", "server" or "storage"
}
```

- On the web, in `takten dev` and in all other tools, `remote` changes nothing.
- WASM has to be in the package, so it cannot be in such a subpackage.
- Unverified: everything on a phone. It was tried with a stand-in for WeChat and a local server. For Douyin, the path `ttfile://user` and the API come from the documentation of mini programs.

### Package sizes

`budgets` are the project's own targets, `main` for the main package and `total` for all of them together. Exceeding one is a warning.
Exceeding the host's limit fails the build. Both messages show the two numbers, what is left or over, and the largest files;
`takten audit` shows them for every build.

| Host                                                                                                                  | `main` | `total` |
| --------------------------------------------------------------------------------------------------------------------- | ------ | ------- |
| [WeChat](https://developers.weixin.qq.com/minigame/dev/guide/base-ability/subPackage/useSubPackage.html)              | 4 MiB  | 30 MiB  |
| [Douyin](https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/guide/dev-guide/bytedance-mini-game) | 4 MiB  | 20 MiB  |

Read in December 2026. The documents do not define M, and the check uses 1024 × 1024. If a host accepts more from your account, set
`"limits": { "main": ..., "total": ... }` next to `budgets`. The upload tool has the last word.

### Friend leaderboards

Mini-game hosts let only a separate script, the open data context, read friends' scores. `"openDataContext"` in `takten.json` names it:
`"@takten/platform-services/open-data"`, or `"./src/openData.ts"` for one of the project's own. Mini-game builds bundle it apart from
`game.js` and declare it in `game.json`.
Without it games have no `Leaderboard`.

### Platform differences

- `import.meta.env.PLATFORM` is `"web"`, `"wechat"`, `"douyin"`, `"native"` or, in `takten run`, `"headless"`. Builds replace it with the literal and drop the branches of other platforms.
- `import.meta.env.BUILD_ID` identifies a release by its code, scenes, published asset names and imported WebAssembly modules. It is "dev" outside releases. The native executable and `native.json` share this ID. Native assets use content hashes in their packaged filenames. Load them by their logical paths through the platform.
- `targets.<host>.highPerformancePlus: true` turns on the host's high performance+ mode on iOS. Not tried on a device yet.
- `import "./share"` uses `share.wechat.ts` in a WeChat build if there is one, and `share.ts` otherwise. It looks in the folder of the entry file and below. The same goes for the other names above.

### Oldest clients

Games run on iOS and Safari 15.5, Chrome and Android WebView 94, and Firefox 93, or newer. In WeChat that is base library 2.25.3, to be set as the minimum in its console. So they can use the JavaScript library of ES2022, such as `at` and `Object.hasOwn`, but not `findLast`, `toSorted`, `structuredClone` or `Promise.withResolvers`.

- iOS 15.5 is the first with a WebGL2 that works, in Safari and in WeChat's high performance mode.
- On Android, WeChat's own engine can be as old as Chrome 66, but the base library adds what is missing, see [its list](https://github.com/wechat-miniprogram/miniprogram-compat). `WeakRef` is not in it, so ask for it first. The build turns newer syntax into ES2018 for mini games.
- Douyin does not say which engines it uses. Not tried on old phones yet.
- **WebAssembly:** `box2d.wasm` only has what the first version of WebAssembly has, so it fits all of these. Rapier also needs bulk memory, conversions that saturate and sign extension, which are in iOS 15.1, Chrome 75 and Firefox 79. So it does not load in a WeChat on Android whose engine is older than Chrome 75; use Box2D for those. Neither uses SIMD, which iOS has from 16.4 on. No check reads the WASM files of a project.

Two checks look for what is newer:

- **Types, in `takten check`:** `.takten/tsconfig.game.json` covers what ships, which is the entry, files for one platform such as `share.wechat.ts`, the start screen and the open data context, with everything they import. It knows ES2022 and nothing of Bun. Tests, `*.headless.ts` and other code that does not ship can use all of Bun. It reads every `*.d.ts` of the project, but not the `types` of your `tsconfig.json`: name such a package in a `*.d.ts`, with `/// <reference types="minigame-api-typings" />`. None of them may name `bun` in that way, also if only scripts need it: the check would then know all of Bun. Your editor uses `tsconfig.json`, which is for both, so it does not mark what is too new.
- **The finished scripts, in every build:** they contain the installed packages, Pixi too. The build fails with the file and line of static functions such as `Object.groupBy`, newer classes, methods with a name of their own such as `toSorted`, static blocks of classes, and lookbehinds in regular expressions. It leaves such methods in TypeScript files to the types.

What the second one gets wrong:

- A file that asks for something once may use it everywhere. It asks with `typeof x`, `"x" in y`, or by reading it without a call.
- It does not find methods with common names (`with`, `union`, `transfer`), calls by a computed name or through `globalThis`, newer flags and groups in regular expressions, and newer browser functions outside the language, such as `OffscreenCanvas`. Nobody checks the latter in TypeScript either.
- It also reports a method of a package's own class if the class is in another file, and a function or a lookbehind that is only tried, with `try` and `catch`.

### Engine packages

`@takten/*` and `@takten/ecs` always resolve to the engine this CLI belongs to; a project does not install them.
`src/authoring.ts` runs with the tools' own engine, so its commands and errors are theirs. A tool keeps the engine it started with: once a file of the engine that `src/authoring.ts` imports changes, `takten dev` and the editor say which and refuse to go on until they are started again.
Projects inside this repository's workspace (`samples/`) also need a `package.json` that lists them, for the repository's own typecheck.

## Field sources and edit impact

From a project directory (or replacing `examples/cloudstep` with your project path), inspect a field's override chain and preview a shared prefab edit:

```fish
echo '{"file":"scenes/main.scene","entity":"gate","component":"Transform2D","field":"x"}' | bun run takten explain - examples/cloudstep --json
echo '{"commands":[{"name":"component.set","input":{"file":"prefabs/lamp.prefab","entity":"lamp","component":"PointLight2D","fields":{"range":560}}}],"limit":2}' | takten impact - ./my-game --json
```

MCP tools `explain` and `impact` take the same JSON objects. Use `source` in MCP or
`--source` on the CLI to select `disk` or `session`. The default follows an attached
Editor. In the Inspector, open the field's source button to inspect contributions,
preview a local value, revert an override or review a shared change. Each occurrence
opens its owning layout and part.

`explain` returns the effective and inherited values, sources in precedence order
and applicable commands. `impact` lists direct file writes separately from changed,
protected, added, removed and ownership-only scene items. Send the same request
with `nextCursor` as `cursor` until it is absent. A page contains up to `limit`
entries (default 50, maximum 100) and the response limit is 512 KiB. When the scan
reaches `maxEntities` (default and maximum 100000), `complete: false` marks partial
totals, even on an empty page. A changed revision or request invalidates the cursor.
Start again and review the new results. To commit, pass the same commands with the
reviewed `expectedRevision` to MCP `edit` or `takten apply`.

## Authoring scripts

Place a trusted TypeScript module under `scripts/` with the suffix `.author.ts`. Its default export takes a frozen view of editable file text (project-relative keys), the opaque revision, JSON arguments and an unsigned 32-bit seed. Return ordinary command calls. The type uses the wire inputs of the built-in commands, the project's commands and the commands of its data kinds. Preserve the inferred types of definitions in `src/authoring.ts` when registering custom commands.

```ts
import type { AuthoringScript } from "@takten/commands";
import type * as project from "../src/authoring";

const place: AuthoringScript<typeof project> = ({ seed }) => [
  { name: "entity.create", input: { file: "scenes/main.scene", entity: "key-" + seed } },
];
export default place;
```

From a project directory with `scripts/place-lamps.author.ts`, preview an authoring script. Save the plan outside the project so writing it keeps the reviewed revision valid. Read the plan before applying it.

```fish
set plan (mktemp)
echo '{"script":"scripts/place-lamps.author.ts","seed":7,"args":{"spacing":160}}' | takten script - ./my-game --trust-scripts --json > $plan
cat $plan
takten script $plan ./my-game --trust-scripts --apply --json
```

In the Editor, open **Preview Authoring Script** from the command palette, choose the module and seed, then inspect the plan. Start MCP with `takten mcp [dir] --trust-scripts` to enable `script_preview` (same JSON input) and `script_apply` (pass the result as `plan`). The host grants trust. A request can only name a module inside that project. Preview runs trusted project code with local privileges for up to two seconds. The limits are 1,024 commands and 1 MiB of result data. Keep the script free of side effects. Undo covers returned commands only.

Preview uses the open Editor's accepted edits by default and saved files when offline. Select `--source disk` for a read-only preview alongside an open Editor, or `--source session` to require a live owner. Use `--expected-revision <revision>` to check the input before the script runs. Preview JSON and MCP accept `source` and `expectedRevision` alongside `script` and `seed`. CLI flags take precedence over preview JSON.

Apply uses the plan's source and revision. Optional CLI flags or MCP fields alongside `plan` must match both. A disk plan requires a closed Editor. To commit while attached, preview again against the session. A session plan requires the same live owner. If the scene, script or an imported dependency changes, review a fresh plan. Stale requests report `CONFLICT` and `currentRevision` in CLI JSON `problems` and MCP `_meta["takten/sessionError"]`.

The plan records `input`, `source`, `revision`, dependency identity (`sourceHash`), exact `commands`, `affectedFiles`, changed `paths`, `skipped` matches and `conflicts` with current and proposed values. Apply checks the plan ID, dependencies and revision and submits the reviewed batch once. Its receipt gives the operation, base and resulting revisions, changed files, pending saves, moves and `replay` on a retry. An open Editor keeps the changes unsaved as one undo step. Standalone edits save to disk. A failed command reports its zero-based index.

For repeatable placement, use stable file and entity IDs with `entity.create` or `prefab.instantiate`. Apply once, adjust one light and add a decoration. Preview again with the same input. Eleven matches are skipped and the adjusted light stays protected. An empty plan creates no history. To restore that light, select it in the dialog or add `"replace":[{"file":"scenes/cellar.scene","entity":"hall-lamp-3"}]` to the preview input, inspect the new batch and apply. Undo restores the adjustment. Keys omitted by the script stay in the scene. Other commands, including explicit updates and deletes, follow their ordinary editing semantics.

## Editing from outside the editor

`takten apply` takes the commands of [`@takten/commands`](../../commands/README.md). Together they are one undo step, and if one fails nothing changes:

```json
{
  "label": "Add a lamp",
  "commands": [
    {
      "name": "entity.create",
      "input": { "file": "scenes/main.scene", "entity": "lamp", "preset": "sprite/sprite" }
    }
  ]
}
```

If the project is open in the editor, the edit appears there, made by an agent, and stays unsaved. Otherwise the files are written.

Preview with `takten apply edit.json --dry-run --json`. Apply the reviewed batch using the returned `--source session` or `--source disk` and `--expected-revision <revision>`. Disk input supports inspection while an Editor owns the project. Commit through the live session while attached. To retry a commit, keep the original label, commands, source, revision and `--idempotency-key <key>`. The project retains the 256 most recently used keys. Live retries require the same session owner.

An import can be refused until somebody changes a document, e.g. a clip that shows a picture its drawing has lost. `takten build` and `takten release` fail then. `takten apply` and the tool `edit` still work: they run the import again after the edit, and say what is still refused.

`asset.rename`, `asset.add` and `asset.delete` each have to be the only command of an edit, because they move files. They move them at once, also while the editor is open. A rename also saves the documents that name the files, but not what is unsaved in them. Undo in the editor only takes back what you did there yourself, so to take back the rename of an agent, rename the file again.

`takten mcp` lets agents work on a project. To add it to Claude Code:
`claude mcp add my-game -- <path to>/tools/cli/src/main.ts mcp <path to project>`.

- `list`, `read` and `edit` default to accepted Editor edits while attached. Use `source: "disk"` to inspect saved files. Request `list` with `{"includeSources":true}` for file owners, editing commands, prefab occurrences and regeneration inputs. `read` returns CSV with LF line endings for managed tables and JSON for other files. Its MCP `structuredContent` includes the source, revision, conflicts and file content.
- Preview an `edit` with `dryRun: true`, then send the same batch with `expectedRevision` from the preview. A stale commit reports the current revision. Review `list` and pass the exact `files` and `expectedRevision` to `save`. For files with multiple authors, include their complete `contributors` lists from the review. Saving a subset of an atomic update fails with the remaining required paths.
- `explain_tiles` says why a cell of a tile map has its tile under the rules of a `*.wfc.json` file. Only projects with the command `wfc.generate` have it.
- `check`, `run`, `run_start`, `screenshot`, `audit_render` and spatial queries take `source` and `expectedRevision` with the same defaults as the CLI. `check` with `frozen: true` requires disk input.
- `run` simulates steps without input. `screenshot` and `run_picture` return a PNG and identify the step, state hash, cameras and snapshot in `structuredContent`. Spatial queries retain `source` for `scene` or `run` and report the project input under `snapshot`. A query with a `run` handle uses that handle's revision.
- `run_start` starts the game with its real renderer and returns a handle. Nothing moves until `run_frames`, which also holds actions by name and keys, and taps the screen. `run_entities` reads components, `run_picture` shows the screen, `run_back` goes back to an earlier step to try something else, and `run_close` ends it. Answers contain what the game logged since the last one, with positions in the source files.

A run uses the files as they were at its start. At most four are open, and each closes after ten minutes without use. Pictures need nothing on macOS, and an installed Chrome elsewhere.

## Plugins

Plugins extend the tools, never the game: they run in Bun, and a build refuses a game that contains `@takten/build`, `@takten/tools-host`, or a plugin of `takten.json`.
They are Effect `ToolPlugin` modules created with `definePlugin` from `@takten/tools-host`, listed in `takten.json` in the order they load:

```json
"plugins": [
  { "use": "@takten/build/atlas", "config": { "maxImageSize": 256 } },
  { "use": "./plugins/levels.ts", "config": { "maxBytes": 20000 } },
  { "use": "some-installed-package" }
]
```

Nothing is downloaded: a package has to be in the project's `node_modules`. `effect` and `@takten/*` come with the tools, also for installed packages.

```ts
import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import { CliRegistryService, definePlugin } from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/cli";

export default definePlugin({
  name: "levels",
  requires: [AssetsServiceKey, BuildServiceKey, CliRegistryService],
  Config: Schema.Struct({ maxBytes: Schema.Int.check(Schema.isGreaterThan(0)) }),
  layer: (config) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        const build = yield* BuildServiceKey;
        const cli = yield* CliRegistryService;
        yield* assets.importer("levels", {
          kind: "level",
          extensions: ["level"],
          async convert({ path, content }) {
            const rows = (await content.text()).trim().split("\n");
            return { name: `${path}.json`, content: new Blob([JSON.stringify(rows)]) };
          },
        });
        yield* build.check("level-size", ({ files }) =>
          files
            .filter((file) => file.asset?.endsWith(".level") && file.bytes > config.maxBytes)
            .map((file) => `${file.asset} is too big`),
        );
        yield* cli.register(
          Command.make("levels", {}, () => Effect.sync(() => console.log("levels!"))).pipe(
            Command.withDescription("list the levels"),
          ),
          "levels",
        );
      }),
    ),
});
```

| Service              | Plugins add                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CliRegistryService` | `register(command, owner?)` with an `effect/cli` `Command.make(...)`. Found when `takten` runs in the project's folder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `AssetsServiceKey`   | `importer(name, { extensions, kind?, convert? })` for single files, also in `dev` and `run`; `combine(name, step)` for many files at once, in release builds only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `BuildServiceKey`    | `check(name, output => problems)`. A problem fails the build unless it is `{ severity: "warning", message }`; `audit` reports both. Instead of a text it can be an object with `severity`, `message` and the place: `file`, `line`, `path`, `entity`, `fix`, as in `--json`. `before(name, project => …)` runs before the files of the project are read, also in `takten dev`, to write some of them from others; it has to leave a file alone that is right already. `owned(name, file => reason)` says why such a file cannot be renamed. `module(name, { source(project) })` writes a module that games import as `@project/<name>`. `file(path, { content(code) })` adds a text next to `index.html` or `game.js`, made after bundling; games read it with `platform.fetchText(path)`. |
| `AuditServiceKey`    | `check(name, input => findings)`, for what should be reported without failing a build.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ServerServiceKey`   | `route(path, handler)` and `socket(path, handler)` on the server of `takten dev`. A path can end in `/*`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ProjectServiceKey`  | `current`, the open project; `watch(listener)` / `subscribe()` / `changes` for changed files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

- What a plugin adds disappears automatically when its `Scope` closes on unload. Wrap anything else it starts in `Effect.acquireRelease` or `Effect.addFinalizer`.
- `takten dev` reloads the project's plugins when `takten.json` or a file of a local plugin changes. Files outside the project folder need a restart.
- A plugin is bundled before it runs, so `import.meta.dir` is not its folder. Read the project root from `ProjectServiceKey.current`.
- For types, put `{ "extends": "../.takten/tsconfig.plugins.json" }` into `plugins/tsconfig.json`.
- A new service is a `Context.Service` tag provided by a `definePlugin` `Layer` (`provides: [PanelsServiceKey]`). A `ScopedRegistry` from `@takten/tools-host` inside it gives its entries the same `Scope`-bound lifetime rule.

### `@takten/build/atlas`

Packs images into pages in release builds; `dev` and `run` use the loose files. The game still asks for `texture("hero.png")`, or a cell of it.

| Config                             | Default                               |                                                                                                                           |
| ---------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `groups`                           | `{ "main": { "include": ["**/*"] } }` | Images of a group share pages; the first group that includes one gets it. `exclude` and the packing options are optional. |
| `maxImageSize`                     | 512                                   | Images with a longer side stay loose.                                                                                     |
| `padding`, `extrude`, `maxSize`    | 2, 1, 2048                            | Pixels.                                                                                                                   |
| `formats.web`                      | `{ "type": "webp" }`                  | `webp`, `avif` or `png`; lossless unless `quality` is set.                                                                |
| `formats.wechat`, `formats.douyin` | `{ "type": "png", "palette": false }` | `palette` reduces a page to 256 colours.                                                                                  |

Exclude images that repeat across a surface, and images that code loads as a file and not as a texture. Transparent borders are not trimmed. An image that is stored rotated (EXIF) is refused.

### `@takten/build/images`

Converts images per target, e.g. for mini games, which do not accept webp. `takten build` prints the sizes before and after.

```json
{
  "use": "@takten/build/images",
  "config": {
    "web": [{ "include": ["photos/**"], "to": "webp", "quality": 85 }],
    "wechat": [{ "include": ["backgrounds/**"], "to": "jpg", "quality": 85 }, { "to": "png" }]
  }
}
```

The first rule that includes an image applies. Without config, mini games get webp and avif files as png, and the web is left alone.

The plugins for fonts and sounds, `@takten/media/fonts` and `@takten/media/audio`, are described in [tools/media](../media/README.md).

## Mini games

On WeChat and Douyin, `game.js` opens the start screen and loads the engine and game entry from
`subpackages/runtime/game.js`. If the project already uses that package name, the build selects a free name such as
`runtime-2`. Both scripts use ES2018 without `eval` or `new Function`. Pixi's generated functions are replaced by
`pixi.js/unsafe-eval`. File types the host does not accept on upload (`.webp`, for one) fail the build.
On Douyin `x.wasm` ships as `x.wasm.br`, the only form it loads; the game still asks for `x.wasm`.

Packages can bring WASM along, on every target:

```ts
import file from "./physics.wasm"; // a path for the platform, not the bytes
const instance = await platform.loadWasm(file, imports);
```

The build copies the file to `assets/wasm/` in the main package if the code that uses it is in the game, and counts it like any other file.
File names have to be unique in a game.
