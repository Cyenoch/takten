# @takten/media

Build plugins for fonts, sounds, textures, GLB and voxel models, Aseprite drawings and maps of Tiled and LDtk. The imports run before every build, also in `takten dev`, and the rest in release builds. Games only get the files and `@project/sounds`. Results are cached by content in `.takten/cache/media`, and the same input gives the same bytes.

```json
"plugins": [
  { "use": "@takten/media/fonts", "config": { "i18n": "src/text.ts" } },
  { "use": "@takten/media/audio", "config": { "loops": [{ "include": ["music/**"] }] } }
]
```

## `@takten/media/collision`

Register `{ "use": "@takten/media/collision" }` in `takten.json`. Keep one named output per `*.collision.json`, with a project-relative source. Put collision-only sources outside the assets folder so they stay out of game downloads. For example, a ramp recipe reads the rigid `Ramp` node in the `Harbor` scene:

```json
{
  "name": "gangway",
  "source": "collision/gangway.glb",
  "kind": "trimesh",
  "scene": "Harbor",
  "nodes": ["Ramp"]
}
```

Omit `nodes` for the whole scene. A selector names a unique node or a slash-separated ancestry path and includes its descendants. Instances and mirrored ancestors are baked in metres. An optional row-major 3 × 4 affine `transform` maps a separate proxy into the same body-local coordinates. Place the body in the scene once. Use a rigid proxy for a skinned, morphed or animated mesh. A `.voxel` source uses evaluated occupancy, cell size and pivot. Register `@takten/media/models` as well to edit voxel files in the session.

Share one catalog between `physics3dAuthoring(geometry)` and `physics3dPlugin({ backend, geometry })` in the game and verifier.

```ts
import { baked } from "@project/collision";
import { geometryCatalog3D } from "@takten/physics3d";

export const geometry = geometryCatalog3D([
  ...baked,
  {
    name: "terrain",
    kind: "heightfield",
    rows: 1,
    columns: 1,
    width: 1,
    depth: 1,
    heights: [0, 0, 0, 0],
  },
]);
```

Use a fixed `trimesh` for a passage. For example, make a 3 × 3 × 1 voxel arch with a one-metre cell and pivot [1, 0, 0]. Fill the two outer columns and the top middle cell. Sweep a sphere of radius 0.1 along −Z from (0.5, 0.5, 2) for three metres. It passes through the opening. Filling the bottom middle cell blocks it.

For a moving U, use three `hull` recipes named `left`, `right` and `base` selecting separate rigid proxy nodes, or separate voxel files with the same pivot. Use the same outer columns and the bottom middle cell. Place each as a collider child of one kinematic body. Sweeps at height 1.5 through X = −0.5 and 1.5 identify different children, while X = 0.5 stays open. A single hull fills that opening. For automatic approximation use `"kind": "decompose", "requestedParts": 4`. Set `"limits": { "parts": 4 }` to reject a seven-part result in full. Other budgets cover input bytes, grid cells, perimeter, corners, input vertices and triangles, and total stored vertices, triangles and bytes. Inspection reports the actual costs and limits.

### Planar masks

```json
{
  "name": "wall",
  "kind": "mask",
  "source": "collision/wall.png",
  "frame": {
    "x": 0,
    "y": 0,
    "width": 4,
    "height": 4,
    "trimX": 1,
    "trimY": 2,
    "sourceWidth": 7,
    "sourceHeight": 7
  },
  "threshold": 120,
  "pivot": [2, 2],
  "unitsPerPixel": 2
}
```

The frame selects a rectangle in the original image. Omit it to sample the whole image. Alpha must exceed the threshold. In Y-down coordinates each corner becomes `(framePixel + trimOffset − pivot) × unitsPerPixel`. Pivot and trim use untrimmed source pixels. Acceptance writes ordinary convex `Collider2D` children, preserving holes and separate islands. Changing occupied pixels requires another acceptance. Atlas packing and sprite playback are independent.

### Review and refresh

Select the local owner in the viewport and choose **Review collision**, or save a request such as `{"file":"wall.collision.json","destination":{"file":"prefabs/wall.prefab","body":"wall"}}` in `request.json`. Use the same inputs with the MCP tools `collision.inspect`, `collision.preview` and `collision.accept`.

```fish
bun run takten collision inspect request.json ./game --source disk --json
bun run takten collision preview request.json ./game --source session --json
bun run takten collision accept reviewed.json ./game --source session --json
```

