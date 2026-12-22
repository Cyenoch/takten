# Tasks

## 1. Verify the renderer and package choices

- [x] 1.1 Capture a 2D control build and the existing pixel suite. Record the seed, resolution, host, module graph, package bytes, component layout, hashes, frame timings, draws, submissions, uploads and memory. Reproduce the baseline on a second run.
- [x] 1.2 Recheck the r188 release and migration notes, matching type revision, publication ages and transitive dependencies. Pin `three@0.188.0` and `@types/three@0.188.0` in the backend under the release-age exemption. Verify a frozen install, a single Three core and Pixi registry, addon imports and type checks for games and tools.
- [x] 1.3 Turn the WebGL2 probe into a release-built pixel group. Start Three on the fresh platform context before Pixi, switch with public resets and borrow a resolved attachment via `ExternalSource`. Require valid depth, HUD and alpha samples, clean startup and restore, and a live texture until its owner releases it.
- [x] 1.4 Exercise both directions of texture sharing in the pixel harness. Verify asymmetric colored corners, a midtone alpha gradient, sampler orientation and new texture identities after resize. Check owner and borrower teardown in both orders.
- [x] 1.5 Prove the WebGPU path with a supplied device, offscreen Three render, `copyTextureToTexture` and Pixi sampling. Check native backend selection, correct pixels before claiming the presentation canvas, zero validation errors, ordered updates across views and disposal with a still-usable external device.
- [x] 1.6 Probe a one-pixel camera offset and ID read on WebGL2 and WebGPU. Verify the three sample IDs from the design through a masked hole and a translucent overlap, unchanged main color and zero reads on ordinary frames.
- [x] 1.7 Build a minimal spatial entry through the WeChat and Douyin paths. Check the final dependency graph, code restrictions, host limits, UTF-8 prelude, weak references, context events, image uploads, high precision and frame cancellation. Record the tested host versions and missing capabilities in the backend guide.

## 2. Add deterministic spatial transforms

- [x] 2.1 Add the required vector, quaternion and affine operations to `@takten/math`. Document handedness, multiplication order, tolerances and signed-scale decomposition. Test inverse round trips, reflections, shear, degenerate bases and shortest-arc interpolation with opposite signs.
- [x] 2.2 Add opt-in local, previous and global 3D transforms to `@takten/transform`. Use the existing fixed phases and `ChildOf` relation. Verify rotated descendants under nonuniform scale, transform-free groups, parent-first propagation and cascade deletion against known basis points.
- [x] 2.3 Implement one atomic reparent operation for runtime and authoring. Verify `keepGlobal` between rotated parents and reject cycles, cross-World relations, mixed dimensions, dual transforms, singular inverses and unrepresentable shear before any write.
- [x] 2.4 Sample local poses before composition and reset the affected subtree on spawn, teleport and reparent. Test immediate display on restore, the first subsequent interpolated step and independent presentation writes on both sides of the camera callback.
- [x] 2.5 Compare step hashes and restored bytes for the same hierarchy and inputs on Bun JIT, Bun AOT and a browser. Verify that presentation registration alone leaves simulation layout, allocation and hashes identical to the 2D control.

## 3. Connect the feature, cameras and target selection

- [x] 3.1 Add `@takten/graphics3d` with the documented game and presentation registration modes, workspace dependencies and ownership entry. Test explicit and host-seeded plugin orders, missing prerequisites, offline discovery and the simulation-only transform path.
- [x] 3.2 Extend Render with disabled, inspection and rendered cases and advertise spatial capability on the selected provider. Test native rejection with source context, a native 2D variant, headless metadata and offline audits that acquire zero device resources.
- [x] 3.3 Select optional renderer modules from the configured builder for each target. Resolve Three subpaths through the engine singleton rule. Inspect production and development graphs for a pure 2D game, a WebGL2-only project, a browser WebGPU project and native and server builds. Check that only required renderer modules, assets and editor controls reach each graph.
- [x] 3.4 Introduce `View3D` and narrow affine consumers to `View2D` together. Update renderers, input, UI, visibility, effects, editor, example games and native call sites. Run type checks and verify implicit conversions identify a 3D primary while explicit inset conversions round-trip. Document the breaking API change.
- [x] 3.5 Implement `Camera3D`, headless projection, bounded screen rays and plane intersection. Compare both projections to Three's project and ray functions on the design fixtures, aspect changes, pixel ratios, near and far clipping, invalid fields and inherited non-rigid bases.
- [x] 3.6 Produce one ordered camera list with canvas priority, local choices, texture producers and post effects scoped to the owning World. Test same-ID cameras, equal orders, the default 2D view, half-open edges, overlapping seats, UI consumption and layer indices above 31.

