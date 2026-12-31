# Spatial lighting review verification

Ran on December 31, 2026 with Bun 1.5.0 on macOS arm64. Run the following commands at the repository root with Chrome installed. The [browser exercise](../../../../packages/tools/editor/scripts/lightBakes.ts) creates a temporary project and writes screenshots to its optional output directory.

```fish
bun test packages/tools/media/tests/sceneLighting.test.ts packages/tools/media/tests/{directionalShadow,lightProbes}.test.ts --dots
bun test packages/tools/media/tests/modelBuild.test.ts -t "workspace reads" --dots
bun test packages/tools/session/src/{assetFiles,client,script,contentSession}.test.ts --dots
bun test packages/features/graphics3d/src/probes.test.ts packages/backends/render-pixi/src/three/scene.test.ts --dots
bun test --cwd packages/tools/editor src/client/viewport/{spatialOffsets.test.ts,editView.test.ts,gizmosHud.test.tsx,collisionOverlay.test.ts,viewportErgonomics.test.tsx} --dots
bun packages/tools/editor/scripts/lightBakes.ts .scratch/light-bakes/browser
openspec validate review-spatial-light-bakes --strict --no-interactive
```

## Scene inputs and offline results

The [scene tests](../../../../packages/tools/media/tests/sceneLighting.test.ts) selected two transformed prefab occurrences of the same GLB, each with nested instances. Only one occurrence inherited the red override. The selected scene and transforms matched the offline surface reader. A separate snapshot retained two GLBs, a PNG base map and an AVIF emission map with the same UV transform. A later GLB write invalidated that revision. A masked caster and an imported transmissive material each reported the occurrence and slot. Replacing the glass slot with an opaque surface allowed the bake.

Moving the roof in an unsaved scene opened the doorway. The directional PNG matched the offline world-space bake and remained byte-identical after saving the placement. A rotated room with point, spot and directional emitters matched the volume-local offline bake. Raising the lamp intensity reused the surface capture and increased red irradiance. Repainting the wall blue invalidated the capture and changed the sampled channel.

A rotated parent at 0.5×, 1× and 2× produced identical irradiance for a red point light and a green spotlight at the same world-space sample. Nonuniform scale and shear with equal-length axes each produced a diagnostic naming the scene, volume and **Size (m)**. In the Inspector, scale (2, 1, 1) reported `scenes/courtyard.scene#hall` before a candidate could be saved. Changing the scale to (2, 2, 2) allowed the review.

The focused runs passed 56 media tests, one workspace model test, 92 session tests, 103 graphics and renderer tests and 55 viewport tests. The session suite skipped the case-sensitive filesystem case on this volume. The merged editor World covered diffuse and reflection probes with visibility filtering. The viewport tests covered first open, same-scene renderer replacement, explicit reframing and another scene.

## Browser editor and Web release

The exercise used the editor's actual HTTP routes and a second session client. It held successful bake responses until cancellation or a scene switch, then released them. The receiving view, previous shadow binding, asset list and edit history stayed intact. Dismissing a comparison or entering and leaving Play also restored the accepted view.

Changing `clay.glb` before saving or between upload and the asset move rejected the stale result and identified the file. An occupied output disabled saving. A fresh bake saved to the original destination. Applying the shadow and undoing that one edit restored the old image and kept the new file available for reopening. The probe review reported `assets/hall.probes` and source `courtyard`. Opening each saved field reproduced its preview.

The fixture saved the directional binding and registered the probe with the project's normal graphics layer. The final run used a fixed copy of the integration sources to isolate concurrent edits. The CLI built a Web release from disk with 22 files and 3,395,761 bytes. Chrome rendered the game at the editor canvas dimensions. The 164 × 22 pixel receiver sample matched the combined preview exactly. Both the shadow and probe comparisons changed the sample independently. The script checked the release JavaScript chunks for the offline solver names, their diagnostic strings and the GLB authoring dependency.

## Layout and device coverage

A separate interactive Chromium pass used English and Simplified Chinese lighting controls at 1440 × 900, 980 × 700, 760 × 640, 420 × 720, 360 × 640 and 320 × 568 CSS pixels at 2×. Across 51 captures the panel stayed inside the canvas with zero panel overflow on either axis. The contributor list scrolls independently. The first selection, inputs, comparison, cancellation, saved output and reopened fields were inspected at original pixel size.

At 320 × 568 the English panel cleared both the three-row toolbar and the selection button by 8 CSS pixels. The Chinese panel had 36 pixels above and 8 below. Button centres hit the intended controls across 23 checks, including opening and closing the floating Inspector. In both languages Tab reached **Cancel** from the output path. Enter closed the panel and returned keyboard focus to the originating action. A second Enter reopened it with focus on the close button.

In a 1330 × 845 pixel crop of the wide viewport, switching to the candidate changed 51,831 pixels for the shadow and 203,831 for the probe. Saving either candidate restored the prior pixels. Closing, cancelling and undoing the shadow assignment also restored them. Assignment and reopening matched their corresponding candidate exactly. The narrow probe comparison used a 980 × 560 crop above the floating panel's shadow.

The desktop session was locked. Native Electrobun interaction, WebGPU, mobile devices and mini-game hosts remain unverified.
