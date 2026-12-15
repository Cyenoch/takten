# `@takten/sprite`

Textured rectangles: plain, animated, nine-slice, tiled, and shifted by parallax. And effects on them: hit flash, squash, outline and after-images.

```ts
const panel = world.spawn();
addTransform(world, panel, { x: 100, y: 50 });
world.add(panel, Sprite, { texture: assets.texture("panel.png"), layer: layers.index("ui") });
world.add(panel, NineSlice, { width: 300, height: 120, left: 12, top: 12, right: 12, bottom: 12 });

// A backdrop that fills the screen, moves at 30% of the camera's speed and drifts to the left.
const clouds = world.spawn();
addTransform(world, clouds);
world.add(clouds, Sprite, { texture: assets.texture("clouds.png"), zIndex: -10 });
world.add(clouds, TilingSprite, { mirrorX: true });
world.add(clouds, Parallax, { factorX: 0.3, factorY: 0.3, driftX: -10 });
```

- `NineSlice` and `TilingSprite` are added next to a `Sprite`, which keeps the texture, tint, layer and order. An entity has at most one of the two.
- Both work with regions of a sheet (`regionPath`).
- `Parallax` also shifts everything below the entity (`ChildOf`). It only shifts the picture: transforms, physics and snapshots never see it.
- `minX`, `maxX`, `minY` and `maxY` limit the camera position that a `Parallax` follows.
- Every view has its own shift: each half of a split screen, and cameras that draw into a texture.
- For renderers: `world.getResource(ParallaxFrame)` has `show(view)`, and then `of(entity, out)` gives the shift in that view.

## Frame sequences

Define textures in order with `assets.defineSequence(name, paths)` and set the returned handle as `SpriteAnimation.sequence` on an entity with a `Sprite`. The sprite plugin advances game entities in fixed simulation steps and `app.presentation` entities in scaled frame time. Set `loop: false` for a one-shot sequence. It sets `playing` to `false` on the final texture, allowing the caller to recycle or remove the entity.

## Effects

They only change the picture: transforms, colliders and children stay where they are. Each also applies to everything below the entity (`ChildOf`).

```ts
// In a system, when something is hit:
flash(world, enemy); // white for 3 steps
squash(world, enemy, 6); // 9% flatter at most, then it springs back
// While it is selected, and during a dash:
world.add(enemy, SpriteOutline, { color: 0xffd040 });
world.add(hero, AfterImage2D, { color: 0x80c0ff });
```

| Component       | Field       | Default    |                                                                                        |
| --------------- | ----------- | ---------- | -------------------------------------------------------------------------------------- |
| `Flash2D`       | `color`     | `0xffffff` | Replaces the colours; `Sprite.tint` multiplies, so red cannot get white                |
|                 | `amount`    | 1          | 0 shows the picture, 1 only its silhouette                                             |
|                 | `seconds`   | 0          | Until it removes itself, at full `amount` to the end. 0 stays. `flash()` uses 0.05     |
| `Squash2D`      | `value`     | 0          | 0.2 is a fifth lower and as much wider, -0.2 a fifth taller. Shown up to 0.4 both ways |
|                 | `velocity`  | 0          | `value` per second. `squash()` adds to it, so hits add up                              |
|                 | `frequency` | 7          | Swings per second. 0 has no spring: `value` stays what a clip or tween makes it        |
|                 | `damping`   | 0.3        | 1 comes to rest without swinging past                                                  |
| `SpriteOutline` | `color`     | `0xffffff` |                                                                                        |
|                 | `alpha`     | 1          |                                                                                        |
|                 | `width`     | 2          | Logical pixels on the screen, the same at every zoom of the main camera                |
| `AfterImage2D`  | `color`     | `0xffffff` |                                                                                        |
|                 | `alpha`     | 0.5        | Of a new one; it fades to 0                                                            |
|                 | `seconds`   | 0.25       | Until one is gone. They also fade after the component or the entity is                 |
|                 | `count`     | 5          | How many there are at the same time                                                    |