## 4. Draw the first public mixed scene

- [x] 4.1 Acquire both clients in the existing scoped Render Layer. Integrate the verified WebGL2 initialization order and pass resets. Check cancellation after each acquisition, first draw, context loss during an upload, redraw and cleanup with one presentation surface.
- [x] 4.2 Integrate the mixed WebGPU readiness probe and native queue submission. Test strict startup failure, explicit WebGL2 fallback with a reason, device replacement, a second loss and awaited teardown. Verify one frame update per Takten frame and the existing 2D-only submission path.
- [x] 4.3 Register primitive, material and light data and presets. Reconcile one sampled Three scene keyed by World and live entity. Compare a lit cylinder and HUD created from a document and from ECS data. Test slot reuse, changing drawable type, a filtered parent and two cameras.
- [x] 4.4 Implement linear lighting and premultiplied output through the WebGL2 resolve and WebGPU render output. Verify neutral and filmic exposure, MSAA resolves, midtones, zero alpha and edges over black and white within the design tolerances.
- [x] 4.5 Feed spatial output into the existing compositor. Check overlapping views in both orders, separate depth, clipping, camera effects, a single HUD, backdrop and after-UI work. Verify existing masks, parallax and pixel-grid behavior on 2D views.
- [x] 4.6 Use `RenderTarget2D` and `targetTexture` for both camera kinds. Test first use, every fourth frame, freeze, retained samples, resize, producer changes and restoration with authored clear alpha and a fresh texture binding.
- [x] 4.7 Implement target sampling on `Surface3D` and `Billboard3D`. Compare a 2D → 3D → 2D round trip against the asymmetric alpha reference. Verify self-reader exclusion, later reads, per-view billboard orientation and diagnostics for forward references, cycles and duplicate writers.
- [x] 4.8 Publish the initial mixed project through ordinary configuration, check, build and capture. Display a second camera on a sprite and project a label. Document the entry and target settings, and verify game code uses only Takten contracts and one frame schedule.

## 5. Compile and publish portable models

- [x] 5.1 Review release age, changelogs and licenses for `gltf-validator@2.0.0-dev.3.10` and glTF Transform core and extensions at `4.5.1`. Pin them in media tools, verify the frozen lock and check that runtime bundles exclude all three packages.
- [x] 5.2 Add the GLB importer using Khronos validation and glTF Transform's binary, JSON and resource APIs. Document the accepted profile. Check embedded PNG and JPEG, malformed accessors, external references, unsupported extensions, required UVs and duplicate or oversized selectors with indexed errors and zero external requests.
- [x] 5.3 Preserve unlit, clearcoat, emissive strength, UV transforms and rigid instances. Reproduce the generated three-instance and morph fixture from the design. Reject unequal counts, invalid rotations, unsupported attributes, invalid transforms, skinned or morphed batches and blended slots, including overrides.
- [x] 5.4 Emit the versioned descriptor and private siblings. Verify repeatable bytes, bounds or uncertainty, scene, slot and clip selectors, unnamed aliases, unique animation bindings for duplicate joint names and independent UV transforms and color roles for reused images.
- [x] 5.5 Extend the existing importer result, media cache, published map, snapshot and dev routing for complete generations. Verify collision handling, atomic failure, revision changes, source attribution, atlas exclusion and identical resolution through editor, dev, headless and release paths.
- [x] 5.6 Charge generated files to the source subpackage and host limits. Verify unloaded access names the package, an installed package resolves every dependency and stale siblings disappear from the next clean build. Document logical paths, cache invalidation and size reporting.

## 6. Load and replace models safely

