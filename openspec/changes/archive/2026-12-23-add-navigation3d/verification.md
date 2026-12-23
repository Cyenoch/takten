# Spatial navigation verification

## Map and query qualification

The navigation runtime and the build tool pin navcat 0.4.1 and mathcat 0.0.12. The offline probe used two 10 × 10 m squares at Y = 0 and 4, two triangles each, 0.2 m horizontal cells, 0.1 m height increments, 0.4 m radius, 1.8 m height, 0.3 m climb and a 45° slope limit. The two independent bakes produced identical 14,012-byte meshes before adding the link.

From (2, 0, 2) to (8, 4, 8), a 0.6 m search tolerance located both ends. Without a link the search stopped on the lower level. A directed link from (5, 0.1, 5) to (5, 4.1, 5) gave a complete five-node path. Reverse travel and filtering out the link yielded partial paths. Eight single-node updates returned the same sequence before and after JSON round-trip. The Takten API requires explicit partial-path opt-in. Its default reports unreachable for those two requests.

The 128-point adversarial corpus compared ordered polygon references, projections, each sliced open list with scores, final paths and straightened points. Bun, Chrome JIT, Bun AOT and the two isolated mini-game host simulations emitted identical 480,233-byte traces of 5,473 records. Forbidden math and random calls were instrumented to throw during queries.

The physical fixture in `packages/tools/build/src/navigation3d.test.ts` also exercises rotated prefab occurrences, area boundaries, a longer low-cost detour, low headroom, slope and tessellation limits, overlapping areas, ambiguous projections and zero-length links. Positive ground cost, distinct endpoints and nonnegative surcharges rule out zero-cost cycles. A changed clearance profile rejects an old checkpoint.

## Work and restore cost

Bun 1.5.0 on the development Mac. The 500-request fixture disables motion and avoidance. It measures route scheduling independently of the physical patrol.

- A cap of three starts and sixteen node expansions per step served all 500 requests in 250 steps. Measured maxima were two starts, sixteen expansions and 498 waiting requests. The run used 500 starts and 4,000 expansions. Retries, exhaustion and repeated expansions stayed at zero. The snapshot occupied 1,092,336 bytes.
- With one expansion per step, every unfinished slice restored into a fresh app and produced the same work, route completion step and world hash as the uninterrupted run. The seven intermediate world snapshots ranged from 8,500 to 9,420 bytes. The largest active frontier was 1,288 bytes. A frontier reserves at most `8 × (14 + 11 × nodes)` bytes, or 90,224 bytes at the default 1,024-node limit. Agent storage separately bounds the corridor and corner list at 32 entries each.

The following timings in milliseconds cover 1,000 samples after 100 warmups under concurrent development workloads.

| Operation                |  Median |     P99 |
| ------------------------ | ------: | ------: |
| Restore the world        | 0.00242 | 0.11088 |
| First step after restore | 0.00921 | 0.55467 |
| Pack the search          | 0.00229 | 0.00733 |
| Unpack the search        | 0.00088 | 0.00396 |

## Motion and perception

A Rapier capsule crossed a 2 m gap between fixed ledges with a 5 m/s jump. The action owned movement in flight. A supported landing returned control to navigation, which reached the final target. Removing the agent invalidated the old action and preserved a newer manual claim. Displacing either participant in a narrow doorway to another deck cancelled the wait. The same fixture checks the requested velocity against the motor’s current committed response.

The spatial sight fixture includes a solid floor, a sensor, vertical view limits, equal-distance identities and recycled entity slots. Lampwright compares gameplay hashes, wake timing, remembered lamp origin and target memory with normal and muted output. At least one guard heard the lamp by step two. Budgeted path hearing starts from the original sound position. The unbudgeted planar path retains its existing timing.

With one candidate and one ray per step, two occluded targets repeatedly exchanged distance order. The remaining visible target was still sampled. The hearing regressions cover component replacement, loss of hearing, motion across a wall and a change of level during a search. A listener must still be eligible when the search finishes.

The scheduler regressions cover a blocked landing with zero retries, fairness at the lift, an unrelated link toggled every step, 183 frozen steps and losing the current floor. Direct hearing retained all three noises at steps 0, 30 and 60 while a path search was pending. The path scheduler uses two active searches per dimension. On a 256 × 256 grid, 32 sequential searches reused the first 2.25 MiB workspace. Two overlapping searches used 4.5 MiB. Across 25 steps, median query time fell from 1.41 to 0.52 ms and the maximum rose from 10.24 to 12.45 ms.

A three-listener path test used a four-node budget. When one of two searches completed, the waiting listener used the freed slot in the same step before a second noise could take priority. All three listeners heard the first noise within its two-step lifetime. Restoring the pending searches reproduced the step hashes.

## Sunshift patrol

