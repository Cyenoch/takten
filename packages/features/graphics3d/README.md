# @takten/graphics3d

Add 3D drawables, materials, lights and model playback to a Takten game. The existing renderer owns the device, views and frame loop. The feature uses Takten's ECS and scaled clocks so it can reconstruct a pose from a snapshot before any model has loaded. Three.js actions in the graphics backend evaluate the model's joint and morph tracks at those times.

## Registration

In a Takten game, install the 3D feature. For GLB and voxel models, also install the [media plugin](../../tools/media/README.md#voxel-delivery-and-cost).

```sh
bun add --exact @takten/graphics3d@alpha
bun add --dev --exact @takten/media@alpha
```

The [Suncrest example](https://github.com/Cyenoch/takten/tree/main/examples/suncrest) shows how to combine a 3D scene, voxel models, skeletal animation and a 2D HUD.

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

## Selection outlines

Add `Outline3D` to the displayed model, primitive or a common parent. The default `scope: "self"` selects one entity. `"subtree"` includes its `ChildOf` descendants in the same World, with nearer rules taking precedence. Remove the component to clear the selection. Up to 256 owners per World can select any number of descendants.

```ts
world.add(actor, Outline3D, { scope: "subtree", color: 0xffe066, widthPixels: 3 });
world.add(cabinet, Outline3D, { part: "handle", occludedOpacity: 0.25 });
```

Each view measures width in physical pixels from 0 to 127. Zero disables the line. `opacity` and `occludedOpacity` independently set visible and hidden coverage. Hidden lines default to zero. At equal distance a higher `priority` wins. Opaque and alpha-tested geometry uses the current pose and clipping. Blended surfaces do not enter the mask.

Set `extras.taktenPart` on a glTF mesh-bearing node or primitive to name a whole part. For a merged primitive, write `extras.taktenParts` at export, for example `[{ "part": "handle", "start": 18, "count": 12 }]`. Count final index entries, or vertices for nonindexed triangles. Use sorted, disjoint ranges of complete triangles. Repeated names select all their ranges, leaving gaps unselected. A primitive declaration overrides its node default. Names fit in 255 UTF-8 bytes. Rebuild these ranges whenever a tool reorders the triangles.

## Surface details and view-local openings

Scale UVs with `uvScaleX/Y`, then translate with `uvOffsetX/Y`. Each axis independently supports `clamp`, `repeat` and `mirror` via `wrapU/V`. The renderer expands trimmed and rotated atlas regions before building isolated mip levels. Set `polygonOffsetFactor` and `polygonOffsetUnits` for coplanar draws. See [managed lit surfaces](../../render/README.md#spatial-surface-shaders) for program channels and writer lifetime.

Static linear images get mipmaps even at unit scale. Set `Surface3D.anisotropy` to limit filtering on receding surfaces. The default `0` follows the quality tier, `1` disables anisotropy and `2` through `16` request a ceiling. Low, medium and high quality cap requests at 1, 4 and 8 respectively. The device may reduce the limit further. Only trilinear maps qualify. Imported glTF materials keep their sampler filters, including nearest sampling on voxel textures.

Live camera targets and dynamic canvases use a single level by default. Non-default UV scale, offset, wrapping or an explicit anisotropy setting requests mip generation for linear live images on refresh. Different UV transforms and anisotropy limits can share one mip chain. A perspective `Sky3D` samples the original panorama and uses its linear mip chain when the viewport minifies the sky. A matching `Environment3D` shares the decoded image and prefilters it for lighting.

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

The radius uses logical viewport pixels. A point may also name a displayed socket and local offset. Supply a target texture in the view's `destination` for portraits. Use `spatial.setCutaway(view, roof, foliage, outfit)` for independent openings. Each call replaces the set. Use disjoint, nonzero 32-bit masks and assign each surface to at most one focus, even when a focus is behind the camera. Both `1 << 31` and `0x80000000` select the highest bit. Pass `undefined` for an inactive focus or call `spatial.setCutaway(view)` to clear the view.

Only matching foreground surfaces are cut. The default shadow policy is `keep`. Devices with stencil-free spatial targets require an explicit `fallback: "dither"` for stencil requests. The dither threshold stays fixed in the original raster even when a pick uses a one-pixel camera.

`Decal3D` projects from the local XY rectangle along negative Z through `depth` meters. `receiverMask` selects render layers and `normalCos` filters facing. The renderer applies projectors in ascending order with stable entity ties. It blends paint after vertex and instance tinting, then lights the result once. On WebGL2 and WebGPU, a lit receiver can blend a projected `normalMap` with its surface normal using the paint coverage. Recycle a bounded pool by setting `visible` to false when a mark expires.

Use `decalPose3D({ point, normal }, depth, roll)` for a world-space contact. Set the pose on a root `Transform3D` and use the same positive depth on the decal. Half the volume extends into the receiver. At zero roll the top of the image points toward world −Z on level ground and up on vertical walls. Positive roll turns the image around its outward normal in radians. Keep a short projection depth to avoid painting nearby parallel surfaces.

Adjacent projectors with the same paint and normal textures share bindings. The available fragment texture and sampler slots depend on the device, receiver maps, projection table, lighting, environment, panorama and shadows. The default `fallback: "require"` reserves the normal and reports the entity if the receiver cannot support it. Set `fallback: "color"` on every projector in a shared run to allow paint alone. The renderer reserves required inputs first, then keeps optional normals in projection order as space allows. Adjacent runs with the same remaining inputs merge.

Three.js supplies material lighting, native instance buffers and shadow passes. Its DecalGeometry clips one input mesh. Evaluating projectors at the receiver preserves deformation, masking, and per-view coverage without a second geometry copy. The backend composes these inputs with the existing GLSL and WebGPU material hooks.

## Sample support surfaces

Describe a floor, board, bridge, stair tread or water surface as a `SupportPlane3D`. Its `contains(x, z)` tests the world footprint, including holes. Supply an inverse world matrix in `local` for a sloping or transformed plane. `height` is local Y when that matrix is present, otherwise world Y. `supportPlaneY(plane, x, z)` measures one such surface.

```ts
import { supportAt3D, supportRay3D, type Support3D } from "@takten/graphics3d";
import type { ScreenRay3D } from "@takten/render";

function contacts(surfaces: readonly Support3D[], ray: ScreenRay3D) {
  const foot = supportAt3D(surfaces, 1, 3, { floor: 1, maxY: 4 });
  const impact = supportRay3D(surfaces, ray, { water: true });
  return { foot, impact };
}
```

A `SupportTerrain3D` pairs an immutable heightfield with its inverse world matrix and an optional world footprint. Queries use the original triangles, including when the displayed mesh has a coarser resolution. The optional ray filter `accept(surface, x, y, z)` receives each potential world contact. Rejecting it continues the traversal, including on the same heightfield. A point selects the highest eligible surface at or below the optional ceiling. A ray selects the first plane or front-facing triangle within its inclusive distance range. Water is opt-in, and ties follow array order. A hit gives the world point, unit face normal, kind, stable source ID, material, floor and optional building ID. A miss returns `undefined`.

`supportHeight3D(local, height, x, z)` measures the same world Y before testing a footprint. A plane parallel to the query has no unique height.

### Water and shore contacts

Use `supportRegion3D(edges, local, height)` for an immutable array of local XZ edge pairs `[ax, az, bx, bz, ...]`. Edges can occur in either direction. Closed outlines alternate between land and water, including islands and holes. The returned predicate projects a world XZ query through the inverse model matrix `local`. Retain the array while the geometry is the same to reuse its edge index.

Add `waterPlane3D({ id, height, edges }, pose, terrain)` to the support list. Supply the model's world matrix as `pose` and the current terrain under the water. Keep bridges as separate supports and request `{ water: true }` for rain, projectiles and drawing water. The sheet follows its model and disappears wherever the bed reaches the water. Wind and contact rings affect appearance only.

Author the bed as opaque geometry and select a separate, unbatched water slot with upward normals on `Surface3D`. Use `kind: "basic"`, `alphaMode: "blend"` and `sourceAlpha: "premultiplied"`. A managed surface replaces that slot and receives its vertex colors. The material reads the completed opaque color and depth. It rejects refracted samples in front of the sheet and falls back to incident sky for reflections outside the view. Its four arguments are linear water tint, optical depth scale, edge coverage from zero to one and a world XZ current vector. The current length controls streak strength up to one. Use zero for still water. The selected slot and its vertex colors tint the water body, leaving reflected objects and sunlight in their own colors.

```wgsl
// @spatial shore
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return shoreSurface(vec3<f32>(0.10, 0.35, 0.45), 1.0, 1.0, vec2<f32>(0.0));
}
```

Create a `ShoreRipples3D` for the scene. Each displayed frame call `begin()`, then `add(worldX, worldZ, age, strength, duration)` for active contacts. Age and duration use seconds. The default duration is 0.36 seconds. The twelve strongest remaining impulses share the same field across adjacent sheets. Commit `{ uniforms: ripples.uniforms(pose, weather.wind, light) }` through the writer for each sheet. Supply linear sky and sun RGB and a unit direction toward the light in view space. Omitting the light uses daylight defaults. Register the shader in `surfacePrograms` for native rendering. Resample the same contacts and wind time on pause or seek and release the writers on scene exit.

### Attach static display branches

Compile `terrainAttachments3D(scene, tileId, feet, supportParts)` once per occurrence. The tile ID comes from `terrainPlacements(scene)`. Omit it for an external survey. The optional `feet` record maps authored IDs to local contact points. A missing foot uses the origin. Pass the sheet and a world matrix lookup to `plan.offsets(terrain, basis)`, then call the resulting function with each ID in `plan.anchors` and its authored world matrix. Add the returned world Y displacement to the branch's display matrix. Each static anchor carries its visual children and keeps its original rise above the common carrier.

Add a `planes` array to the sheet for additional supports, such as the deck of a bridge. List their presentation part IDs in `supportParts` so the plan accounts for shared parents. `plan.carriers` maps each bound support part ID to its game anchor and original world basis. Refresh offsets after a transform, surface or mask changes. The plan retains heights for feet outside the old and new projections of a brush stroke. It rebuilds after an unrelated sheet replacement or a moved sheet. Use a fresh plan when the scene hierarchy changes. The [editor viewport](../../tools/editor/README.md#terrain-attachments) applies this calculation to unsaved input.

## Building spaces and sections

Use `buildingInteriors3D(scene)` to resolve all `Interior3D` boxes and `Opening3D` faces through their presentation anchors. Each opening has a world basis with local X and Y spanning its normalized face axes in XYZ order. Its local +Z points out of the source room. Use the inverse transpose for a world normal under nonuniform scale. Pass stable room IDs, building IDs, integer storeys, door states and stair landings to `buildingSpaces3D`. Omit an endpoint for the outdoors. A stair joins two different storeys. Its bottom and top use the same world X/Z and floor coordinates as a navigation link.

Use `buildingPlane3D` to split a local floor around rectangular openings, including overlapping cuts. Add its `slabs` for physical cover and the plane itself to `supports` for walking and ray queries. Each slab transforms the centered unit X/Z square at Y = 0. Its floor number identifies the surface, so a ceiling above floor 0 belongs to floor 1. Independent sloping patches can model pitched roofs. A room can supply a wider walkable footprint than its optical box. Mark a balcony or an open landing `outdoor`. The snapshot borrows immutable inputs. Replace it after construction, demolition, door changes or a restore.

`roomAt(x, z, floor)` tests one storey. `cover(x, y, z)` returns the first physical slab strictly above a point and `rooftop(x, z)` returns the highest. `openAbove` checks every intervening layer through an inclusive destination floor. Equal hits use stable ID order. `passable` follows enabled passages. `transmission` maximizes the product of acoustic gains along a path. The game chooses each passage's gain and traversal policy independently.

Set `section.building` to the occupied building ID or a read-only set of IDs for a floor plan. Apply `sectionPart3D` to each part. Submit hidden casters with `VisibilityRange3D.shadowOnly` and show a colour-only cap on cut foreground walls. Keep a standing surface out of the active `Cutaway3D` groups. Lower floors remain available behind holes.

Use `clips` to exclude rain under physical cover and along the sight line to the exposed floor of a section. Pass the streak radius in world units. For `m02`, `m12` and `m22`, use the camera's backward axis for orthographic views or the vector from the sample to the camera for perspective views.

Build once per structural revision. Sorting costs O(n log n). Each panel occupies the X bins its projection overlaps, at most ⌈√n⌉ per panel. Point queries visit one bin, projected streaks visit the intersected bins, and a storey query scans that storey's rooms. A passage search uses O(rooms + passages) temporary storage and at most O(rooms² + passages) time. No query requires mesh data, a physics world or a renderer.

## Streamed presentation parts

Add `VisibilityRange3D` to a presentation drawable. Its `chunk` references a shared presentation part for coarse rejection. A zero reference keeps the occurrence independent. Distances are meters. Zero `far` and `shadowFar` disable the respective cutoffs. The renderer refits bounds using the full sampled transform and chooses instances separately per view.

For a rigid model put the exact asset on `Model3D.source` and a coarse asset or [generated level](../../tools/media/README.md#generated-model-levels) on `VisibilityRange3D.base`. Supply a positive local `deviation` in meters. The build checks both directions against the delivered triangles by material slot. Each view uses the nearest distance to the bounds and the projected error in physical pixels.

With `transition: 0`, crossing `minimumDistance` or exceeding `tolerance` requests the exact model. Coarsening waits for `residence` successful refreshes and applies the fractional `hysteresis` margin. A positive `transition` uses a reversible band instead. For example, `0.25` starts blending at 75% of the pixel tolerance or 125% of the minimum distance and reaches full detail at either limit. Both levels draw with complementary pixel coverage inside the band. Blended materials draw once. The full base stays visible while the exact asset is pending or over budget. Frame diagnostics expose requested and displayed handles, temporary excess and fallback cause.

An `Interior3D` is a transformed unit box centered at the origin. Its six references must cover the faces with opaque boxes for rejection. Set `zone` on enclosed drawables and bounded local lights. An `Opening3D` connects `from` to another zone or the exterior. Its center and size use the two remaining local axes in XYZ order, within [-0.5, 0.5]. Uncertain boundaries admit the zone. The mesh supplies the actual hole.

Set `Interior3D.skyVisibility` to the fraction of linear ambient, hemisphere and environment light that reaches the interior (0 to 1, default 1). For example, `world.add(room, Interior3D, { skyVisibility: 0.18 })` retains 18% at depth. Fit the box to the inner space. A floor may coincide with its bottom face. Keep exterior faces on or outside the boundary. Lighting follows each lit surface point, including moving and instanced objects, independently of `zone` membership and wall references. Direct lights and emission keep their own intensity.

An exterior opening restores full sky at the rectangle and fades to the interior fraction over `Opening3D.skyReach` meters (default 2.5). Zero closes this light path. A passage to another room admits no exterior light. Overlapping openings use the strongest transmission and overlapping rooms use the darkest result. Low, medium and high quality evaluate up to 2, 4 and 8 nearby rooms per view, with up to 12, 20 and 32 exterior openings respectively and at most 12 per room.

When a perspective view reaches either limit, a room approaching the cutoff fades toward outdoor light. An opening approaching its cutoff fades toward its room's lighting. Both transitions follow the current camera pose, so each player can look through a different doorway.

Supply centered heightfields with `graphics3D({ terrain: { ridge: field } })` and use `Terrain3D.source = "ridge"`. Read an authored tile with `terrainSource(app, name)`. A missing binding raises an error. For optional surveys, `tryTerrainSource(app, name)` returns `undefined` when absent. Use `replaceTerrainSource(app, name, field)` to publish a new immutable field, or pass `undefined` to remove the binding.

Tile cell ranges are half-open. Zero end indices extend to the outer boundary. Adjacent tiles use the same transform, boundary samples and normals even when their interior strides differ. Set `Terrain3D.morphBand` to a fraction in (0, 1] to morph the interior before reducing detail. Zero keeps the authored stride. A larger band starts blending earlier. Each view uses the actual raster resolution and projection, so zooming in restores detail. `VisibilityRange3D.minimumDistance` keeps the original mesh nearby and `tolerance` limits projected error (defaults 0 m and 1 px). Terrain level selection affects rendering and displayed picks only. Physics and navigation use the original heightfield.

A presentation camera can use `Sky3D` for its equirectangular background independently of `Environment3D` lighting. Yaw is in radians. WebGL2 and WebGPU integrate `Fog3D` in linear color on built-in and managed PBR surfaces. Density and height falloff are inverse meters. Distance and combined fog begin at `start` meters along the viewing ray. Height fog integrates the entire ray. The horizon blends toward the visible sky or the camera clear color using forward depth. Additive draws attenuate their light. Managed unlit shaders own their final color.

### Light and shadow budgets

Each view rejects bounded lights that miss the frustum, then ranks required lights first. Within each class, higher `Light3D.priority` wins, followed by estimated screen contribution. Particle lights share the local budget. The frame diagnostic counts frustum rejections in `culledLights` and excess visible lights in `omittedLights`.

Set `Environment3D.localLights` on the camera. The default `"auto"` admits 4, 8 or 16 local lights on low, medium or high. Use `"clustered"` for streets and interiors with many fixtures. It admits 4, 64 or 256 and narrows the local list by screen tile and view depth. Depth slices are linear for orthographic views and logarithmic for perspective views. Small or densely overlapping lists can take a direct path. Use `"direct"` to compare the same expanded budget with all admitted lights evaluated at each receiver. The expanded budget covers built-in and engine-managed PBR materials. A custom WebGL2 material that accesses Three's own light arrays has a 16-light limit.

For example, give a lamp that can shine across a doorway a finite range and require occlusion. Put its emitter outside the opaque shade.

```ts
world.add(camera, Environment3D, { shadows: true, localLights: "clustered" });
world.add(lamp, Light3D, {
  kind: "point",
  intensity: 9,
  range: 6,
  castShadow: true,
  shadowNear: 0.06,
  occlusion: "required",
});
```

The view shares 1, 2 or 4 local shadow slots across both policies. A point occupies one slot and renders six faces. A spot points along local −Z and needs a half-angle strictly between 0 and π/2. Its world direction must remain finite and nonzero at GPU precision. If a moving parent collapses this axis, the renderer skips the light with `invalid-direction` until the axis recovers. Shadowed emitters need `0 < shadowNear < range`.

| Quality | Required spot | Required point face | Optional shadows |
| ------- | ------------- | ------------------- | ---------------- |
| Low     | 256²          | 128²                | None             |
| Medium  | 512²          | 256²                | Spots            |
| High    | 1024²         | 512²                | Spots and points |

While shadows are enabled, a required light loses its direct contribution if coverage is unavailable. The default `"optional"` policy keeps the direct light when the map budget runs out. `Environment3D.shadows: false` explicitly disables shadowing for the view. Set `castShadow` on opaque walls and `receiveShadow` on surfaces that should darken. Give transparent glass a separate model with casting disabled. An explicitly casting blended surface blocks the whole face. Masked surfaces respect the alpha cutoff. Set `Cutaway3D.shadow` to `"keep"` for a wall that still blocks light when the camera fades it.

A camera's colour pass and its shadow passes have separate distance limits. Keep `VisibilityRange3D.shadowFar` at zero on walls that must block light at every distance. A positive value removes a caster when the closest point on its world bounds reaches that distance from the camera, even for required lights. The ordinary `far` limit only hides its colour.

Set `VisibilityRange3D.shadowOnly` on a roof to reveal the room from any camera distance. The roof stays out of camera colour, depth and picking. Its `castShadow` flag, layer and shadow reach still control which maps it contributes to. Set the drawable's `visible` flag to false to remove it from all passes.

Local shadow caching is enabled by default. A moving door or actor refreshes its affected shadow work. To compare with a full redraw, set `Environment3D.shadowCache` to `false` on the same camera.

New directional lights use `shadowCascades: 0` to follow the quality tier. Low requires `lowShadow` and uses one 1024×1024 map. Medium fits two 1024×1024 maps to the camera frustum and high fits four. An explicit count from 1 to 4 is capped by the tier. One map uses the light's own position, `shadowSize`, `shadowNear` and `shadowFar`, at 2048×2048 on high. Saved directional lights from before Light3D version 3 migrate to one map.

With multiple cascades, the light's rotation sets the direction. Shadows cover each view up to the smaller of `shadowFar` and the camera's `shadowDistance` (or its far plane). Set `shadowFar` at least as far as `shadowDistance` to keep the full camera fade. `shadowSplitLambda` interpolates between uniform and logarithmic splits (default 0.75). The last `shadowCascadeBlend` fraction of each inner slice blends into the next (default 0.1). `shadowCasterMargin` extends each slice toward the light by 40 metres by default so that offscreen occluders can still cast. `shadowNormalBias` sets the first slice's maximum offset in world units. The offset scales with the texel size and falls to zero on surfaces facing the light.

### Indirect diffuse lighting

Bake a room in its local frame with `lightProbeSurfaces` and `bakeLightProbeVolume` from `@takten/media/model-bake`. Pass the selected GLB scene, transform relative to the volume centre and effective `castShadow` of each model. Supply the same fixed emitter positions and ranges used at runtime. The bake stores reflected diffuse light and visibility data. Direct illumination remains live.

Register the resulting bytes by name in `graphics3D({ probes: { hall: bytes } })`. Add `LightProbeVolume3D` with `source: "hall"` to a `Transform3D` at the volume centre. Size and resolution come from the bake. The volume follows the transform of its parent. The low, medium and high tiers admit 2, 4 and 8 volumes per view. Raise `priority` to favour one volume where several overlap. Lightmapped surfaces use their baked lighting. Where all neighbours are blocked, the receiver keeps its environment lighting.

Set `enabled: false` when a removed wall or fixture invalidates the bake. Use `replaceLightProbeSource(app, name, bytes)` to install a matching field or pass `undefined` to withdraw it. For asynchronous loads, call `beginLightProbeLoad(app, name)` before starting the request. Pass the returned function the bytes once. It returns `false` for superseded requests, scene changes or a restored timeline. Missing, pending and failed replacements withdraw the previous field immediately.

### Baked directional shadows

Set `Light3D.bakedShadow` on one directional light visible to a view. Use a fixed direction toward the light with positive world Y. Bake opaque, stationary casters with `bakeDirectionalShadow` from `@takten/media/model-bake` and save the result as a `.layers.png` asset. Match `bakedTexelSize` (0.16 m by default) and `bakedHeightUnit` (0.01 m) to the bake. Regenerate the field if the direction or static geometry changes.

Lit surfaces with `receiveShadow` sample the field where real-time shadows fade out, including tiers with no live shadow map. Their direct sun visibility blends into the live result at close range. Moving characters can receive the static shadow and cast their own nearby. `Environment3D.shadows` controls both sources.

## Terrain finishes and foliage

Register a generated shader with `graphics3D({ terrainMaterial: LANDSCAPE_SHADER })` and add it to native `surfacePrograms` in opaque mode. Start its WGSL file with `// @spatial terrain` and define `fn terrainWeights(paint: vec3f, elevation: f32, slope: f32) -> vec4f`. The inputs are the linear base texture color, local Y in meters and inclination from 0 on level ground to 1 on a wall. Return weights in layer order. The compiler normalizes them, uses layer zero for an empty mask and blends rotated samples in local XZ with explicit gradients.

Set `TerrainSurface3D.layers` to a [linear material stack](../../render/README.md#spatial-surface-shaders). The first four square pages supply tangent normal XY in red and green, height in blue and roughness in alpha. Encode a flat normal and neutral height as 0.5. Set `tileSize` in local meters, `relief` for normal strength and `blendWidth` for height transitions. On a `Terrain3D` tile use a textured, opaque, lit `Surface3D` with no slot or shader. On a `Model3D` select an opaque lit material by its original name in `TerrainSurface3D.slot`. It keeps its base map and UV transform. A separate `Surface3D` can target another slot.

Add `Foliage3D` to a presentation model. Select a material by `slot` or leave it empty for the whole model. Set `rootY` and the full-response `height` in local meters. A merged mesh can supply `_TAKTEN_FOLIAGE` as a glTF FLOAT SCALAR per vertex giving the nonnegative local height above its own root. Zero pins a vertex. For rigid branches sharing a leaf atlas, set `solidU` and `solidV` to their common base texture sample. Use `fadeStart` and `fadeEnd` in meters to lower short ground cover with distance.

Each presentation frame call `setFoliageWind3D(app, weather.wind, groundY)` with the same weather time used for rain. Each view centers its 48 m contact field where its center ray meets that ground height. Add `FoliageBender3D` to displayed actors and set `strength` to zero when they leave the ground. The field relaxes as weather time advances. Pass `undefined` for wind on teardown to clear the history.

## Spatial weather

Use `windField3D(time, { x, z }, amplitude)` to sample wind from elapsed seconds and a world velocity in metres per second. The direction points downwind. Multiply it by `speed + gust` to move precipitation, leaves and waves together. Use the same clock for every consumer.

Store `wetness` and `snowCover` in the simulation. At each weather boundary call `advanceWeather3D(cover, rate, seconds)` with signed fractions per second. Positive rates add moisture or snow. Negative rates dry the ground or melt snow into water. Amounts stay in [0, 1]. Combine the result with the wind and the current rain and snow intensities in a `SpatialWeather3D` sample. Sample intermediate frames from the saved cover without writing to it.

For `surfaceWeather3D(cover, surface)` use physical overhead shelter, the Y component of the world unit normal and material porosity in [0, 1]. Obtain `depression` from `weatherDepression3D(point, heightAt)` on the same support. It samples four adjacent points spaced 0.5 m apart, reaches full coverage at 5 cm of mean relief and drains at a missing or lower neighbour. A bridge must return `undefined` at its edge even if a lower support exists there. Puddles collect on saturated, near-level surfaces. Snow builds up on exposed upward faces.

Build `weatherGround3D(supports, spaces, materials)` once per immutable support and building revision. Feed `sample(x, z, spacing)` to the material coverage map and use `at(cover, hit)` at a contact. The result distinguishes the highest roof from the surface that can collect water. The material table maps names to porosity and may supply sub-grid relief for flat terrain.

Use `bindWeatherSurface3D(world, camera)` to opt a 3D camera into wet and snowy lit surfaces. Call `update(weather, ground, center, spacing)` using the same ground and weather as contacts. Choose a world center near the visible floor. The default spacing of 0.5 m spans 30 m. Each of the 60 by 60 cells stores the nearest sampled roof, water level or support height, porosity and relief. Heights resolve 1/128 m within about 256 m of the vertical origin. Cell selection is nearest-neighbour, so fine edges can differ by half a cell. The response fades out near the grid boundary.

The camera table occupies 14,432 bytes. A pan samples only new rows and columns. Replace the ground after support edits to invalidate the grid. Lit opaque receivers apply the response before projected marks. Objects below physical shelter and submerged beds stay free of snow. Check `isCurrent()` after restore, rebind a stale camera and call `release()` at teardown.

`Precipitation3D` implements `ParticleRows3D`. Bind it to a quad flipbook using the `frame`, `color`, `opacity`, `size` and `rotation` attributes. Call `sample(view, weather, { supports, spaces, section, floorY, ripple })` once per active update. The field spans 48 metres around the view, with up to 64 visible edge drips. Existing world contacts survive camera movement. The optional ripple callback takes world X/Z, age in seconds and normalized strength. Use `precipitationClipped3D(ground, view, x, y, z, pad)` for related world marks. It traces the sight line through each perspective point and uses the parallel camera direction for orthographic views. Release the particle binding on scene exit and rebind after a timeline change.

`WeatherTracks3D.step(time, hit, surface, facing)` records an actual touchdown in seconds and radians. `sample(time, snowCover, { supports, spaces })` returns up to eight fading prints for `Decal3D` and short splash samples. A replacement roof retires prints on a newly sheltered floor. Append each splash to the current frame with `precipitation.splash(view, ground, point, age, strength, water)`. Clear the history when leaving a scene or changing timeline. The print texture points up the image for world −Z at zero heading.

The [Three.js rain example](https://github.com/mrdoob/three.js/blob/r188/examples/webgpu_compute_particles_rain.html) samples a rendered height target on the GPU. [three.quarks](https://github.com/Alchemist0823/three.quarks) uses a separate particle renderer. Takten needs support identity, physical cover during cutaways and headless replay on the same timeline. Analytic precipitation uses the engine's existing spatial particle output and reads the current support data directly.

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

Set `Model3D.outfit` to the flags for the items currently worn. An actor can change
clothes mid-action, keep the same hand socket and share its model with actors
wearing other items. Zero selects the default look. The flags refer to the
[named ranges of the displayed model](../../tools/media/README.md#skinned-outfits).
For example, a coat with flag 1 and a pack with flag 2 use `outfit: 1 | 2`.
Keep rigid tools on their existing socket attachment.

For a model driven by game states, put an `AnimationPlayer` or `AnimationStateMachine` from `@takten/animation` on the `Model3D` entity. Link the same source and scene in a [game clip](../animation/README.md#game-clips-for-3d-models). Use one driver per actor. Remove `ModelAnimation3D` when switching to gameplay playback. Stopping the player releases its pose. The renderer restores authored local transforms and morph weights before applying direct playback or showing the rest pose.

`sampleModelPose3D(world, entity, alpha)` borrows the current controller sample. `sampleDrawable3D(world, entity, alpha)` resolves ordinary transforms and socket-attached drawables, returning `null` for a broken attachment. Each actor has its own clone. All views, shadows and newly published picks share its display sample. A retained pick keeps its captured geometry and model resources through later playback and replacement.

Spatial frame diagnostics include posed actors, sampled channels, skinned vertices, skeleton count and matrix bytes, palette uploads and upload bytes, plus triangles per view. A second camera can draw the same posed mesh again while sharing its skeleton.
