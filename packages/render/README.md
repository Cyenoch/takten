# @takten/render

The render contract: layers, views, materials, render targets, post effects and quality tiers, all as plain data. Backends implement it (`@takten/render-pixi`); `headlessRender` draws nothing: pass it the platform and it reads the size of every image and reports missing files, leave the platform out and every asset counts as loaded. No backend types appear here.

A camera makes a **view**. A 2D view draws world layers, applies lighting from `@takten/light2d` and runs post effects. With a `pixelSize`, the camera draws the world in large pixels and then draws layers marked `fullResolution`. A 3D view uses the camera's projection, depth and [3D lighting](https://github.com/Cyenoch/takten/tree/main/packages/features/graphics3d). Both kinds can draw to a viewport or a texture. Screen layers draw last, over the camera views.

## Migrating to mixed views

**Breaking change** — `View` is now `View2D | View3D`. Narrow by `kind` before reading `matrix` or `pixelSize`, calling affine helpers, or passing an explicit view to a planar HUD widget. For a planar-only path, `requireView2D(view)` checks the kind and returns the narrowed view. An implicit `render.screenToWorld` or `render.worldToScreen` uses the primary camera and throws if it is spatial. An explicit 2D inset still works.

```ts
const view = viewAt(render.views, x, y, seat);
if (view?.kind === "2d") {
  const point = render.screenToWorld(x, y, view);
} else if (view?.kind === "3d") {
  const ray = screenRay3D(view, x, y);
  const hit = ray && intersectPlane3D(ray, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
  const label = project3D(view, { x: 1, y: 0, z: 0 });
  if (label.kind === "visible") placeLabel(label.x, label.y);
}
```

Direct implementations of `RenderApi` declare `spatial` with kind `"disabled"`, `"inspection"` or `"rendered"`. `RenderBase` defaults to disabled. The latter two provide `model(handle)` for metadata, and a rendered backend also provides `pick(view, x, y)`.

Route pointer events after UI handling. `viewAt` searches the supplied canvas views from front to back, including left and top edges and excluding right and bottom edges. Omit the seat to inspect every view. A miss returns `undefined`. Use a texture view explicitly for coordinates inside its own picture.

Projection uses logical canvas pixels with Y down. A visible point has positive forward `depth` in world units. Outside the frustum the result is `{ kind: "clipped" }`. A ray starts on the eye plane and has a unit direction and inclusive `near` and `far` distances along that direction. A parallel ray or a plane hit outside those distances returns `undefined`.

The headless implementation uses the rigid pose from `@takten/math`. Three's projection and ray APIs require renderer-specific camera objects, and general matrix libraries still require viewport routing and forward-depth clipping. The public helpers work directly on the displayed pose and lens. Backend tests compare them with Three's projection and ray APIs.

## WebGL2 and WebGPU

A game draws with WebGL2 and never asks the browser for WebGPU, unless it turns it on:

```ts
pixiRender({ backend: "webgpu" }); // an error where WebGPU does not work
pixiRender({ backend: "webgpu", fallback: "webgl2" }); // WebGL2 there
```

- **What is checked:** there is an adapter, it is not software, it reads 16 textures in a shader, the device opens, a test picture is drawn and read back, and the canvas gives a context. Without `fallback`, `buildApp` fails with `WebGPUError` and names the check that failed. With it, `PixiRender.fallbackReason` does. `render.backend` is what is in use. Players of a release without `fallback` read a text from `takten.json`, see [`tools/cli`](../tools/cli/README.md).
- **A lost device** is replaced once. The second loss is an error, or with `fallback` WebGL2 on a new canvas, so never keep the result of `platform.getCanvas()`. Nobody waits for a promise then, so the error is reported to the page like one that nothing caught, and `render.backend` is `none`.
- **Custom shaders** need `wgsl` then. Drawing with one that has none throws with its name, also with `fallback`: it is a mistake in the game. `takten check` and builds list them all in one error, with their files. For a function that only returns `defineShader(...)` that is the file that calls it.
- **Mini games** have no WebGPU, and their builds fail if the game asks for it there. A game for both asks on the web only:

  ```ts
  pixiRender({ backend: import.meta.env.PLATFORM === "web" ? "webgpu" : "webgl2" });
  import.meta.env.PLATFORM === "web"
    ? pixiRender({ backend: "webgpu", fallback: "webgl2" })
    : pixiRender();
  ```

