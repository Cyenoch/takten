# @takten/graphics3d

Add 3D drawables, materials, lights and model playback to a Takten game. The existing renderer owns the device, views and frame loop. The feature uses Takten's ECS and scaled clocks so it can reconstruct a pose from a snapshot before any model has loaded. Three.js actions in the graphics backend evaluate the model's joint and morph tracks at those times.

## Registration

In a Takten game, install the 3D feature. For GLB and voxel models, also install the [media plugin](../../tools/media/README.md#voxel-delivery-and-cost).

```sh
bun add --exact @takten/graphics3d@alpha
bun add --dev --exact @takten/media@alpha
```

The [Frostline example](https://github.com/Cyenoch/takten/tree/main/examples/frostline) shows how to combine a 3D scene, voxel models, skeletal animation and a 2D HUD.

Install the feature once, after the transform, asset, sprite and camera plugins and before an explicit renderer. A host-provided default renderer also discovers the feature.

```ts
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { headlessRender } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";

const builder = createApp({ presentationEntities: 32 })
  .use(transformPlugin)
  .use(assetsPlugin)
  .use(spritePlugin)
  .use(cameraPlugin)
  .use(graphics3D())
  .use(headlessRender());
```

Use `pixiRender({ layers })` from `@takten/render-pixi` to draw. The headless renderer exposes model inspection through `app.get(Render).spatial`.

- `graphics3D()` registers spatial components in the simulation and any presentation World. Peers that share snapshots need the same simulation component layout.
- `graphics3D({ storage: "presentation" })` puts spatial data in `app.presentation`. Set `presentationEntities` when creating the App. The editor can preview those components in its single World.
- A server that only needs spatial transforms can use `transform3D()` from `@takten/transform` directly. The full graphics plugin includes both this plugin and `camera3D()`.

## Author a scene

To import the model below, add `{ "use": "@takten/media/models" }` to the `plugins` array in `takten.json`. Save a self-contained GLB with clips named `Walk` and `Run` as `assets/models/actor.glb`. Place the environment image at `assets/studio.png`. For an animated voxel model, use its asset-relative path (for example, `models/actor.voxel`) and the take names from its motion document.

Register the `authoring` exports from `@takten/transform/authoring`, `@takten/camera/authoring` and `@takten/graphics3d/authoring` together. Pass the game's layer names to the component registry. The 3D category includes a preset for each shape and light, a billboard, static and animated models, and a camera with an environment.

```json
{
  "entities": {
    "eye": {
      "Transform3D": { "z": 5 },
      "Camera3D": {},
      "Environment3D": { "image": "studio.png", "exposure": 1 }
    },
    "actor": {
      "Transform3D": {},
      "Model3D": { "source": "models/actor.glb" },
      "ModelAnimation3D": { "clip": "Walk", "clip2": "Run", "speed2": 0.8, "weight": 0.25 }
    },
    "key": {
      "Transform3D": { "x": 2, "y": 3, "z": 4 },
      "Light3D": { "kind": "point", "color": "#fff1d9", "intensity": 8 }
    }
  }
}
```

Use one drawable per entity with a `Transform3D`. Scale a unit `Primitive3D`, set `Billboard3D.width` and `height` in meters, or give `Model3D.source` a visual handle from `assets.asset("model3d", path)`. An empty scene selector uses the default scene. A `Surface3D` on a model names one material slot to replace for that instance. Scene, slot and clip selectors each fit in 255 UTF-8 bytes.

On a billboard, `Surface3D.color` and `Surface3D.opacity` tint and fade the image selected by `Billboard3D.texture`. The billboard faces each camera and uses unlit alpha blending.

## Surface details and view-local openings

Scale UVs with `uvScaleX/Y`, then translate with `uvOffsetX/Y`. Each axis independently supports `clamp`, `repeat` and `mirror` via `wrapU/V`. The renderer expands trimmed and rotated atlas regions before building isolated mip levels. Set `polygonOffsetFactor` and `polygonOffsetUnits` for coplanar draws. See [managed lit surfaces](../../render/README.md#spatial-surface-shaders) for program channels and writer lifetime.

Add `SurfaceOverride3D` to modify an imported slot or the resolved component material. Leave `slot` empty to affect every slot. Combine `SurfaceField` bits in `fields`. Tint, opacity and emission multiply the source. Roughness, metalness and masked cutoff replace it. Select blending explicitly on the original slot or full surface to animate transparency.

```ts
world.add(actor, SurfaceOverride3D, {
  slot: "Coat",
  fields: SurfaceField.Tint | SurfaceField.Opacity,
  tint: 0xffd080,
  opacity: 0.7,
});
world.add(ceiling, Cutaway3D, { group: 2, shadow: "match", feather: 0.15 });
const { spatial } = app.get(Render);
if (spatial.kind === "rendered") {
  spatial.setCutaway(
    { world: "presentation", entity: camera, seat: 0 },
    {
      groups: 2,
      at: { world: "game", entity: actor },
      radiusPixels: 90,
      fadeSeconds: 0.15,
    },
  );
}
```

The radius uses logical viewport pixels. A point may also name a displayed socket and local offset. Supply a target texture in the view's `destination` for portraits. Pass `undefined` to clear. Only matching foreground surfaces are cut. The default shadow policy is `keep`. Devices with stencil-free spatial targets require an explicit `fallback: "dither"` for stencil requests. The dither threshold stays fixed in the original raster even when a pick uses a one-pixel camera.

`Decal3D` projects from the local XY rectangle along negative Z through `depth` meters. `receiverMask` selects render layers and `normalCos` filters facing. The renderer applies projectors in ascending order with stable entity ties. A forward receiver uses its own fragment depth to reconstruct the world point and shades the combined base color once. Normal projection requires a lit WebGL2 receiver or an explicit `fallback: "color"`. Keep the texture runs within the per-receiver sampler budget. Recycle a bounded pool by setting `visible` to false when a mark expires.

Three.js supplies material lighting, native instance buffers and shadow passes. Its DecalGeometry clips one input mesh. Evaluating projectors at the receiver preserves deformation, masking, and per-view coverage without a second geometry copy. The backend composes these inputs with the existing GLSL and WebGPU material hooks.

## Streamed presentation parts

Add `VisibilityRange3D` to a presentation drawable. Its `chunk` references a shared presentation part for coarse rejection. A zero reference keeps the occurrence independent. Distances are meters. Zero `far` and `shadowFar` disable the respective cutoffs. The renderer refits bounds using the full sampled transform and chooses instances separately per view.

For a rigid model put the exact asset on `Model3D.source` and the required coarse asset on `VisibilityRange3D.base`. Supply a positive local `deviation` in meters. The build checks both directions against the delivered triangles by material slot. A view requests exact detail when the nearest distance falls below `minimumDistance` or the projected error exceeds `tolerance` physical pixels. Coarsening waits for `residence` successful refreshes and applies the fractional `hysteresis` margin. Frame diagnostics expose requested and displayed handles, temporary excess and fallback cause.

An `Interior3D` is a transformed unit box centered at the origin. Its six references must cover the faces with opaque boxes for rejection. Set `zone` on enclosed drawables and bounded local lights. An `Opening3D` connects `from` to another zone or the exterior. Its center and size use the two remaining local axes in XYZ order, within [-0.5, 0.5]. Uncertain boundaries admit the zone. The opening describes visibility. The mesh supplies the actual hole.

Supply centered heightfields with `graphics3D({ terrain: { ridge: field } })` and use `Terrain3D.source = "ridge"`. Tile cell ranges are half-open. Zero end indices extend to the outer boundary. Adjacent tiles use the same transform, boundary samples and normals even when their interior strides differ.

A presentation camera can use `Sky3D` for its equirectangular background independently of `Environment3D` lighting. Yaw is in radians. WebGL2 built-in surfaces integrate `Fog3D` distance and height density in linear color. Density and falloff are inverse meters. WebGPU currently uses distance fog only. Low, medium and high quality retain up to 4, 8 and 16 point and spot lights per view, including particle lights. A low-tier directional shadow requires `lowShadow` and uses a single 1024-square map. Medium uses 1024 and high uses 2048.

## Spatial particles

Bind a live particle program view once per play. String inputs select particle attributes. Coordinates and distances are in world units, angles in radians. A mesh without opacity or a custom material uses opaque instancing. Transparent draws are sorted separately for each view.

```ts
import { bindParticles3D, createRibbon3D } from "@takten/graphics3d";

const release = bindParticles3D(app, play.view("sparks"), [
  { kind: "mesh", shape: "box", lit: true, size: "size", color: "tint" },
  { kind: "light", intensity: "heat", range: 2, limit: 4 },
  { kind: "beam", to: { world, entity: pylon }, width: 0.04 },
  {
    kind: "billboard",
    size: 0.2,
    texture: atlasFrame,
    material: { shader: energy, uniforms: { power: "heat", dissolve: "age" } },
  },
]);

const trail = createRibbon3D(app, {
  from: { world, entity: blade, socket: "base" },
  to: { world, entity: blade, socket: "tip" },
  seconds: 0.3,
  maxPoints: 32,
  texture: atlasFrame,
});
trail.sample(seconds, alpha, teleported); // Once per presentation sample after posing the blade.
// At cancellation or scene cleanup:
trail.release();
release();
```

Use `quad` for fixed XYZ orientation and `billboard` for camera-facing particles. Each beam can use a live entity, socket or world-space vector attribute at either endpoint. A missing endpoint removes that branch. A socket ribbon drains after losing its source unless `onLoss` is `"cancel"`. To connect live rows instead, use `{ kind: "ribbon", edge: "tip", segment: "swing" }`. The position and tip define each cross-section. A segment change resets texture distance.

Every surface output accepts a [spatial shader](../../render/README.md#spatial-surface-shaders). `texture` supplies `map`. Color and opacity modulate the result. The clock defaults to particle age and can be replaced with `material.time`. A strip uses its newest row for uniforms and each cross-section for color and opacity. Socket ribbons use the time passed to `sample`.

## Sample a pose

`clip` and `clip2` have independent `seconds`, `speed`, `playing` and `mode` controls. The second set has the suffix `2`. Both playheads can name the same clip. Set `weight` from 0 to 1 to give the first clip a share of `1 - weight` and the second a share of `weight`. Clear `clip2` for the first clip alone. Clear `clip` to restore the authored pose.

Each playhead starts at its specified local seconds when the component is added. Changing the seconds seeks. A speed change preserves the current time, and a negative speed runs backward. Use zero speed to freeze at the current time or `playing: false` to hold the explicit `seconds`. Looping wraps in both directions. Clamping stops at either endpoint. A zero-length clip samples at zero.

The simulation stores the anchor step, local seconds and speed in the Arena. The displayed time is `anchorSeconds + max(0, displayStep - anchorStep) * stepDt * speed`. Live frames interpolate between the last two completed steps. Pausing, seeking or restoring shows the selected step immediately. Presentation playheads use scaled frame seconds. Model duration is applied only when sampling, so later loads and additional cameras see the same pose at the same time.

## Gameplay poses and attachments

For a model driven by game states, put an `AnimationPlayer` or `AnimationStateMachine` from `@takten/animation` on the `Model3D` entity. Link the same source and scene in a [game clip](../animation/README.md#game-clips-for-3d-models). Use one driver per actor. Remove `ModelAnimation3D` when switching to gameplay playback. Stopping the player releases its pose. The renderer restores authored local transforms and morph weights before applying direct playback or showing the rest pose.

`sampleModelPose3D(world, entity, alpha)` borrows the current controller sample. `sampleDrawable3D(world, entity, alpha)` resolves ordinary transforms and socket-attached drawables, returning `null` for a broken attachment. Each actor has its own clone. All views, shadows and newly published picks share its display sample. A retained pick keeps its captured geometry and model resources through later playback and replacement.

Spatial frame diagnostics include posed actors, sampled channels, skinned vertices, skeleton count and matrix bytes, palette uploads and upload bytes, plus triangles per view. A second camera can draw the same posed mesh again while sharing its skeleton.