Use `topic` of `parts`, `sources`, `geometry` or `uses` for inspection. Pass `nextCursor` as `cursor` with the same filters for the next page. For acceptance add the preview's `revision` as `expectedRevision` and `candidateHash` as `expectedCandidateHash` to the placement request. Keep the same source, destination, optional mask pivot and remapping. A changed input requires a fresh preview. The editor submits the batch as one undo step. Disk edits save immediately.

Refresh reuses named children and matching pieces. The preview applies each existing collider's local offset and rotation. The source and new parts use the body frame. If a removed piece still has edits or references, resolve the conflict or pass `remap` from a new part name to the old child entity ID.

Keep the recipe and its prefab or scene together in version control. The placement records the accepted collider fields and, for 3D, each hull's vertices or each triangle mesh's vertices and indices. Undo restores this geometry even when the output name stays the same. Play uses the selected snapshot for scene compilation, navigation and physics. Forward the options from `configure` to `createApp` so the backend registers that snapshot's shapes.

Decomposed part names include the output name. To rename an accepted output, remove its colliders and placement together, rename the output and accept the new parts. The editor rejects a standalone rename and deletion of a recipe whose parts are still in use.

## `@takten/media/models`

Add `{ "use": "@takten/media/models" }` to `plugins` in `takten.json` and enable `graphics3D()` for the target. Place a self-contained glTF 2.0 binary or a [voxel recipe](../voxel/README.md) in the assets directory. Use the asset-relative path, including the extension, in both scenes and code. For example, `assets/models/actor.glb` maps to `Model3D.source` set to `"models/actor.glb"`. A painted lamp can use `assets.asset("model3d", "models/lamp.voxel")`.

The plugin registers `.voxel`, `.lod` and `.motion3d.json` documents and their edit commands. It supplies the clip and state machine kinds when the project does not already register them. Put motion documents outside the assets directory. For example, `motions/actor.motion3d.json` can name `"model": "models/actor.glb"`. Each model has at most one motion document. The importer adds the authored takes to the delivered GLB and keeps the original file available for reimport.

### GLB profile

- Export triangles with positions, optional normals, tangents, vertex colors, UV sets 0 and 1, skins and morph targets. Include the skeleton and all joints in every scene using that skin. Use Takten cameras.
- The importer stores vertex attributes separately when a primitive mixes component types, such as float positions and normalized integer colors. This avoids uploading the full vertex record once per type.
- For offline quantization, export `KHR_mesh_quantization` with the GLB. The importer preserves the encoded vertex attributes in separate buffer views. Quantizing positions can change node transforms and inverse bind matrices. Recheck existing motion bindings after re-export.
- Embed PNG or JPEG images. Use core metallic-roughness, `KHR_materials_unlit`, `KHR_materials_clearcoat`, `KHR_materials_emissive_strength` and `KHR_texture_transform`. Each textured primitive must supply the UV set each map uses. Color and data maps can share an image with independent sampling and UV transforms.
- For `EXT_mesh_gpu_instancing`, supply at least one of translation, rotation and scale with equal counts. Use finite float vectors and unit quaternions (float or normalized signed byte or short). Every instance must have positive determinant. Use rigid meshes and opaque or masked slots. A blended `Surface3D` override on a batch fails the build.
- Animate node transforms and morph weights with step, linear or cubic spline interpolation. Each clip must target nodes in the selected scene. Joint display names may repeat.

`Model3D.scene` defaults to the file's default scene, or the first scene if none is declared. Select materials by `Surface3D.slot` and animations by `ModelAnimation3D.clip` and `clip2`. Each name must be unique within its kind and fit in 255 UTF-8 bytes. Unnamed entries use the zero-based index, e.g. `scene_0`, `material_1` or `clip_2`, appending underscores to avoid names already in use.

Each logical model path serves a version 1 JSON descriptor in development and releases. Read it with `readModelDescriptor3D(path, value)` from `@takten/assets` for names, clip durations in seconds and the ordered buffer and image paths. Bounds are unknown (`null`) for this profile. Each model owns its private files under `<path>.parts/<revision>/`. The media cache keys the complete generation by model content, motion content, logical path, target, requested animation data and tool versions. Builds check effective scene and prefab selectors on cache hits too.

### Generated model levels

Save a JSON recipe such as `assets/trees/grove.lod` next to a rigid GLB.

```json
{ "source": "trees/grove.glb", "scene": "Crowns", "ratio": 0.5, "error": 0.01 }
```

`source` is relative to the assets directory. The optional `scene` keeps just that scene and its dependencies. Omitting it keeps every scene. `ratio` is the target fraction of eligible triangles to retain, strictly between zero and one, defaulting to 0.5. A positive `error` limits the simplifier's estimated error in mesh-local units. Open boundaries, UV seams, foliage roots and attribute differences can stop reduction early. The importer rejects animated models, skinning, morphs and action documents.