- **The build reads the choice from the code**, so there is no second setting. It calls `configure` for every target with a platform that has files and no canvas, and looks at what `pixiRender` and `defineShader` get. Two `pixiRender` calls with different backends are an error, and so is a `configure` that fails. If it fails only for want of a device, that is an error for the web where the project's own code says `"webgpu"`, and otherwise a warning.
- **The build does not see** shaders that are defined later than `configure`, and a choice that turns out differently in the player's browser. A shader it missed throws when it is drawn. If it missed `"webgpu"`, the release has no WebGPU code and says so when it starts, also with `fallback`. The build warns where the project's code or a JSON file it imports says `"webgpu"` and `pixiRender` did not get it, e.g. `platform.webGPU ? "webgpu" : "webgl2"`; `fallback` is for that.
- **Size:** only a web release that asks for WebGPU contains its code. All scripts of `examples/lampwright` are 1,793 KB then and 1,678 KB without, or 576 KB and 542 KB with gzip. A browser that falls back to WebGL2 has loaded the code of WebGPU as well.
- **Same picture:** a release of `examples/lampwright`, played by its bot in WebKit with both, differs by at most 3 of 255 in five pictures of 2560 x 1440. Nobody has tried WebGPU in Chrome, in Firefox or on a phone.
- **Speed:** WebGPU is not faster by itself. The [README of `@takten/render-pixi`](../backends/render-pixi/README.md) has both side by side, and what the first use of an effect costs.

## Draw order

Everything in a layer is drawn by one rule, whatever kind it is: sprites, text, shapes, meshes, particles and tiles. The keys are the `zIndex`, then in layers with `sort: "y"` where it stands, then the entity.

```ts
const layers = defineLayers(
  "ground",
  { name: "actors", sort: "y" },
  { name: "ui", space: "screen" },
);

world.add(tree, SortOrigin, { offsetY: 60 }); // stands at its foot, not at its centre
world.add(hero, SortGroup); // with its weapon, hat and shadow: nothing is drawn between them
world.setField(hero, SortGroup, "alpha", 0.4); // the hero fades as one picture
```

- `SortGroup` covers the entity and everything below it. Inside, parts are sorted by their own `zIndex`. Of nested groups the topmost counts.
- `SortGroup.alpha` between 0 and 1 draws the group into a picture of its own first: one more render pass per group and view. At 0 nothing is drawn, at 1 it costs nothing. A blend mode inside a fading group works on the group alone, except for additive sprites and particles, which still light up what is behind it.
- Sorting by y keeps the batches. As long as the order stays the same, moving entities cost no more than without it.

## What is left out

Entities whose picture no view shows are not drawn. They come back 32 px before they reach the edge and go 96 px behind it, so something trembling there does not rebuild the layer every time. Tile layers leave out whole chunks. Always drawn: skinned meshes, `InstancedMesh2D`, particle trails, endless tilings and entities with a `Parallax`.

## Numbers and parts for tools

`const stop = render.collectStats()` makes `render.stats` count draw calls, vertices, passes, uploads, texture memory, and what was drawn and left out, until `stop()` is called. Without a collector nothing is counted.

For a single frame, call `render.requestFrameDiagnostic()` before drawing and `render.consumeFrameDiagnostic()` afterwards. Pixi reports live particles once in `planar.particles`. A rejected particle mesh adds one to `stats.culled` and its live quad count to `planar.culledParticles`.

Each entry in `planar.views` identifies the camera, its world and any output texture. `particlesInView` and `particlesOutsideView` compare projected quad bounds with that viewport for world meshes accepted by the renderer and camera mask. A quad outside the viewport can still share a submission with a visible neighbor. Ribbons can keep drawing after their last particle dies. Screen layers draw once after the cameras.

