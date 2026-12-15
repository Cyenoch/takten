import { entitySlot, Read, type ReadonlyCursor } from "@takten/ecs";
import type { Plugin } from "@takten/core";
import { mat2d } from "@takten/math";
import { MeshWriter, Render, TextureWrap, type MeshData } from "@takten/render";
import {
  buildLine,
  buildPolygon,
  InstancedMesh2D,
  Line2D,
  LineTexture,
  Mesh2D,
  meshInputs,
  Polygon2D,
  Primitive2D,
  primitiveMesh,
  Shapes,
} from "@takten/shapes";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";
import type { Texture } from "pixi.js";

import { PixiRender, worldOf, type PixiSync, type PixiSyncContext } from "./backend";
import { Part } from "./drawList";
import { building, createLookOf, NodeMap, pixelsPerUnit } from "./drawn";
import { InstancedMeshNode, MeshNode } from "./meshNode";

type ShapeDef = typeof Polygon2D | typeof Line2D | typeof Primitive2D | typeof Mesh2D;
/** The fields all shape components share. */
type Drawn = Pick<
  ReadonlyCursor<(typeof Mesh2D)["schema"]>,
  "texture" | "tint" | "alpha" | "layer" | "zIndex" | "visible"
>;

type Kind = Pick<PixiSync, "update" | "dispose">;

const centredRect = (width: number, height: number): MeshData => {
  const mesh = new MeshWriter();
  mesh.rect(-width / 2, -height / 2, width / 2, height / 2, 0, 0, 1, 1);
  return mesh.build();
};

/** Draws what `@takten/shapes` has components for. Exported for tests. */
export function createShapeSync(context: PixiSyncContext): PixiSync {
  const { app, drawList, textureOf } = context;
  const world = worldOf(context);
  const render = app.get(Render);
  const shapes = app.get(Shapes);
  const lookOf = createLookOf(context);
  const m = mat2d.identity();
  const drawn = new DrawnTransforms(world);

  /** `null` is plain colour, `undefined` is still loading. */
  const textureFor = (c: Drawn): Texture | null | undefined =>
    c.texture === 0 ? null : textureOf(c.texture);

  const createKind = <D extends ShapeDef>(
    def: D,
    part: number,
    build: (c: ReadonlyCursor<D["schema"]>, texture: Texture | undefined) => MeshData | undefined,
    wrapOf: (c: ReadonlyCursor<D["schema"]>) => number,
    thinness: (c: ReadonlyCursor<D["schema"]>, pixelsPerUnit: number) => number = () => 1,
  ): Kind => {
    const q = world.query(Read(def), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
    const [cursor, global, prev] = q.cursors;
    const c = cursor as ReadonlyCursor<D["schema"]> & Drawn & { readonly smooth: boolean };
    const listInputs = meshInputs(def.schema);
    const nodes = new NodeMap(() => new MeshNode());
    const inputs: number[] = [];
    return {
      update(alpha) {
        for (let i = 0, n = q.count(); i < n; i++) {
          const e = q.seek(i);
          const texture = c.visible ? textureFor(c) : undefined;
          const look = texture === undefined ? undefined : lookOf(e, alpha);
          if (texture === undefined || !look) continue;
          const image = texture ?? undefined;
          inputs.length = 0;
          inputs.push(image?.width ?? 0, image?.height ?? 0);
          listInputs(c, inputs);
          const node = nodes.get(entitySlot(e));
          const ready = node.update(inputs, () =>
            building(`entity ${e}: ${def.name}`, () => build(c, image)),
          );
          if (!ready) {
            node.mesh.visible = false;
            continue;
          }
          drawn.between(m, e, prev, global, alpha);
          if (!drawList.show(node.mesh, e, c.layer, c.zIndex, m, part, node.reach)) continue;
          const pixels = c.smooth ? pixelsPerUnit(render, c.layer) : 0;
          const scaleX = pixels * Math.hypot(m.a, m.b);
          const scaleY = pixels * Math.hypot(m.c, m.d);
          node.smooth(scaleX, scaleY);
          const thin = c.smooth ? thinness(c, Math.sqrt(scaleX * scaleY)) : 1;
          const wrap = wrapOf(c);
          node.draw(image, wrap, wrap, c.tint, c.alpha * thin, look.custom);
          node.mesh.blendMode = look.blend;
        }
        nodes.endFrame();
      },
      dispose: () => nodes.dispose(),
    };
  };

  const createInstances = (): Kind => {
    const q = world.query(
      Read(InstancedMesh2D),
      Read(GlobalTransform2D),
      Read(PrevGlobalTransform2D),
    );
    const [c, global, prev] = q.cursors;
    const nodes = new NodeMap(() => new InstancedMeshNode());
    const rects = new Map<string, MeshData>();
    const rectFor = (width: number, height: number): MeshData => {
      const key = `${width}x${height}`;
      const rect = rects.get(key) ?? centredRect(width, height);
      rects.set(key, rect);
      return rect;
    };
    return {
      update(alpha) {
        for (let i = 0, n = q.count(); i < n; i++) {
          const e = q.seek(i);
          const texture = c.visible ? textureFor(c) : undefined;
          const instances = shapes.instances(c.instances);
          const look = lookOf(e, alpha);
          if (texture === undefined || !instances || !look) continue;
          const data =
            c.mesh === 0
              ? rectFor(texture?.width ?? 1, texture?.height ?? 1)
              : shapes.meshes.get(c.mesh);
          if (!data) continue;
          const node = nodes.get(entitySlot(e));
          const mesh = node.update(data, instances);
          drawn.between(m, e, prev, global, alpha);
          drawList.show(mesh, e, c.layer, c.zIndex, m, Part.Instances);
          node.draw(texture ?? undefined, c.wrap, c.tint, c.alpha, look.custom);
          mesh.blendMode = look.blend;
        }
        nodes.endFrame();
      },
      dispose: () => nodes.dispose(),
    };
  };

  const kinds = [
    createKind(
      Polygon2D,
      Part.Polygon,
      (c, texture) => buildPolygon(shapes, c, texture),
      (c) => c.wrap,
    ),
    createKind(Primitive2D, Part.Primitive, primitiveMesh, () => TextureWrap.Clamp),
    createKind(
      Mesh2D,
      Part.Mesh,
      (c) => shapes.meshes.get(c.mesh),
      (c) => c.wrap,
    ),
    createInstances(),
    createKind(
      Line2D,
      Part.Line,
      (c, texture) => buildLine(shapes, c, texture),
      // Caps reach past the ends of a stretched texture.
      (c) => (c.textureMode === LineTexture.Tile ? TextureWrap.Repeat : TextureWrap.Clamp),
      // Below one pixel the smooth rim is all that is left of a line; it has to fade with its width.
      (c, pixels) => Math.min(1, (2 * c.width * pixels) / (c.width * pixels + 1)),
    ),
  ];
  return {
    update(alpha) {
      for (const kind of kinds) kind.update(alpha);
    },
    dispose() {
      for (const kind of kinds) kind.dispose();
    },
  };
}

/** Draws the components of `shapesPlugin()`. */
export function pixiShapes(): Plugin {
  return {
    name: "render-pixi.shapes",
    requires: ["render", "shapes"],
    build(b) {
      b.startup((app) => {
        const render = app.get(Render);
        if (!(render instanceof PixiRender)) {
          throw new Error("[render-pixi] pixiShapes() needs pixiRender() as the render backend");
        }
        render.addSync(createShapeSync, { presentation: true });
      });
    },
  };
}