The integrated run used Bun 1.5.0, deterministic Rapier 0.21.0, seed 42, a 1280 × 720 viewport and the 432-step delivery route. Run `bun examples/physics3d/scripts/record.ts --patrol --clients` from the repository root. The recorder presses and releases P before the first step. All 32 workers were walking at the last step. Per-worker travel measured by summing successive horizontal displacements ranged from 4.589 to 5.238 m.

| One step of the delivery | Peak |
| ------------------------ | ---: |
| Route starts             |    8 |
| Expanded route nodes     |   25 |
| Waiting requests         |   24 |
| Observer scans           |    6 |
| Sight candidates         |   33 |
| Sight rays               |    4 |
| Expanded hearing nodes   |   16 |

Retries, repeated work and exhausted searches stayed at zero. The encoded map used 24,767 bytes. The world snapshot grew from 103,916 bytes before dispatch to 305,816 at delivery. These are serialized sizes. The cold run and the first warm run exceeded the 60 Hz frame interval on some steps.

One Bun process ran the route four times during concurrent development. Each run created a new game, disabled recording and timed only the 432 calls to `game.step()`. All four runs produced the same state hash, work peaks and travel range. The three warm runs kept the process and JIT alive. These measurements exclude display, audio output and mobile hardware.

| Run    | Median ms | P99 ms | Maximum ms | Steps over 16.67 ms |
| ------ | --------: | -----: | ---------: | ------------------: |
| Cold   |      2.16 |  37.67 |     128.44 |                  13 |
| Warm 1 |      1.41 |  10.49 |      17.82 |                   1 |
| Warm 2 |      1.30 |   6.89 |       9.90 |                   0 |
| Warm 3 |      1.19 |   7.06 |      14.52 |                   0 |

The CLI, Chrome replay host, macOS WebKit screenshot scenario and built Bun server matched all 432 steps. The WebView also completed the restart interaction. The isolated WeChat and Douyin host simulations loaded the packaged WASM and checked all recorded events. Both reported `verified` and `lit`. The server and both clients agreed with the recorder on 102 events, digest 3771700141 and final state hash 2691785815. Mini-game graphics and audio callbacks were simulated. In a separate network run a spectator joined during pressure plate contact, recovered all 32 workers and matched more than 300 subsequent hashes and all later contact events.

### Web release size

This paired comparison predates the scheduler fixes. The [integrated outputs](../../../../examples/physics3d/README.md#build-outputs) include the subsequent changes. The control was a copy of the same harbor with the patrol input, crew visuals, navigation recipe, navigation and perception plugins and their registrations removed. Both builds used the same collision, courier, rendering, audio, scene and source assets. The asset and content hashes matched. The gzip measurement sums each JS file compressed separately at level 9.

| Bytes                 |   Control |    Patrol | Increase |
| --------------------- | --------: | --------: | -------: |
| Full Web output       | 6,223,706 | 6,317,845 |   94,139 |
| JavaScript            | 2,806,740 | 2,898,649 |   91,909 |
| JavaScript after gzip |   852,159 |   879,894 |   27,735 |

The production bundle attributed 24,080 bytes to navcat runtime queries, 1,515 to mathcat, 18,416 to spatial navigation and 2,101 to spatial AI. The offline generator and navigation inspector were absent from the runtime. The 1,171-input Lampwright client included Box2D and excluded navcat, mathcat, spatial navigation, spatial AI and Three.

## Publication

The [generation tests](../../../../packages/tools/build/src/build.test.ts) interrupted a bake after the collision catalog had been read. Editing its recipe kept the previous map and catalog intact. The CLI reported a failed generation when no valid output existed. Editing an imported profile under `config/`, the main authoring module or the scene invalidated a pending page. A clean regeneration updated the digest.

With the published map still at radius 0.12, removing the input manifest and changing the imported radius to 0.14 during generation made both `types` and `types --check` exit 1. The previous map stayed intact. A stable rebuild published radius 0.14 and restored a clean check. The v3 manifest also rejects missing groups, malformed JSON and invalid hash value types.

A separate CLI process regenerated the project from a write notification after removal of `.takten`. Its collision module, map and manifest matched a clean build. An unchanged first page returned HTTP 200 twice even when an independent CLI took ownership of the disk output. A read-only map or manifest caused rollback to the last good pair.

## Editor and inspection

In the browser editor at 5120 × 2880, forward and reverse queries produced complete and partial routes respectively. A draft floor edit changed the map digest. Undo restored it. The paused playtest at step 928 showed an open lift and sight evidence. Rewinding to step 616 showed a closed lift, 24 waiting requests and noise evidence. Returning to step 928 reproduced the readings. Overlay inspection preserved selection, scheduler counters and state hashes. CLI and MCP checks covered authored and live queries, stale cursors and two clients inspecting the same paused run.