Spatial diagnostics count a bound CPU particle source once in `spatial.particleOutputs.particles`, even when that source feeds several outputs or cameras. Its `layers` entries give the emitter or composition layer ID, render layer, requested count, admission and limiting reason. Lights count point lights, ribbons count paired points, and other outputs count instances or quads. Spatial geometry shares the remaining drawable and triangle allowance with composed geometry. Low, medium and high allow 2, 4 and 8 particle lights and the same number of shared scene captures per frame. Later views still draw ordinary surfaces. Their `skippedSceneInputs` lists the shader sources or volume omitted for lack of a capture.

`spatial.views` reports the change in backend draws, submitted triangles and shared opaque captures per view. The frame includes additional work outside views. `stats.indirectDraws` is included in `stats.draws`. Direct vertices count submitted indices or vertices multiplied by instances. Views with indirect GPU arguments omit triangles and coverage. Geometry bytes count resident geometry buffers once across views. Texture and target bytes are estimates.

`estimatedParticleCoveragePx` sums viewport-clipped projected bounding rectangles in logical square pixels, including overlap. Planar coverage uses each quad and spatial coverage uses each mesh or instance batch. The diagnostic summary labels timing as measured, partial or unavailable for shared passes. CPU milliseconds come from `performance.now()` around pass recording. GPU milliseconds come from completed WebGPU timestamp queries. Partial totals include only measured passes. Missing GPU time stays undefined. A shared draw or pass has no measured per-layer timing.

`render.drawnParts()` lists what the last frame drew, back to front, with matrix, bounds and a hit test; `drawnPartsOf(entity)` also finds what is out of view. They are worked out when asked.

## Debug drawing

`render.debug` draws over everything, for one frame. It is for frame callbacks, not for systems.

```ts
const paths = render.debug.channel("paths"); // can be turned off: paths.enabled = false
paths.line(x, y, goalX, goalY, { color: 0x7aa2ff });
paths.text(x, y - 20, "waits", { size: 12 }); // pixels, whatever the zoom
render.debug.circle(hitX, hitY, 6, { seconds: 0.5 }); // stays, also if a rollback takes the hit back
render.debug.rect(8, 8, 100, 20, { screen: true, fill: true, alpha: 0.5 });
```

- Calls on a channel that is off do nothing. Check `enabled` before gathering what to draw.
- `seconds` is real time from when the renderer is ready: it also runs while the game is paused.
- Shapes in the world are one draw call per view, those on the screen one more, over them. Where views overlap, the shapes of all of them are on top. Text can show 256 different characters.

## Post effects

Effects are components on the camera's entity, so every camera has its own: `Pixelate`, `ChromaticAberration`, `Bloom`, `ColorAdjust`, `Vignette`, `Crt`, `PostShader`.

```ts
world.add(camera, Bloom, { threshold: 0.8 });
world.add(camera, ColorAdjust, { contrast: 1.1, lut: assets.texture("dusk.png") });
world.setField(camera, Bloom, "enabled", false);
```

- They run by `order`. Below `minQuality` an effect is skipped; effects whose settings change nothing cost nothing.
- Colour effects join the full-screen draw of the effect before them: bloom, colours and vignette together are one draw plus the small blur passes of bloom.
- An effect that is turned on later is compiled in that frame, unless it was on the camera with `enabled: false` when the game started or `await render.prepare()` ran last. Call that behind your own loading screens, after `whenLoaded`.
- `render.quality` is picked for the device (phones: low). `render.setQuality("medium")` overrides it, `"auto"` goes back.
- `render.setMaxPixelRatio(1.25)` caps canvas resolution immediately and through later resizes. The effective ratio still follows the requested ratio and any split-screen budget. Pixi starts with the cap from `pixiRender({ maxPixelRatio })`, which defaults to `2`.

## Materials and shaders

`Material` sets a blend mode, a custom shader, or both. It works on sprites (also nine-slice and tiled), shapes, meshes, instances and skinned meshes. With only a blend mode they are still batched. Plain sprites that follow each other with the same shader, `map` and image file are one draw call, also with different parameters; anything else with a shader is one each. In the shader, `custom` holds the numbers of `Instances.setCustom`; elsewhere it is 0.

