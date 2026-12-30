import { entitySlot, Read, Without, type EntityId } from "@takten/ecs";
import type { AssetLoader } from "@takten/assets";
import { Time } from "@takten/core";
import { mat2d, WHITE } from "@takten/math";
import type { DownloadError, PlatformApi as Platform, PlatformError } from "@takten/platform";
import {
  isCanvasTextureHandle,
  loadShader,
  Material,
  readShaderParamsInto,
  shaderParamSize,
  TextureWrap,
  type MeshData,
  type ShaderDef,
} from "@takten/render";
import { NineSlice, Sprite, TilingSprite } from "@takten/sprite";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";
import { Effect } from "effect";
import { Texture } from "pixi.js";

import { worldOf, type PixiSync, type PixiSyncContext } from "./backend";
import { BLENDS } from "./blend";
import { measureWith } from "./bounds";
import { isBatchedSpriteShader } from "./customUniforms";
import { flip, Part, spriteReach } from "./drawList";
import { materialMap, NodeMap } from "./drawn";
import { globalUboOf } from "./globalUbo";
import { MeshNode } from "./meshNode";
import { Outlines } from "./outlines";
import { ShadedSprite } from "./shadedSprites";

const QUAD_UVS = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
const QUAD_INDICES = new Uint32Array([0, 1, 2, 0, 2, 3]);

export function spriteQuad(texture: Texture, anchorX: number, anchorY: number): MeshData {
  const { orig, trim } = texture;
  const origW = orig.width;
  const origH = orig.height;
  const trimX = trim ? trim.x : 0;
  const trimY = trim ? trim.y : 0;
  const quadW = trim ? trim.width : origW;
  const quadH = trim ? trim.height : origH;
  const x0 = trimX - anchorX * origW;
  const y0 = trimY - anchorY * origH;
  const u0 = trim && origW > 0 ? trimX / origW : 0;
  const v0 = trim && origH > 0 ? trimY / origH : 0;
  const u1 = trim && origW > 0 ? (trimX + quadW) / origW : 1;
  const v1 = trim && origH > 0 ? (trimY + quadH) / origH : 1;
  return {
    positions: new Float32Array([x0, y0, x0 + quadW, y0, x0 + quadW, y0 + quadH, x0, y0 + quadH]),
    uvs: trim ? new Float32Array([u0, v0, u1, v0, u1, v1, u0, v1]) : QUAD_UVS,
    indices: QUAD_INDICES,
    colors: undefined,
    color: WHITE,
  };
}

/** `loaded` holds those that are there. */
export const shaderLoader = (
  platform: Pick<Platform, "fetchText">,
  loaded: Set<ShaderDef>,
): AssetLoader<ShaderDef, DownloadError | PlatformError | Error> => ({
  load: (path) =>
    loadShader(path, (url) => platform.fetchText(url)).pipe(
      Effect.tap((def) =>
        Effect.sync(() => {
          loaded.add(def);
        }),
      ),
    ),
  unload: (def) => void loaded.delete(def),
});

/**
 * Draws every plain `Sprite` whose `Material` has a shader; `sprites.ts` draws the others, and `slices.ts` those with
 * a `NineSlice` or `TilingSprite`.
 */
