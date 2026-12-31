# Two-phase occlusion verification

Tested on December 31, 2026 in the integration checkout on Apple M5 Pro, macOS 27.2.1, Bun 1.5.0, Three 0.188.0 and Chrome 159.0.8154.113. The WebKit and Chrome columns are independent runs of the production pixel entry point.

| Group                      | WebKit GL2 | WebKit GPU | Chrome GL2 | Chrome GPU |
| -------------------------- | ---------: | ---------: | ---------: | ---------: |
| `spatial-hiz`              |      31/31 |      31/31 |      31/31 |      31/31 |
| `spatial-occlusion`        |      31/31 |      37/37 |      31/31 |      37/37 |
| `spatial-reflections`      |      28/28 |      28/28 |      28/28 |      28/28 |
| `spatial-shadows-local`    |      10/10 |      10/10 |      10/10 |      10/10 |
| `spatial-shadows-cascades` |      11/11 |      13/13 |      11/11 |      13/13 |

## Reproduction

Run from the checkout root, substituting the group names in the table. The last command takes a local Chrome launcher that accepts the original argument list.

```sh
bun packages/backends/render-pixi/pixels/run.ts spatial-occlusion
bun packages/backends/render-pixi/pixels/run.ts spatial-occlusion --webgpu
bun packages/backends/render-pixi/pixels/run.ts spatial-occlusion --chrome
env BUN_CHROME_PATH=/path/to/chrome-hardware bun packages/backends/render-pixi/pixels/run.ts spatial-occlusion --chrome --webgpu
```

Bun's headless Chrome launch included `--disable-gpu`. The default Chrome WebGL2 runs used those arguments. Chrome WebGPU required a local launcher that removed only that argument and executed the installed Chrome binary. The independent WebGPU scene requires a hardware adapter and requests a device with an empty optional feature list. The launcher used on macOS was

```zsh
#!/bin/zsh
exec '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' "${(@)argv:#--disable-gpu}"
```

## Observations

- The settled 257 × 145 camera skipped one batch of 500 props behind a tagged wall at 1× and 4× MSAA. Moving the camera behind the wall produced the same display pixels as direct rendering on the first submitted frame. The test captures the canvas before awaiting diagnostics to avoid replaying the camera.
- A heightfield tile hid a packed box, cylinder and sphere. A cut under the tile revealed all three immediately. Two independent views swapped positions with SSR, weighted transparency and a stencil aperture. Each 96 × 96 view used 30,680 bytes for paired depth and 15,340 for nearest-only depth. The paired path added one opaque render pass. Switching both cameras off retired all 16 WebGPU visibility buffers.
- Standard and reversed depth ran through actual render targets. Full-frame comparisons covered partial visibility, bounds enclosing the camera, a moving bone and a displacement map. Only the test reads indirect commands after submission. Both instance counts were zero behind the wall. Reordering 66 meshes sharing one geometry crossed history words and workgroups, and all 66 emitted instances in phase two.
- Local and cascaded shadow checks retained off-screen casters that reach a visible wall and removed unreachable members. The additional `spatial-lighting-casters` suite passed 28/28 in WebKit on both backends and in hardware Chrome on both backends. The original default Chrome WebGL2 run exposed a vertex alpha cutoff discrepancy with camera occlusion disabled. After the mask changes in the integration checkout, the expanded default Chrome WebGL2 suite passed 30/30.
- The focused render, batching, authoring and diagnostic unit suites passed 85 tests with 1,603 assertions. Camera, view and render diagnostic tests passed another 20 with 233 assertions. The spatial build selection check passed 80 assertions. The change passed strict OpenSpec validation.
- The WebGL2 test sampled JavaScriptCore heap counts across 2,048 warmed calls. A separate local CPU measurement used the same 500-prop arrangement, one plane and one instanced batch. After ten warm-up rounds, 41 rounds of 128 select/restore pairs measured 0.040 ms median and 0.048 ms p95 per pair. This measures software selection only. It excludes GPU time, dynamic scene updates and the cost of projecting hundreds of independent batches.

## Batch and animation regressions

The pixel runner converts a rigid animated glTF gate, bakes the clip and loads the published model with its VAT. The gate's root stays still while its child slides sideways. WebGL2 originally left a black pixel at the center because the rest mesh hid a green prop. After the fix the prop appears on the first open frame, matching direct submission across the full image. WebGPU reports the reveal in phase two. A reflected prop also checks individual fallback attribution.

The original WebGPU frame, view and resource reports each counted 1,000 submitted instances for a 500-member batch. They now each report 500 and one logical color submission on the hidden, cut and visible frames. A settled hidden frame issues four native commands for the wall and prop batch, with zero instances in both prop commands and 500 skipped members. Each subsequent camera view issues two commands for the prop batch. The cut uses phase two, the next frame phase one. The direct control reports the same submitted membership and one batch draw. Both native callbacks still run. Triangle counts remain unavailable for indirect batches.

In all four browser/backend combinations the related `spatial-submission-costs`, `spatial-batching-static`, `spatial-batching-skin` and `spatial-batching-vat` groups passed 3, 15, 16 and 14 checks respectively. The focused unit run passed 165 tests and 2,852 assertions across nine files.

## Implementation boundaries

Three r188's `MeshletDrawingPipeline` filters out skinned, batched and morphing meshes and owns separate depth storage. Its native `BatchedMesh` path iterates ranges before the indirect draw branch. Takten uses the existing packed geometry proxy and its camera-specific `compact` method, plus Three's public render-object callback and geometry indirect bindings. CPU frustum or ray-query libraries cannot supply the current-frame GPU depth and indirect submission needed here.

The GPU compacts in-frustum work into an indirect compute dispatch. Each material binding keeps a fixed draw slot. A zero instance count skips vertex processing while the CPU still submits the command. Counts cover complete batches. A new or resized view starts conservatively visible. WebGPU keeps both visibility phases on the device. Only an explicitly requested diagnostic schedules a nonblocking copy of four counters per view into the existing asynchronous sample.

SSR already has a full-depth surface prepass. A paired reduction reads that surface for nearest depth and all first-pass samples for farthest depth. Turbid water without SSR refreshes the nearest hierarchy from the final opaque snapshot. WebGL2 uses integer render targets holding the exact floating-point depth bits for sampled effects and a current-camera software raster for occlusion.

The integration owner runs the repository-wide checks and test suite for task 2.3. These measurements cover desktop browser backends. Mobile hosts and physical mini-game devices were outside this run.