```ts
const dissolve = defineShader({
  name: "dissolve",
  uniforms: { amount: "float", edge: "vec3" },
  fragment: `vec4 effect(vec2 uv) {
    vec4 c = source(uv);
    float left = map(uv).r - amount;
    return left < 0.0 ? vec4(0.0) : left < 0.05 ? vec4(edge, 1.0) * c.a : c;
  }`,
  wgsl: `fn effect(uv: vec2<f32>) -> vec4<f32> {
    let c = source(uv);
    let left = map(uv).r - amount;
    if (left < 0.0) { return vec4<f32>(0.0); }
    if (left < 0.05) { return vec4<f32>(edge, 1.0) * c.a; }
    return c;
  }`,
});
world.add(e, Material, {
  shader: shaderHandle(assets, dissolve),
  map: assets.texture("noise.png"),
});
setUniforms(world, e, Material, dissolve, { amount: 0.4, edge: [1, 0.6, 0.2] }); // names and types are checked
```

The same definition as JSON in a file loads with `assets.asset("shader", "dissolve.shader.json")`. The backend adds the version and `precision highp float`, so a custom shader cannot get the precision wrong. `fragment` runs on WebGL2. `wgsl` runs on WebGPU and has to draw the same; a game that does not turn on WebGPU leaves it out.

### Sharing a shader between planar and spatial draws