- [x] 6.1 Register a visual `model3d` handle and `Model3D` component. Load the descriptor through Platform, check its version and sibling references and expose metadata headlessly. Test missing parts, invalid references, interrupted reads and diagnostics on the model's logical path.
- [x] 6.2 Register the typed `GLTFLoader` buffer-view and texture hooks over Platform resources and parse the emitted JSON. Verify the Fox path with network and Blob construction disabled, nonzero byte offsets, glTF sampler defaults, distinct clamp and repeat bindings, correct image roles and contextual failures on broken data.
- [x] 6.3 Share immutable sources and use `SkeletonUtils.clone` for independent instances. Test two cameras and a thumbnail with separate playheads, overrides and skin disposal. Verify closing one consumer preserves the others and final closure releases instance buffers, images, materials, textures and geometry exactly once.
- [x] 6.4 Stage reloads through the asset registry and validate live selectors at the frame boundary. Race a late success against a newer failed image and a missing clip or material. Verify the previous picture survives, then publish one valid generation to all consumers under the original handle.
- [x] 6.5 Include requested Three variants, transfers and selection in preparation, progress and recovery. Fail a shader and lose the device during reload and selection. Verify actionable pass diagnostics, preservation of a usable generation and successful recovery of poses, transparent targets and UI. Document lifecycle and teardown.

## 7. Complete lighting, animation and batching

- [x] 7.1 Implement box, sphere, plane and cylinder geometry and basic, standard and physical surfaces. Verify color, normals, emission, clearcoat, masks, blending, independent slot overrides and shared-source disposal against reference pixels.
- [x] 7.2 Add ambient, point, spot and directional lights, camera environments with PMREM, exposure and directional shadows. Compare rough and coated objects under two environments. Verify per-view masks, caster and receiver controls, budget changes and zero shadow submissions when disabled.
- [x] 7.3 Implement absolute `ModelAnimation3D` sampling with Three actions on Takten clocks. Test joint and morph samples, step, linear and cubic tracks, zero duration, loop, clamp, held poses, speed changes, late loads and restoration of authored channels after switching or clearing clips.
- [x] 7.4 Blend independent local times using explicit weights, including two times from one clip. Verify exact endpoint poses, repeatable intermediate samples, sparse channels and no duplicated advancement across cameras. Document the authoring and sampling rules.
- [x] 7.5 Instance compatible rigid props and preserve individual fallback for incompatible ECS objects. Verify reduced draws, correct identity through changes and removals, layer and target exclusions, deformation at the frustum edge and conservative unknown bounds. Report submissions, instances, uploads and distinct resident bytes.
- [x] 7.6 Complete the mixed example with licensed skinned art, a blended animation, environment lighting, a billboard and repeated props. Document asset provenance and controls. Verify the sampled pose in both cameras and the held portrait cadence through a release build.

## 8. Pick displayed surfaces and replay actions

- [x] 8.1 Implement on-demand visible IDs with a separate offset camera, coverage-preserving material variants and asynchronous readback. Test masked holes, transparent ties, the animated Fox silhouette, a morph, a billboard, per-entity and imported instances, and the highest valid slot in each World on both graphics APIs. Compare the main color before and after.
- [x] 8.2 Bind each read to the displayed sample, target, World, source, entity, device, intent and timeline. Confirm held portraits and live cameras pick their own poses. Check hit, miss, unavailable and stale through rapid clicks, replacement, seek, loss and disposal, with bounded storage and zero idle reads.
- [x] 8.3 Route the public example's selection after UI and seat routing. Revalidate the chosen game identity at the input boundary and record a one-shot command. Replay headlessly and compare every step hash, including the first step after consumption and a late result across a seek.
- [x] 8.4 Test simulation and presentation time independently through uneven cadence, pause, single-step, slow motion, rollback, silent scrubbing, late model arrival and return to the captured tail. Verify matching samples and cue counts and document time and selection semantics for game authors.
- [x] 8.5 Attach the displayed step, hash, snapshot and camera set to completed captures. Interrupt a capture during recovery or model replacement and verify it returns the requested complete frame or a specific unavailable result.

## 9. Author scenes, prefabs and timelines

