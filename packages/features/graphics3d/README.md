# @takten/graphics3d

Add 3D drawables, materials, lights and model playback to a Takten game. The existing renderer owns the device, views and frame loop. The feature uses Takten's ECS and scaled clocks so it can reconstruct a pose from a snapshot before any model has loaded. Three.js actions in the graphics backend evaluate the model's joint and morph tracks at those times.

## Registration

In a Takten game, install the 3D feature. For GLB and voxel models, also install the [media plugin](../../tools/media/README.md#voxel-delivery-and-cost).

```sh
bun add --exact @takten/graphics3d@alpha
bun add --dev --exact @takten/media@alpha
```

The [Foxfire example](https://github.com/Cyenoch/takten/tree/main/examples/spatial) shows how to combine a 3D scene, a portrait camera and a 2D HUD.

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

## Sample a pose

`clip` and `clip2` have independent `seconds`, `speed`, `playing` and `mode` controls. The second set has the suffix `2`. Both playheads can name the same clip. Set `weight` from 0 to 1 to give the first clip a share of `1 - weight` and the second a share of `weight`. Clear `clip2` for the first clip alone. Clear `clip` to restore the authored pose.

Each playhead starts at its specified local seconds when the component is added. Changing the seconds seeks. A speed change preserves the current time, and a negative speed runs backward. Use zero speed to freeze at the current time or `playing: false` to hold the explicit `seconds`. Looping wraps in both directions. Clamping stops at either endpoint. A zero-length clip samples at zero.

The simulation stores the anchor step, local seconds and speed in the Arena. The displayed time is `anchorSeconds + max(0, displayStep - anchorStep) * stepDt * speed`. Live frames interpolate between the last two completed steps. Pausing, seeking or restoring shows the selected step immediately. Presentation playheads use scaled frame seconds. Model duration is applied only when sampling, so later loads and additional cameras see the same pose at the same time.

## Gameplay poses and attachments

For a model driven by game states, put an `AnimationPlayer` or `AnimationStateMachine` from `@takten/animation` on the `Model3D` entity. Link the same source and scene in a [game clip](../animation/README.md#game-clips-for-3d-models). Use one driver per actor. Remove `ModelAnimation3D` when switching to gameplay playback. Stopping the player releases its pose. The renderer restores authored local transforms and morph weights before applying direct playback or showing the rest pose.

`sampleModelPose3D(world, entity, alpha)` borrows the current controller sample. `sampleDrawable3D(world, entity, alpha)` resolves ordinary transforms and socket-attached drawables, returning `null` for a broken attachment. Each actor has its own clone. All views, shadows and newly published picks share its display sample. A retained pick keeps its captured geometry and model resources through later playback and replacement.

Spatial frame diagnostics include posed actors, sampled channels, skinned vertices, skeleton count and matrix bytes, palette uploads and upload bytes, plus triangles per view. A second camera can draw the same posed mesh again while sharing its skeleton.