Mark a managed shader with `// @material` to compile both variants. The [energy shader fixture](../backends/render-pixi/pixels/fixtures/encounter/assets/shaders/energy.shader.wgsl) exports `ENERGY_SHADER` for `Material` and [planar particles](../features/particles/README.md#planar-materials), and `ENERGY_SPATIAL_SHADER` for spatial bindings. The compiler checks the same source against both input sets and reports collisions with other shader names. A shared shader can use scalar and vector uniforms, `uv`, `uTime`, `uSize`, `screenUv`, `map` and `source`. Reserve view normals and depth for spatial files.

Use `map(fract(uv))` for a repeating texture. Bind `map` when the shader reads it. A planar `source` samples the primary image, while a spatial `source` samples completed opaque color. For a planar scene input, draw a layer group to a named `RenderTarget2D` with an earlier camera and pass its texture as `map`. Keep the consuming material on a layer excluded by that camera’s mask. The renderer rejects a material reading its own target, a later target or a cycle before drawing the targets.

Use `compilePlanarShaderSource(text, file)` and `compileSpatialShaderSource(text, file)` from `@takten/build` to prepare the same pair for a preview.

## Spatial surface shaders

Use `// @spatial pbr` for a lit managed surface. Its `effect(uv: vec2<f32>) -> vec4<f32>` returns linear base RGB and coverage. Optional entries take the same UV. `tangentNormal` returns a nonzero tangent-space XYZ vector, `materialFactors` returns roughness and metalness in XY and `emission` returns linear emissive RGB. Fractions are clamped to [0, 1]. The backend normalizes the normal and adds nonnegative emission before fog and view exposure. The build follows helpers in every entry and rejects reads of the writing color or depth attachment.

Declare `// @spatial opaque` in a managed `.shader.wgsl` file. The [shield graph fixture](../backends/render-pixi/pixels/fixtures/encounter/assets/shield.vfx.json) declares a spatial material that compiles to the same typed `effect(uv: vec2<f32>) -> vec4<f32>` entry and scalar or vector uniforms as a planar shader. The build emits a `SurfaceProgram` for a transparent surface. Bind it to a `Primitive3D`, a `Billboard3D`, the `Surface3D.slot` of a `Model3D` or [spatial particles](../features/graphics3d/README.md#spatial-particles). Update the binding during presentation with the play’s clock in seconds.

```ts
import { SHIELD_SHADER } from "@project/shaders.gen";
import { vfxMaterialValues } from "@takten/animation/vfx";

const { spatial } = app.get(Render);
if (spatial.kind === "rendered") {
  const world = app.presentation;
  world.set(shell, Surface3D, {
    shader: surfaceHandle(SHIELD_SHADER),
    alphaMode: "blend",
    sourceAlpha: "premultiplied",
    wrapU: "repeat",
    wrapV: "repeat",
  });
  const inputs = spatial.bindUniforms({ world: "presentation", entity: shell }, SHIELD_SHADER);
  inputs.commit({
    ...vfxMaterialValues(SHIELD_SHADER, play.sample),
    map: glowTexture,
  });
}
```

Each impact contains a unit direction in the shell’s local frame and its own elapsed seconds. A negative age disables it. The layer weights control the rim, distortion, caustics and trailing light in that order. Commit all uniforms at once or call `inputs.set(name, value)` for individual changes followed by `inputs.commit()`. The first commit needs every required input. Later commits retain omitted textures and time. Release the writer and set `Surface3D.shader` to zero to return to the component material. Check `inputs.isCurrent()` before updating a retained writer. Rebind after shader, slot, model, device or timeline replacement. The same writer API accepts a camera's `ShaderDef` for `PostShader`, which supplies its own map and clock.

| Input                                          | Meaning                                                                                                                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `localPosition`, `viewNormal`, `viewDirection` | Mesh position before the model transform, normalized view-space surface normal and direction toward the camera                                 |
| `normalMatrix`                                 | Inverse transpose of the model-view linear transform, for converting local normals to view space                                               |
| `uTime`, `uSize`, `screenUv`                   | Supplied seconds, physical dimensions of this view and top-left normalized coordinates within the view                                         |
| `source(p)`                                    | Completed opaque color in premultiplied linear light, clamped to this view                                                                     |
| `depthGap`                                     | Nonnegative view-axis separation from the opaque surface behind this fragment in world units                                                   |
| `horizonVisibility`                            | Forward-depth visibility from 1 to 0 across this view's horizon interval, or 1 with no range. Multiply premultiplied color and alpha together. |
| `map(p)`                                       | Local coordinates with the selected axis wraps on the texture handle supplied as `map` beside `time`, sampled as straight linear color         |
| `detail(p)`                                    | Straight linear color from a second image, repeated on both axes at the coordinates supplied by the shader                                     |
| `layerGrad(layer, p, dx, dy)`                  | Four linear data channels from one repeating array layer. Supply an `i32` index and three `vec2<f32>` arguments.                               |

Bind a clamped weight map, a repeating detail tile and a material array together. The compiler only adds samplers for reachable reads. Map and detail use their own mip chains and filter settings, with the same `Surface3D.anisotropy` ceiling. All required textures must be ready for the draw.

```ts
const ground = spatial.bindUniforms({ world: "presentation", entity }, GROUND_SHADER);
ground.commit({ time, map: weights, detail: tile, layers: assets.texture("ground.layers.png") });
ground.commit({ detail: wetTile });
```

Compute derivatives before branching, looping or wrapping a coordinate. Pass them to `mapGrad`, `detailGrad` or `layerGrad` for stable mip selection across a tile seam.

Use a truecolor, 8-bit RGBA PNG without a palette or premultiplication for these material inputs. The importer preserves all four channels, including RGB under zero alpha, and skips atlas packing and lossy compression.

- A `*.srgba.png` is a rectangular `map` or `detail` texture. The GPU decodes sRGB to linear light for filtering and samples alpha as an independent linear channel. Sampler views with different axis wraps share the same pixels and mip chain.
- A `*.layers.png` stacks equal square images vertically. All four channels are linear data. The top square is layer zero. Each layer repeats with the same upward V axis as `detail` and has its own trilinear mip chain. The entire array uses one texture binding.

```wgsl
// @spatial pbr
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let weight = map(uv).r;
  let p = localPosition.xz * 0.25;
  let dx = dpdx(p);
  let dy = dpdy(p);
  var rgb = vec3<f32>(0.2);
  if (weight > 0.0) {
    let brightness = layerGrad(0, p, dx, dy).b;
    rgb = mix(rgb, detailGrad(p, dx, dy).rgb * brightness, weight);
  }
  return vec4<f32>(rgb, 1.0);
}
```

`mapGrad(p, dx, dy)` and `textureSampleGrad(uMap, uMapSampler, p, dx, dy)` sample the primary map with explicit gradients. Use `textureSampleLevel(uMap, uMapSampler, p, lod)` for an explicit level. Both `textureSample` variants also accept `uTexture, uTextureSampler` for captured opaque color in a transparent surface. Screen coordinates and their gradients use a top-left origin on both backends. Implicit `map` and `detail` samples and derivative operations require uniform control flow.

`mapSize(level: i32)` returns this region's integer mip dimensions as `vec2<f32>`, halving each axis with floor division down to one. `uvFootprint(dx, dy, mapSize(0), limit)` takes two normalized UV gradients, base dimensions and an anisotropy limit as `f32`. Its `vec3<f32>` holds the major and minor footprint axes in texels and the estimated mip scale `max(minor, major / max(1, limit))`. For the corresponding LOD use `log2(max(1.0, footprint.z))`.

Set `sourceAlpha` to match the returned linear RGBA. For built-in surfaces, billboards and particle outputs, the encoding applies to the tint after sRGB decoding. A premultiplied tint already includes its opacity. The renderer applies the texture's own coverage once, independently of tint opacity. A managed program receives straight color from `map` and chooses the encoding of its return value. Its tint and opacity modulate that result.

Blended surfaces, billboard images, particle outputs and spatial effect sources share `normal`, `add`, `multiply`, `screen`, `erase` and `subtract`. Multiply and subtract take a fresh single-sample copy for each individual draw. Use a single visible face or a single-pass plane for these modes. Resident compute outputs require the CPU variant for destination reads. The renderer depth-tests the surface against solids, blends without writing depth and applies the camera output transform once. Visible surfaces reading color or depth share one single-sample opaque pass per refreshed view. The HUD follows the camera post pass. Inspect `diagnostic.spatial.views[i].captures` for the count. A named target read by `map` or `detail` must be written by an earlier view.

For an in-memory edit, compile with `compileSpatialShaderSource(text, file)` from `@takten/build` in tooling and use the returned program with `surfaceHandle` and `bindUniforms`. Keep the previous binding until compilation succeeds. The build owns the shader parser, line maps and both emitters. The backend uses Three’s ShaderMaterial on WebGL2 and its native WGSL function bindings on WebGPU.

Run `bun packages/backends/render-pixi/pixels/run.ts spatial-lenses` and repeat with `--webgpu` to check the project shader, scratch materials, shared capture, depth fade and HUD. The `spatial-material-error` group checks a driver rejection against the authored file and line. WebGPU preparation validates each distinct visible WGSL surface once before Three composes its pipeline.

## Render targets

`RenderTarget2D` next to a `Camera2D` makes it draw into a texture that sprites, materials and lights can use.

```ts
const minimap = targetTexture(assets, "minimap"); // in documents: "target:minimap"
world.add(mapCamera, Camera2D, { viewHeight: 4000 });
world.add(mapCamera, RenderTarget2D, { texture: minimap, width: 256, height: 256, everyFrames: 4 });
world.add(hudIcon, Sprite, { texture: minimap, layer: layers.index("ui") });
```

- **Read what is behind a sprite** (water, heat haze): a target camera at the main camera's place draws the layers below; the sprite's shader reads them with `map(screenUv)`.

## Pixel checks

`bun packages/backends/render-pixi/pixels/run.ts [group] [--webgpu | --compare] [--chrome] [--perf] [--out <folder>]` draws small scenes in a real browser and compares colours, GPU calls and memory. It loads its code in chunks and its image files as a release does, because WebGPU has failed in releases only. WebKit is the default on a Mac. `--webgpu` draws with WebGPU and expects the same pictures; only WebKit can, because the Chrome that Bun opens has no WebGPU that works. `group` runs only the groups whose name contains it, and `--out` keeps the pictures. A new check is a function in one of the `pixels/*Checks.ts` files.

`bun packages/backends/render-pixi/pixels/run.ts --compare` draws lit tiles, sprites, nine-slices, skins and tilings with WebGL2 and with WebGPU, with and without normal maps, on every quality tier. It fails if any pixel differs by more than 2 of 255 in any channel, and prints where and both colours. It takes about 3 seconds on an Apple M5 Pro, so run it after every change to shaders, batches or lights. Only WebKit can, as with `--webgpu`. It runs nothing else, and the runs without it leave it out. `--compare skins` runs one kind, and `--out` keeps the pictures of both. The scenes are in `pixels/backendChecks.ts`. Keep their edges off the centres of pixels, as `TILT` there explains, instead of allowing a larger difference.