- [x] 9.1 Complete schema hints, model and environment dependencies, selectors, blend controls and presets. Save, reopen and revert nested overrides. Verify stable part identity, both clip selectors, environment rename, inherited values and exclusion of derived poses and device data.
- [x] 9.2 Route direct scene entry, prefab roots, nested branches, prepared spawns, deferred blueprints and incremental refresh through the same hierarchy rules. Compare first-read and first-frame poses with a clean load, and reject an ineligible fast path before allocation.
- [x] 9.3 Extend `entity.reparent` and batched edits with atomic dimension and quaternion validation. Test a valid move followed by ancestor scaling and undo, a rejected mixed chain and a failed batch with the document, live World and history intact.
- [x] 9.4 Refresh complete quaternion tracks and clip samples once per timeline batch. Compare playing and silently scrubbing a parent rotation and child clip together, and check that a bad track names the offending part and selector.
- [x] 9.5 Track model dependencies through rename, undo, preview, scene exit and persistent ownership. Verify only the correct consumers survive each transition. Document a spatial prefab with a model override and run the documented scene.

## 10. Integrate the editor and shared tools

- [x] 10.1 Connect an editor-only overlay pass and use `OrbitControls` on an inspection camera. Switch between planar editing, spatial editing and game-camera preview. Verify orbit, pan, dolly, framing, projection changes, focus, overlays, display scale, independent poses and unchanged project revision.
- [x] 10.2 Place dropped models by bounded plane intersection and map visible hits to authorable parts. Verify one undo per drop, a miss without allocation, hidden and locked items, empty-transform, camera and light handles, and the result of a second click overtaking a pending pick.
- [x] 10.3 Attach `TransformControls` to an edit proxy and route one gesture to one owner. Verify local and world translate, rotate and scale, pixel snapping across zooms, rotated parents, rejected shear, one-step undo, Escape, capture loss, competing revisions, control teardown and clean game captures.
- [x] 10.4 Expose model previews, environment, scene, slot and clip choices, blend samples and diagnostics in the existing browser and inspector. Verify silent scrubbing, consistent hot replacement and resource release on panel and project close. Document the editor workflow.
- [x] 10.5 Extend shared `scene.bounds` and `camera.visible_entities` handlers with separate 3D bounds, projection and frustum evidence. Compare CLI and MCP results on a mixed scene and a live run for masks, near-plane crossings, unknown bounds, filters, paging, revision and the original planar result shape.
- [x] 10.6 Share model diagnostics and capture provenance across check, editor, screenshots, `run_picture` and range audits. Verify matching paths for an invalid prefab clip, mixed capture at a selected step, per-view work and distinct bytes, plus a failed headless budget for unavailable measurements. Run `bun run docs` and `bun run docs:check`.

## 11. Exercise the public API in the spatial example game

- [x] 11.1 Add a presentation-only variant of `examples/spatial`. Verify one runtime resolution per graphics library, game and server type checks, native 2D isolation and headless simulation.
- [x] 11.2 Create and dispose the portrait model, light and texture camera with the presentation World. Draw the transparent target on a HUD sprite. Verify scene entry, exit and restart without retained objects or duplicated callbacks.
- [x] 11.3 Capture the game on normal and wide displays. Inspect alpha edges, projected labels, selection and HUD placement at full resolution. Compare replay hashes with and without the presentation enhancement and document the supported targets.

## 12. Verify the complete release path

- [x] 12.1 Run release-built pixel comparisons including `bun packages/backends/render-pixi/pixels/run.ts --compare`. Require the design's color and identity tolerances, clean validation, correct submission order, preserved 2D baselines and stable resource counts across repeated scene and device changes.
- [x] 12.2 Exercise the spatial example game on web, the editor webview, desktop webview, WeChat and Douyin. Record host versions, package limits, cold start, warmed frame costs, recovery, resize and suspend/resume. Check high precision beyond 256 pixels, record transferred bytes and warmed p50 and p95, and enforce the game's budgets. For WeChat and Douyin the project owner accepted official simulator evidence on 2026-12-22. Record the physical-device measurements still outstanding in the design.
- [x] 12.3 Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive` in Takten and the corresponding checks and tests in the spatial example. Review the release evidence against the scenarios, independently review each proposed commit and verify fixes before accepting the change.

## Workflow follow-up

- Archive the change through OpenSpec after implementation and review. Verify the resulting specifications, add the new capability to the specification catalog and repeat strict validation.