Bind the source and the generated base on the same presentation entity.

```json
{
  "domain": "presentation",
  "Transform3D": {},
  "Model3D": { "source": "trees/grove.glb", "scene": "Crowns" },
  "VisibilityRange3D": {
    "base": "trees/grove.lod",
    "deviation": 0.02,
    "tolerance": 1.5,
    "minimumDistance": 12,
    "transition": 0.25
  }
}
```

The build checks the actual surfaces in both directions against `deviation` in model metres, including every instance transform. Choose `tolerance` in physical pixels and `minimumDistance` in metres. Check the transition at the camera spans and resolutions the game uses. The resident base costs its own buffers and images, and both levels draw during the transition.

The importer retains blended primitives and named index ranges. A masked batch can reduce branches with constant texture coordinates and uniform vertex alpha while preserving its cutout geometry. A selected scene must save triangles. An alpha override on a reduced material fails the build. Keep collision and navigation bound to the original geometry.

### Voxel delivery and cost

**Exact** merges compatible surface rectangles and carries cell colors in a nearest-sampled atlas. Parts that move independently keep their contact faces. Compare `staticTriangles`, `exactTriangles` and `triangles` to see the cost of movement and the final mesh. **Fit** tries bounded alternatives when the exact mesh exceeds an explicit ceiling. Inspect the silhouette, paint and contact changes in the [delivery preview](../cli/README.md#voxel-models-and-motion). Fitting operates on the delivered copy. If every candidate fails, `BUDGET_UNMET` reports the measured attempts and the source remains editable.

- `maxTriangles` limits indexed triangles across primitives. `maxGeometryBytes` limits `geometryBytes`, the sum of distinct vertex and index buffer views including their padding. `bindingBytes` counts the joint and weight attributes already included in `vertexBytes`.
- `maxTextureBytes` limits `textureBytes`, the decoded RGBA atlas at four bytes per pixel. `pngBytes` measures the encoded image.
- `inverseBindBytes` and `animationBytes` measure separate accessor payloads. `keyTimeBytes` is part of `animationBytes`. `bufferBytes` includes the image and binary padding. Adding `containerBytes` gives `glbBytes` for the standalone file.

The GLB export carries visual takes. Keep the motion document for sockets and the [game clips](../../features/animation/README.md#game-clips-for-3d-models) for gameplay cues, masks and state transitions. Release builds package compiled model data and private resources for the selected renderer.

### Skinned outfits

Use `@takten/media/model-bake` with the source glTF Transform document. Each
piece names a dedicated mesh leaf with indexed or nonindexed triangles, the
same skin, transform and parents as the other leaves, and no morph targets or
animation channels on the leaf. Animate the joints. Keep rigid props on sockets.

```ts
const coat = 1,
  bag = 2;
authorSkinnedOutfit3D(document, "Actor", [
  { node: "Legs", part: "legs" },
  { node: "Shirt", part: "shirt", coveredBy: coat },
  { node: "Jacket", part: "jacket", requires: coat },
  { node: "Pack", part: "pack", requires: bag },
  { node: "Short straps", part: "straps", requires: bag, coveredBy: coat },
  { node: "Long straps", part: "straps", requires: bag | coat },
]);
const bytes = await io.writeBinary(document);
const preview = await bakeSkinnedOutfit3D(bytes, coat | bag);
```

The GLB displays the default actor in standard viewers. Each optional mesh
is stored once, detached, with `mesh.extras.taktenOutfit` naming its unique
skinned target. Keep detached meshes when optimizing the source. The importer
joins compatible opaque or masked pieces by material and vertex layout before
delivery. Translucent pieces retain their order and draw separately.

On `primitive.extras.taktenParts` ranges, `requires` needs every selected bit
in the mask and `coveredBy` hides the range if any listed bit is selected.
The masks are unsigned 32-bit integers. Every detached triangle must require
at least one flag. Leave untagged triangles on the default mesh for permanent
parts. Keep each source primitive within three independent flags. The importer
splits additional independent choices across batches, each with at most eight
index views sharing the vertex data. Select a look with `Model3D.outfit`.

### Bake directional shadows

Pass the opaque static meshes in their world transforms to the offline baker. Each caster supplies an `Affine3D` matrix named `world`, XYZ `positions` and triangle `indices`. The direction points toward the sun and must have positive Y.

```ts
import { bakeDirectionalShadow } from "@takten/media/model-bake";

const sun = { x: 0.3, y: 0.7, z: 0.4 };
const options = { bakedTexelSize: 0.16, bakedHeightUnit: 0.01, side: 512 };
const png = await bakeDirectionalShadow(casters, sun, options);
await Bun.write("assets/roofs.layers.png", png);
```

Assign the texture to `Light3D.bakedShadow` with the same direction, texel size and height unit. The field spans `side × 30` samples per axis centered at the world origin after projection along the sun direction. Each height must fit within ±32,767 height units. Choose a layer side from 32 to 2048 in multiples of 32. One directory layer addresses up to 255 sparse depth layers. Rebuild after changing the sun direction or static geometry.

### Bake a sprite strip

Use `@takten/media/model-bake` in an offline Bun script. Parse the motion document with `readMotion` from `@takten/animation/motion`. Pass its asset-relative model path and the original file bytes to the same compiler used by the importer. Pick one to four times in seconds. All frames share an orthographic camera and scale, so the pivot stays fixed as the model moves.

```ts
import { deliverModel, renderMotionStrip } from "@takten/media/model-bake";

const { bytes } = await deliverModel(motion.model, sourceBytes, motion);
const { png } = await renderMotionStrip(bytes, {
  clip: "Bounce",
  times: [0, 1 / 15, 2 / 15, 3 / 15],
  camera: "front",
  width: 128,
  padding: 0.13,
});
```

Use the exported take name for `clip`. The result here is a transparent 512 × 128 PNG with the frames in time order.

## `@takten/media/fonts`

Reduces each TrueType or OpenType font to the characters the game shows: ASCII, the messages of the project's catalogs, and the texts in its scenes. The web gets WOFF2, mini games get TrueType. A character that the font lacks fails the build:

```
[fonts] body.ttf has no glyph for 1 character(s) … U+946B in message "menu.start" (zh-CN, locales/zh-CN.json)
```

| Option    | Meaning                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `i18n`    | The module that exports the result of `defineI18n`. Without it, messages are not read.                  |
| `fonts`   | Rules. The first one whose `include` matches a font applies; a font without a rule is shipped as it is. |
| `screens` | Messages that each screen shows, as patterns of keys. See below.                                        |

A rule:

| Option            | Default | Meaning                                                                                                                 |
| ----------------- | ------- | ----------------------------------------------------------------------------------------------------------------------- |
| `include`         | `**/*`  | Fonts, relative to the assets folder.                                                                                   |
| `keys`, `locales` | all     | Messages and languages that this font shows.                                                                            |
| `text`            |         | More characters.                                                                                                        |
| `files`           |         | Files of the project whose characters are all needed, e.g. tables with names.                                           |
| `input`           |         | What players can type: `"gb2312"` (6,763 Chinese characters and the symbols of that set), or files with the characters. |
| `allowMissing`    |         | Characters that the device may draw instead.                                                                            |
| `axes`            |         | Fixes axes of a variable font, e.g. `{ "wght": 400 }`.                                                                  |

- The plugin cannot see strings that only code has. Put them into the catalog, `text` or `files`.
- Text of other players is input too: a font for names or chat needs `input`.
- Fonts with CFF outlines (most `.otf`) are refused for mini games, which read TrueType only.
- Features and tables for vertical text are removed, because `@takten/text` has none.

### Characters by screen

With `"screens": { "menu": ["menu.*", "common.*"] }`, a loading screen can draw the characters of the next screen ahead:

```ts
import { characters } from "@project/characters";
await app.get(PixiText).warmUp(characters.menu["zh-CN"], style);
```

- It has the characters of the messages in each language, without ASCII, `…`, `•` and emoji. It also works in `takten dev`.
- A message that a language lacks counts with its text in every language, because one of them is shown instead.
- Messages in no screen are a warning; a pattern that matches no message is an error.
- `warmUp` prepares ASCII, `…` and `•` itself. Parameters, e.g. names of players, have to be passed in.
- Texts in scenes are not in it: the scene's data in `@project/documents` has them, with their font and size.

## `@takten/media/audio`

Turns WAV, FLAC and Ogg Vorbis into mp3, which every target plays. mp3 files keep their bytes and are only measured. There is no decoder for m4a, aac and webm here: list such files in `keep`.

A sound that is cut off, e.g. by a download that stopped, is an error. This cannot be seen in a WAV whose header does not say its length, in such a FLAC if it ends exactly between two of its frames, and in files of `keep`.

| Option                               | Default              | Meaning                                                                                       |
| ------------------------------------ | -------------------- | --------------------------------------------------------------------------------------------- |
| `music`                              | `music/**`, `bgm/**` | Stays in stereo, and is measured as a whole. Every other sound is an effect and becomes mono. |
| `loops`                              |                      | `{ include, start?, end? }` in seconds: what repeats, by default the whole file.              |
| `stereo`                             |                      | Effects that stay in stereo, which takes twice the memory.                                    |
| `keep`                               |                      | Shipped as they are, without an entry in `@project/sounds`.                                   |
| `loudness.music`, `loudness.effects` | -16                  | LUFS that `gain` aims at.                                                                     |
| `quality.music`, `quality.effects`   | 3, 4                 | Variable bit rate, 0 (best) to 6.                                                             |

```ts
import { sounds } from "@project/sounds";
sounds["hit.wav"]; // { duration: 0.4, loudness: -11.43, peak: -2.03, gain: 0.5907, delay: 0.025057 }
```

- The path is the one in the assets folder. `gain` is never baked into the file, and it never lifts a sound into clipping.
- Effects are measured by their loudest 400 ms, and mono as the same signal from both speakers.
- `delay` is the silence in front of the sound on hosts that ignore the mp3's gapless tag. Such a host decodes a buffer longer than `duration`.
- Pass the map to `audioPlugin({ levels: sounds })`, which applies `gain` and `delay`. A decoder that plays the gapless tag itself as silence would start another 1,152 samples later, and loops would click; nobody has checked WeChat and Douyin for this.
- A loop with silence at its ends or a jump at the seam fails the build. The converted file is checked too, not only the original. Whether a loop is gapless on a device also depends on how the host plays it.
- A warning says when mini-game music would need a `gain` above 1, which hosts cannot play.

## `@takten/media/aseprite`

Turns Aseprite files into pictures and clips. The Aseprite file stays the source: save it, and `takten dev` shows the change.

```json
{ "use": "@takten/media/aseprite", "config": { "from": "art", "separate": ["units/*"] } }
```

`art/units/hero.aseprite` becomes the folder `assets/units/hero.aseprite`:

| In Aseprite               | In the game                                                                                                                                                                         |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frame                     | A picture with the size of the canvas: `run/0.png` for the first frame of the tag `run`, `7.png` for one without a tag.                                                             |
| Tag                       | `run.clip.json` with a track on `Sprite.texture`. Without tags, all frames are one clip with the name of the file.                                                                  |
| Duration of a frame       | The time of its key.                                                                                                                                                                |
| Direction, repeat         | The order of the keys. A clip loops unless the tag has a number of repeats.                                                                                                         |
| Layers                    | One picture. With `separate`, each visible layer or group at the top of the list has its own pictures, in a folder with its name, and a track for the `AnimationPart` of that name. |
| Slices, nine-patch, pivot | `slices` of `@project/aseprite`, in pixels, by drawing, slice and picture.                                                                                                          |

```ts
import { slices } from "@project/aseprite";
const { borders } = slices["ui/panel.aseprite"].frame["ui/panel.aseprite/0.png"]; // for a NineSlice
```

- **In a clip, the import owns the track with the pictures, `length`, `loop` and `imported`.** That track is `Sprite.texture`, or with `separate` one for each layer. Everything else is yours, e.g. events, sounds and other tracks, also tracks with pictures of the drawing. It stays when the drawing changes, and its keys stay on their frame when frames are inserted or take longer. Repeated and ping-pong tags keep each key on the same visit to its source frame. If a frame is redrawn, keys use its position. Ambiguous frame matches and deleted playback passes with local keys block the import.
- `imported` says which tracks the import wrote, and what the frames looked like. Leave it in: without it, the import takes a track that it would write for yours.
- The build fails, and nothing of the drawing is written, if an addition has no place any more. `takten editor`, `takten apply`, `takten mcp` and `takten types` still open the project and name the place, so that you can repair it there.
  - A layer, or a change of `separate`, needs a track that you added.
  - An addition shows a picture that no drawing has any more, also because the drawing has another name now.
  - A tag or a whole drawing is gone or has another name, and its clip has additions. Rename the clip or the folder in the same way, or delete it.
  - A frame used by a skin, an extra binding layer or a skin set would disappear, move or become ambiguous. The diagnostic names the file and field, including when a different frame would reuse the old path. Restore the frame or update the binding before importing.
- Pictures the drawing no longer has are deleted: every file in its folder that is named with a number only.
- A concurrent clip save triggers a fresh preview. The importer checks all drawings before writing, restores failed clip and picture changes, and recovers interrupted updates at the next import. An independent save takes precedence over rollback. The first saved build after recovery accounts for the restored files and still rejects concurrent changes to its other inputs.
- **A save in the same instant can still be lost without a message**, here and in the import of maps:
  - On Windows, and on disks that cannot swap two files in one step, such as exFAT and some network drives: if it falls between the last comparison and the replacement. That is short, but a busy computer can make it longer.
  - On all others: if the program has had the file open since before the replacement and writes into it more than 5 ms later, or if it reads the file in the instant before the import takes its own version back.
- The files in the assets folder are ordinary files, written before every build, and only if they change. Commit the clips. The pictures can be left out of the repository if the drawings are in it.
- The editor refuses to rename the drawings and what is made from them, because the names come from the drawing, and to delete the clips.
- Hidden layers and reference layers are left out. The blend modes `hue`, `saturation`, `color` and `luminosity` are an error, as are pixels that are not square.
- Blend modes follow the W3C formulas. The pictures have not been compared with an export from Aseprite yet.
- Drawings are not trusted: the sizes that a file names are checked before anything is allocated for them. 512 MB are allowed for one picture, and for the unpacked pixels of all cels and tile sets together. The whole import can need more than that.
- Transparent borders are not cut off, so all frames fit on each other. With `separate`, small parts on a large canvas take as much room in an atlas page as large ones.

Bind a local marker to a slice by naming the frame path followed by `#slice=hand`. The marker follows timing changes and its frame path follows insertions. Deleting a referenced slice or moving it off that frame blocks the import and identifies the marker.

## `@takten/media/maps`

Turns maps of Tiled and LDtk into tile sets and tile maps. The file of the map editor stays the source: save it, and `takten dev` shows the change.

```json
{ "use": "@takten/media/maps", "config": { "from": "maps", "solid": { "Collisions": [1, 2] } } }
```

| In the folder `maps`                 | In the assets folder                                                                                                                                                                         |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tiled: `caves/one.tmj`               | `maps/caves/one.tilemap.json`. All Tiled maps share `maps/tiled.tileset.json`, with one more file per other grid.                                                                            |
| LDtk: `world.ldtk`                   | `maps/<level>.tilemap.json` for every level, and `maps/world.tileset.json`.                                                                                                                  |
| Objects, entities, custom properties | `maps/caves/one.objects.json` or `maps/<level>.objects.json`: an `ImportedMap` of `@takten/tilemap/import`. See [linked room objects](../../features/tilemap/README.md#linked-room-objects). |

- [Override individual cells or detach an editable copy](../../features/tilemap/README.md#editing-an-imported-map). Plain brush, paste, layer and document edits to source-owned data are refused.
- **Save Tiled maps and tile sets as JSON** (`.tmj`, `.tsj`). A `.tmx` without a `.tmj` next to it is an error.
- **Images have to be in the assets folder.** Choose them there in the map editor. Color keys, single-frame Aseprite files and same-sized image animation frames produce content-addressed PNGs under the map folder. Each atlas has a 16,777,216 pixel limit and a complete import can process up to four times that many pixels.
- `solid` says which IntGrid values of LDtk are walls. Every LDtk project in the folder needs the layers it names.
- What the engine's editor adds to the documents, e.g. areas and the `zIndex` of a layer, survives a new import. [What exactly](../../features/tilemap/README.md#importing-again) depends on the map editor. If an addition has no place any more, the build fails and writes nothing. The editor and the other tools still open the project, as with drawings. That includes the `zIndex` and `ySort` of a map that is gone or has another name: rename its two files in the same way, or delete them.
- The documents are written before every build, and only if they change. Commit them, or the additions are lost.
- Layer IDs follow reordering through prefabs and scene references. Removing a referenced layer blocks the update. Publication checks every output before writing, verifies sources before and after publication, and rolls back failed writes. A subsequent import first recovers interrupted map writes, preserving independent saves. The project import lock serializes importers.
- If a tile set file is gone but imported maps still name it, the build fails: their numbers of tiles come from it, and a new one would begin again. Bring it back, or delete the imported maps too. Then maps of your own that use the tile set may show other tiles.
- Review conversion differences before generation. Each refusal lists the affected features and their locations. Set `acceptConversion` to the reported review ID in the plugin config to accept that specific input revision. A source change requires a fresh review.
- `asset.rename` refuses the maps, their generated outputs, and the images they name: the next import would bring the old names back. `document.write` refuses to delete the documents. To rename an image, choose a copy with the new name in the map editor. An image that is not there, or only with other upper and lower case, is an error.
- Other files of deleted or renamed maps stay in the assets folder. Delete them by hand; `takten audit` lists those that nothing refers to.

## `@takten/media/textures`

Ships an ASTC form next to chosen images. `@takten/render-pixi` uses it on GPUs that can read ASTC, and the normal image on all others. Not tried on a phone or a mini-game host yet.

```json
{
  "use": "@takten/media/textures",
  "config": {
    "astc": [{ "include": ["atlas/main-*"] }, { "include": ["backgrounds/**"], "block": "6x6" }]
  }
}
```

It is off unless a project lists images, because both files have to ship. It saves memory on the GPU, not package size; `takten build` prints how many bytes each ASTC form adds. Measured on a 2048×2048 page of this game's sprites and on a blurry 2048×1024 background, both compared over black, grey and white after a round trip (astcenc 4.7 at `-medium`, PSNR; the plugin uses `-thorough`, which was 0.3 to 0.4 dB better on the sprites):

| Format        | GPU memory of the sprites | File, with gzip | Sprites | Pixels off by more than 16 of 255 | Background |
| ------------- | ------------------------- | --------------- | ------- | --------------------------------- | ---------- |
| PNG, as RGBA8 | 16.0 MB                   | 3.3 MB          |         |                                   |            |
| ASTC 4×4      | 4.0 MB                    | 1.4 MB          | 41.1 dB | 0.19 %                            | 58.8 dB    |
| ASTC 5×5      | 2.6 MB                    | 0.9 MB          | 37.1 dB | 1.43 %                            | 54.8 dB    |
| ASTC 6×6      | 1.8 MB                    | 0.6 MB          | 33.8 dB | 4.63 %                            | 52.1 dB    |
| ASTC 8×8      | 1.0 MB                    | 0.4 MB          | 29.2 dB | 12.37 %                           | 49.8 dB    |
| ETC2 RGBA8    | 4.0 MB                    | 0.9 MB          | 30.1 dB | 6.17 %                            |            |

- Sprites with outlines and alpha edges: 4×4. Larger blocks lose visible detail there, and in atlas pages they mix neighbouring images at the edges. Soft backgrounds of their own: 6×6 or 8×8.
- There is no ETC2: it takes as much memory as ASTC 4×4 and looks worse, and the encoder needed 17.8 s instead of 0.3 s at full effort.
- Put it before `@takten/build/images` in `plugins`, so that it gets the image before that reduces its colours.
- A pattern that matches no image fails the build.
- Never for colour tables (`ColorAdjust.lut`), normal maps and other images that are read as numbers.

## Packages

| Package                                                     | Licence           | Why                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subset-font`, `harfbuzzjs`, `fontverter`                   | BSD-3, MIT, BSD-3 | HarfBuzz as WebAssembly: nothing to install on the machine, unlike `pyftsubset`, which needs Python.                                                                                                                                                                                                                                                                      |
| `gltf-validator`                                            | Apache-2.0        | Khronos checks the source and converted data, including references and accessor contents. Source validation runs without an external resource loader. Takten checks the instance attributes that this version skips.                                                                                                                                                      |
| `@gltf-transform/core`, `@gltf-transform/extensions`        | MIT               | NodeIO handles GLB parsing, accessor layout and image extraction. Its writer shares textures by image and sampler, so the importer splits bindings used for both color and numeric data.                                                                                                                                                                                  |
| `@gltf-transform/functions`, `meshoptimizer`                | MIT               | Extract scenes, simplify rigid meshes with attribute weights and vertex locks, and compact vertex streams at build time.                                                                                                                                                                                                                                                  |
| `@gpu-tex-enc/astc`                                         | Apache-2.0        | Arm's `astcenc` 4.7 for macOS, Windows and Linux on x64; not for Linux on ARM. `@gpu-tex-enc/etc` was measured for ETC2. Basis Universal was not used, because games would have to ship its transcoder.                                                                                                                                                                   |
| `aseprite-io`                                               | MIT               | Reads the file and says what is wrong with it, and writes the files of the tests. `ase-parser` is used more, but checks nothing; `@pixelation/aseprite` cannot write. It is young: 0.1.0 was two weeks old when it came in, so it is pinned exactly, and is being checked for security by somebody else. None of them draws layers into one picture, so that is our code. |
| `@audio/encode-mp3`, `@audio/decode-*`, `@audio/loudness-*` | MIT               | WebAssembly or plain code, the same on every machine. `ffmpeg` would have to be installed.                                                                                                                                                                                                                                                                                |

The mp3 code is compiled from LAME and mpg123 (LGPL). It runs in the tools only and is in no game.

The test font is a subset of ZCOOL KuaiLe, under the Open Font License in `tests/fixtures/OFL.txt`.

### Directional sprites

Use `takten motion bake request.json`, MCP `motion.bake` or Animate → Review. Register `@takten/media/models` and the Sprite authoring components. Use a stable action ID from `motion.inspect`. A model alone excludes equipment. To resolve prefab overrides and the reviewed socket chain add `"placement":{"file":"scenes/owl.scene","actor":"owl","attachments":["hat/item"]}` alongside the asset-relative model.

```json
{
  "model": "owl.voxel",
  "name": "owl",
  "recipe": {
    "actions": [{ "id": "cheer", "samples": 18, "loop": true }],
    "headings": [0, 45, 90, 135, 180, 225, 270, 315],
    "width": 128,
    "height": 96,
    "padding": 2,
    "camera": "front"
  }
}
```

For a static model with no takes, use `{"id":"rest","samples":1,"loop":true}`. This creates a one-second hold per heading. Positive degrees turn +Z toward +X about +Y. Zero keeps the model or placement facing. The optional model-local `pivot` defaults to the origin, including the source grid pivot for voxels. One orthographic projection fits the entire ordered set with `padding` plus optional `outline` reserved in pixels on every edge. Copy `frame.anchor` (pixels from the top left) and `frame.pixelsPerMeter` into `recipe.lock` to compare edits at a fixed scale. The generated clip sets normalized Sprite anchors.

Loops exclude the terminal sample. For a one-shot use `"loop":false,"terminalHold":0.1` to include both endpoints and hold the final image for 0.1 seconds. Set `stepRate` to the game rate (default 60). The animation compiler rounds cumulative boundaries to thousandths of a step. The 0.6 s Cheer example spans 36,000 ticks with 2,000 ticks per image. Optional action `rootMotion` uses the gameplay node and extraction axes, leaving applied movement to the actor.

Set `start` to the zero-based frame in action → heading → time order and `limit` to 1–4. Continue with `cursor: nextCursor`. A single request fits all frames before drawing the requested range. `budget` can lower the pixel, geometry work and output byte limits. To export from any client repeat the preview request with its `expectedRevision` and `publish: {candidateHash, previous}` (use null for the first generation). Keep the resulting `sprite-bakes/<name>.spritebake` in the project. It contains the recipe, source and pixel digests, frame mapping, PNGs and ordinary clips. The normal build imports paths such as `sprites/owl/0-0.clip.json` and `sprites/owl/0-0/0.png` through the animation compiler and atlas. Keep the private cache out of version control.

Each action accepts `contacts` such as `[{"socket":"heel","support":"floor","from":0,"to":9,"axis":[1,0,0],"trialTravel":6,"tolerance":0.01,"condition":"straight"}]`. Indices are inclusive. On a loop, 16–1 covers the last two and first two samples of an 18-image cycle. Use separate intervals for heel, toe and overlapping feet. The support normal defaults to +Y. Distance and signed height are in model meters, time in unwrapped seconds, projected displacement in unrounded pixels. Supply `motion` in interval order with column-major 4×4 `actor` and `supportMatrix` transforms for applied movement, plus optional `occluded`. Otherwise the trial translates along the support-plane axis. `contactPage: {index:0,start:0}` returns up to 32 observations for the selected heading.

The travel suggestion subtracts the median pairwise along-axis slope per cycle from trial travel. Four distinct times, a strict majority within tolerance (meters per cycle), straight uninterrupted travel and agreement between simultaneous supports are required. Raw peaks include isolated misses. The residual removes only the fitted trend. At 2.451 px/m, a 14.25 m stride tested at 6 m misses by 10.11 px at sample 9 of 18. A single 1.5 m miss at sample 7 is 3.68 px even when travel is correct.

#### Inspect held sprites in play

In a Web development build opened with `?debug`, call `engineDevice.attach("stride")` before the action. Save the JSON string returned by `engineDevice.stop()` as a project-relative file such as `captures/walk.trace`. For an instrumented mini-game use the same capture controls. Select the world and entity in `frames[].sprites`. Capture records regular Pixi sprites on the main view, including both material paths. Each sample includes the submitted transform, logical anchor, trim rectangle and camera when available. Shader-specific displacement inside a draw is outside this measurement. The trace names the exact accepted file digests used by the run. A changed or missing generation prevents comparison.

Repeat the accepted bake request with the heading selected by `start` and add `"replay":{"file":"captures/walk.trace","world":"game","entity":65537,"support":"fixed","contact":0}`. For a moving platform replace `"fixed"` with `{"world":"game","entity":65538}`. Use the actual IDs in the trace. The contact index selects one confirmed interval. Review `atChanges` for changes of held image and `displayed` for every submitted frame. Values measure displacement in support coordinates. Each observation includes its step, display timestamp, world contact and, where available, reconstructed packed and screen coordinates. `delivery` isolates an atlas origin offset in logical pixels. `missing` reports unavailable evidence, including gaps, corrected predictions, other actions and times outside the plant. Pass `next` as `replay.start` to read the next 32 rows. A screen coordinate is a projection of the recorded submission. Visibility after occlusion requires checking the image.