export function createMaterialSync(context: PixiSyncContext): PixiSync {
  const { app, drawList, textureOf, textureSize, shaderOf } = context;
  const world = worldOf(context);
  const q = world.query(
    Read(Material),
    Read(Sprite),
    Read(GlobalTransform2D),
    Read(PrevGlobalTransform2D),
    Without(NineSlice),
    Without(TilingSprite),
  );
  const [material, s, global, prev] = q.cursors;
  const nodes = new NodeMap(() => new ShadedSprite());
  const meshNodes = new NodeMap(() => new MeshNode());
  const logicalBounds = new WeakMap<
    MeshNode["mesh"],
    { x: number; y: number; width: number; height: number }
  >();
  const setLogicalBounds = (
    mesh: MeshNode["mesh"],
    width: number,
    height: number,
    anchorX: number,
    anchorY: number,
  ): void => {
    let rect = logicalBounds.get(mesh);
    if (!rect) {
      rect = { x: 0, y: 0, width: 0, height: 0 };
      logicalBounds.set(mesh, rect);
      measureWith(mesh, () => (rect!.width > 0 && rect!.height > 0 ? rect : undefined));
    }
    rect.x = -anchorX * width;
    rect.y = -anchorY * height;
    rect.width = width;
    rect.height = height;
  };
  const outlines = new Outlines(app, drawList, world);
  const m = mat2d.identity();
  const drawn = new DrawnTransforms(world);
  let paramScratch = new Float32Array(64);
  const readIntoScratch = (e: EntityId, def: ShaderDef): Float32Array => {
    const needed = shaderParamSize(def);
    if (needed > paramScratch.length) {
      paramScratch = new Float32Array(Math.max(needed, paramScratch.length * 2));
    }
    readShaderParamsInto(world, e, Material, def, paramScratch);
    return paramScratch;
  };
  const shownMeshes: {
    readonly e: EntityId;
    readonly node: MeshNode;
    readonly texture: Texture;
    readonly anchorX: number;
    readonly anchorY: number;
    readonly def: ShaderDef;
    readonly map: Texture;
    readonly tint: number;
    readonly alpha: number;
    readonly time: number;
  }[] = [];

  return {
    update(alpha) {
      shownMeshes.length = 0;
      outlines.begin();
      const time = world.resource(Time).elapsed + alpha * app.stepDt;
      for (let i = 0, n = q.count(); i < n; i++) {
        const e = q.seek(i);
        if (material.shader === 0 || !s.visible) continue;
        const handle = s.texture;
        const texture = textureOf(handle);
        const def = texture && shaderOf(material.shader);
        if (!def) continue;
        const { orig, trim } = texture;
        const boundsSize = isCanvasTextureHandle(handle) ? textureSize?.(handle) : undefined;
        const { anchorX, anchorY } = s;
        drawn.between(m, e, prev, global, alpha);
        flip(m, s.flipX, s.flipY);
        const reach = spriteReach(anchorX, anchorY, texture, boundsSize);
        const map = materialMap(textureOf, e, def, material.map);
        if (!map) continue;
        const blend = BLENDS[material.blend] ?? "normal";
        if (isBatchedSpriteShader(def)) {
          const node = nodes.get(entitySlot(e));
          // Also out of view, where tools still ask for its size.
          node.texture = texture;
          node.ownerEntity = e;
          node.ownerWorld = world === app.world ? "game" : "presentation";
          node.textureHandle = handle;
          node.anchor.set(anchorX, anchorY);
          if (!drawList.show(node, e, s.layer, s.zIndex, m, Part.Sprite, reach)) continue;
          node.shade(def, map);
          if (def.spriteBatch) drawList.mixSprites(s.layer);
          const written = readShaderParamsInto(world, e, Material, def, node.params);
          node.params.fill(0, written);
          node.time = time;
          node.tint = s.tint;
          node.alpha = s.alpha;
          node.blendMode = blend;
          outlines.sprite(e, node, s, m, reach);
          continue;
        }
        const node = meshNodes.get(entitySlot(e));
        node.mesh.ownerEntity = e;
        node.mesh.ownerWorld = world === app.world ? "game" : "presentation";
        node.mesh.textureHandle = handle;
        setLogicalBounds(node.mesh, orig.width, orig.height, anchorX, anchorY);
        node.update(
          [
            orig.width,
            orig.height,
            trim?.x ?? 0,
            trim?.y ?? 0,
            trim?.width ?? orig.width,
            trim?.height ?? orig.height,
            anchorX,
            anchorY,
          ],
          () => spriteQuad(texture, anchorX, anchorY),
        );
        if (!drawList.show(node.mesh, e, s.layer, s.zIndex, m, Part.Sprite, reach)) continue;
        const params = readIntoScratch(e, def);
        const renderer = context.renderer();
        const globalGroup =
          def.globals && renderer ? globalUboOf(renderer)?.groupFor(def.globals) : undefined;
        node.draw(texture, TextureWrap.Clamp, TextureWrap.Clamp, s.tint, s.alpha, {
          def,
          map,
          params,
          time,
          globalGroup,
        });
        node.mesh.blendMode = blend;
        shownMeshes.push({
          e,
          node,
          texture,
          anchorX,
          anchorY,
          def,
          map,
          tint: s.tint,
          alpha: s.alpha,
          time,
        });
        outlines.mesh(e, node.shape, texture, s, m, reach);
      }
      nodes.endFrame();
      meshNodes.endFrame();
      outlines.endFrame();
    },
    onCanvasResize() {
      for (const item of shownMeshes) {
        const { orig, trim } = item.texture;
        setLogicalBounds(item.node.mesh, orig.width, orig.height, item.anchorX, item.anchorY);
        item.node.update(
          [
            orig.width,
            orig.height,
            trim?.x ?? 0,
            trim?.y ?? 0,
            trim?.width ?? orig.width,
            trim?.height ?? orig.height,
            item.anchorX,
            item.anchorY,
          ],
          () => spriteQuad(item.texture, item.anchorX, item.anchorY),
        );
        const params = readIntoScratch(item.e, item.def);
        const renderer = context.renderer();
        const globalGroup =
          item.def.globals && renderer
            ? globalUboOf(renderer)?.groupFor(item.def.globals)
            : undefined;
        item.node.draw(item.texture, TextureWrap.Clamp, TextureWrap.Clamp, item.tint, item.alpha, {
          def: item.def,
          map: item.map,
          params,
          time: item.time,
          globalGroup,
        });
      }
    },
    dispose() {
      shownMeshes.length = 0;
      nodes.dispose();
      meshNodes.dispose();
      outlines.dispose();
    },
  };
}
