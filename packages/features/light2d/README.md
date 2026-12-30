# @takten/light2d

2D lights, shadows and normal maps. This package has the components and everything that needs no GPU; a render backend draws the result (`@takten/render-pixi` does when `light2dPlugin` is added).

```ts
createApp()
  .use(transformPlugin)
  .use(assetsPlugin)
  .use(spritePlugin)
  .use(light2dPlugin)
  .use(pixiRender({ platform }));

world.add(night, AmbientLight2D, { color: 0x203050 });

addTransform(world, torch, { x: 100, y: 80 });
world.add(torch, PointLight2D, { color: 0xffc080, range: 220, castShadows: true });

addOccluderFromCollider(world, crate); // same shape as its Collider2D
for (const occluder of occludersFromGrid(map.width, map.height, 16, (x, y) => map.solid(x, y))) {
  const e = world.spawn();
  addTransform(world, e);
  world.add(e, LightOccluder2D, occluder);
}
```

`occludersFromOutline(points)` does the same for one outline of any length. Up to 12 points it stays one closed occluder; longer outlines and holes become open lines without gaps.

For a purely visual lighting rig, use `presentationLight2dPlugin` in an app with `presentationEntities`. Spawn the lights and occluders in `app.presentation`. Each sprite reads its normal from its own world, even when both worlds assign the same entity ID.

## How it works

- **One light buffer per view**, smaller than the picture, starts at the ambient colour. All lights with the same blend mode and texture are one instanced draw call. The buffer is multiplied with the picture.
- **Lights that overlap** add up in the buffer. Light up to 1 shows the picture as it was drawn; above, it comes closer and closer to a limit of 1.25 and keeps its colour, so the drawing under several lamps stays readable. This happens before the picture is lit, so it works the same on every tier, without a pass of its own.
- **Shadows are 1D maps computed on the CPU**: for every light a row of distances to the nearest occluder edge. A row is only computed again when its light moves or an occluder near it does. They are uploaded as one small float texture, so there are no extra render passes and no float render targets are needed.
- **Layers** are lit together until a light's `layerMask` treats them differently. From then on every further lit group costs one full-size texture and one copy.
- The clear colour of a view gets the light of the lowest layer. Screen layers are never lit.

| Tier   | Light buffer | Shadow map      | Lights with shadows | Edge of the shadow            | Normal maps  |
| ------ | ------------ | --------------- | ------------------- | ----------------------------- | ------------ |
| low    | 1/4, 8 bit   | 256 directions  | 16                  | hard                          | at 1/2 size  |
| medium | 1/2, 16 bit  | 512 directions  | 32                  | softer with distance, 6 taps  | at 1/2 size  |
| high   | 1/2, 16 bit  | 1024 directions | 64                  | softer with distance, 16 taps | at full size |

Each camera and render target gets its own shadow budget. Only lights touching the view and a visible world receiver layer enter the selection. A point light must reach the viewport within both its range and its cone. The lowest visible layer also receives light on a nonblack clear colour with nonzero alpha. Directional lights take priority, then point lights in descending order of energy × range, with the lower full entity ID winning a tie. Overflow lights still illuminate the view. Row reservations end at the next view. Point rows can be reused across views while the light identity, centre, range, occluder mask and nearby edges match. Directional rows depend on the view and are recast.

## Normal maps

A `SpriteNormal` gives one to a sprite, a nine-slice, a `TilingSprite` or a skinned mesh, and a tile set names one per source (`normal` next to `texture`). They turn with flips, rotated tiles and bones. Sprites, skins and tiles without one are flat and cover what is behind them.

A sprite material supplies coverage through the alpha of its premultiplied `effect(uv)` result. Both passes use the same original-image UVs, frame and trim, wrap mode, `map`, `screenUv`, `uSize`, interpolated `uTime`, parameters and globals. A mask or cutout must affect the returned alpha. A scene read can use a completed camera target as the map. The normal pass multiplies that alpha by sprite opacity and composites the encoded surfaces in draw order. It renders the members of a fading `SortGroup` together and applies the group opacity once to that result. At zero coverage the previous surface survives. The normal map uses the original surface coordinates and turns with the sprite.

What has a normal map is drawn a second time, into a buffer as large as the light's, and so is everything in front of it that can cover it. Layers that are lit without one pay nothing. A full-screen tile map with a normal map and four lamps at 1688 x 780 pixels, in milliseconds per frame on the GPU of a busy Apple silicon Mac:

| Size of both buffers | low  | medium | high |
| -------------------- | ---- | ------ | ---- |
| normal maps off      | 0.32 | 0.36   | 0.37 |
| 1/4                  | 0.34 | 0.37   | 0.33 |
| 1/2                  | 0.38 | 0.42   | 0.38 |
| full                 | 0.65 | 0.61   | 0.61 |

Differences below 0.05 are noise. A software renderer shows how much work the pixels are. On the low tier it took 10 ms without normal maps, 16 to 17 with both buffers at 1/4 and 18 to 19 at 1/2 (the fastest of 90 rounds, in three runs). At 1/4, round outlines in front of dark slopes look blocky, because light from behind shows around them, so low has 1/2 as medium does. **The size for low is not final: it waits for a measurement on a real phone.** 2,000 sprites in front of such a floor cost 0.3 to 0.8 ms more on the CPU of that Mac.

**A normal map does not make a level darker.** A flat surface gets the same light as one without a normal map, at every distance and height of the lamp. Slopes towards the lamp get more, slopes away from it less: the light is multiplied with `1 + dot(normal, toLight) - toLight.z`. Plain Lambert, `dot(normal, toLight)`, takes light away from flat ground as well, the more the lower the lamp is. Share of the light that a floor with a completely flat normal map keeps, for a lamp with a range of 200:

| Distance, in ranges            | 0   | 1/4  | 1/2  | 3/4  |
| ------------------------------ | --- | ---- | ---- | ---- |
| here, at any `height`          | 1   | 1    | 1    | 1    |
| Lambert, `height` 40 (default) | 1   | 0.62 | 0.37 | 0.26 |
| Lambert, `height` 100          | 1   | 0.89 | 0.71 | 0.55 |

The cobbles of the test scene, which have slopes everywhere, keep 0.91 to 0.98 of the light here. `height` sets how strong the relief is: a low lamp grazes the surface and shows it most, a high one shows it least.

## Exposure of a scene

```ts
world.add(world.spawn(), LightExposure2D, { exposure: -0.5, limit: 1.4 });
```

One entity per scene, so every room can have its own. `exposure` makes all light of the world layers brighter or darker, in stops, also on layers with no light at all. `limit` is the brightest light, up to 2: higher for glowing lamps, lower for pale art that turns white early. `ColorAdjust` on a camera comes later: below the high tier it cannot bring back what is white already.

## In the editor

`@takten/light2d/authoring` registers the components and presets. `shadowMask` and `LightOccluder2D.mask` are masks over kinds of occluders that the project names: `new ComponentRegistry({ names: { layer: ..., light2d: ["walls", "actors"] } })`, up to 32. Code uses bit `i` for name `i`.

## Limits

- On the low tier light ends at 2 before the limit counts. Where more than that adds up, colours get paler.
- A lamp inside a closed occluder only shines out of it with `OccluderCull.Back`. Otherwise give the two different masks.
- Occluder outlines made from a collider are a copy; call `addOccluderFromCollider` again after changing the collider.
- Not measured on phones yet.