- `Flash2D` and `Squash2D` are simulation state and run on steps. After a rollback the hit is simulated again and gives the same flash, not a second one. After-images are kept by the renderer, outside the World.
- For tweens, list the components in the `targets` of `tweenPlugin`. Clips reach them as `Flash2D.amount`. Leave `seconds` at 0, and set `frequency` to 0.
- `Squash2D` presses around the entity's origin, so put that at the feet if it should stay on the ground. Squashed parents and children multiply.
- The nearest `Flash2D`, `SpriteOutline` or `AfterImage2D` at or above an entity counts. What should not flash, like a health bar, gets a `Flash2D` with `amount: 0`, or goes beside the body instead of below it.
- A `SortGroup` on the entity puts the outline around the whole group; without one, each part has its own.

|                                                    | Flash | Squash | Outline | After-images |
| -------------------------------------------------- | ----- | ------ | ------- | ------------ |
| `Sprite`, also with `SpriteAnimation`              | yes   | yes    | yes     | yes          |
| `NineSlice`, `SkinnedMesh2D`, `Material` shader    | yes   | yes    | yes     | no           |
| `TilingSprite`, shapes, lines, meshes, `Instances` | yes   | yes    | no      | no           |
| `Text2D`, tile layers                              | no    | yes    | no      | no           |
| Particles and trails                               | no    | no     | no      | no           |

- A skinned mesh takes all of it from its skeleton.
- A flash is part of the picture, so lights shine on it: in the dark, white is grey. Put what must always be white on a layer that the lights leave out.
- An outline is 8 silhouettes behind the picture. See-through parts show it, and with an `alpha` below 1 it is denser where they overlap. It costs 9 times the fill rate of its picture: use it for a selected one or for elites, not for all. An outline that never goes away belongs in the image.
- To dissolve a sprite, use the shader in the README of `@takten/render`. It is a draw call per sprite: in the batch, every plain sprite would pay for its noise.

### What is one draw call

`@takten/render-pixi` replaces Pixi's batcher. Colour, flash and additive blending are in the vertices, so plain sprites, `NineSlice`s, shapes, small meshes, outlines and after-images with any mix of them go on in the same batch. A new draw call starts

- at a blend mode other than normal and add,
- at a `Material` with a shader, a `TilingSprite` with more than one tile, or a mesh with more than 512 vertices,
- when a batch has more images than the GPU can read at once (atlases avoid that),
- at every change between normal and additive in a render target with a transparent background, or into which something erases. There the merged form would leave the wrong alpha, so the GPU's own additive blending is used.

Desktop Mac, headless Chrome:

|                                            | Pixi's batcher                     | Here                                      |
| ------------------------------------------ | ---------------------------------- | ----------------------------------------- |
| 200 sprites, every second one additive     | 200 draws                          | 1                                         |
| 300 sprites of 1,000 hit in the same step  | not possible without a filter each | 1 draw, 0.6 ms per frame                  |
| 5,000 plain sprites, still / moving        | 1.31 / 1.68 ms per frame           | 1.25 / 1.63 ms, which is within the noise |
| 600 layers of 1 megapixel, nothing flashes | 8.5 ms                             | 8.5 ms                                    |
| The same with one flash in the batch       |                                    | 10.1 ms                                   |

The last two rows are the fastest tenth of the frames, because other programs were running.

Not measured on a phone.

A flash costs fill rate for all pixels of its batch. A batch without one is drawn with a shader that knows no flash, which costs what Pixi's does. Both shaders are built with the first picture, so the first hit does not have to wait for one.

### Why not something that exists

|                                                                                          | Why not                                                                                                         |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `tint` of Pixi                                                                           | Multiplies; it can only make a picture darker                                                                   |
| Filters: `ColorMatrixFilter` of Pixi, `OutlineFilter` and `GlowFilter` of `pixi-filters` | A filter per entity is a render target and several draw calls per entity                                        |
| Pixi's own batcher with another shader                                                   | Its vertices have no room, and it starts a new batch at each blend mode                                         |
| Two-colour tint of the Spine runtime for Pixi                                            | A second batcher beside Pixi's, so sprites and Spine objects split each other's batches; made for Spine's slots |
