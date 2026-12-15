# `@takten/shapes`

Polygons, lines, simple shapes and meshes, also many copies of one mesh in a single draw call.

```ts
const app =
  yield *
  buildApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(pixiRender())
      .use(shapesPlugin({ platform })) // `platform` is only needed for files
      .use(pixiShapes()),
  );
const shapes = app.get(Shapes);

world.add(button, Primitive2D, {
  width: 120,
  height: 40,
  radius: 12,
  fill: 0x3366ffff,
  strokeWidth: 2,
});

world.add(lake, Polygon2D, { outline: shapes.outlines.file("lake.shape.json"), texture: water });

world.add(beam, Line2D, {
  outline: shapes.outlines.inline({ points: [0, 0, 80, 30, 160, 0] }),
  width: 12,
  joint: LineJoint.Round,
  widthCurve: shapes.curves.inline([
    { t: 0, v: 0 },
    { t: 1, v: 1 },
  ]),
  gradient: shapes.gradients.inline([
    { t: 0, color: "#ffee88" },
    { t: 1, color: "#ff220000" },
  ]),
});

const grass = new Instances(2000);
for (let i = 0; i < grass.capacity; i++) grass.set(i, (i % 50) * 12, Math.floor(i / 50) * 12);
world.add(field, InstancedMesh2D, {
  texture: blade,
  instances: shapes.addInstances("grass", grass),
});
```

- Up to 32 points fit into the component itself (`points`, `pointCount`), which suits shapes that change during the game. Longer outlines, and outlines with holes, are assets.
- Files have the same content as `inline()` takes: `OutlineDef`, `MeshDef`, a curve or a gradient. Curve and gradient files are the `.curve.json` and `.gradient.json` files that particle effects share; their data kinds are in `@takten/tween/authoring`.
- Triangles are built again only when something they depend on changed. `tint`, `alpha` and the transform are free to change every frame.
- `Instances` live outside the World and are not part of snapshots: fill them once, or from a frame callback.
- Lines and primitives are `smooth`: their edges fade out over one pixel, with or without MSAA. Turn it off for pixel art. Polygons and meshes are not, because the ground would show through where two of them touch.
- A `Material` sets the blend mode, a custom shader, or both. In the shader, `custom` holds the four numbers that `instances.setCustom(i, x, y, z, w)` gave the copy.
- For each App there is room for 1024 polygons, 1024 lines, 4096 primitives, 2048 meshes and 64 sets of instances.
- The editor knows these components through `@takten/shapes/authoring`. It also exports `outlineKind` (`.shape.json`) and `meshKind` (`.mesh.json`) for the project's `dataKinds`. `InstancedMesh2D` is not in there: code fills its instances.
- The geometry functions (`lineMesh`, `polygonMesh`, `primitiveMesh`) are plain functions and need no renderer.
