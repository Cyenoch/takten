import type { AssetStatus } from "@takten/assets";
import type { App } from "@takten/core";
import type { AnyDataComponentDef, ReadonlyFixedArrayView } from "@takten/ecs";
import { mat2d, WHITE, type Mat2d } from "@takten/math";
import {
  addPositionsToBounds,
  addRectToBounds,
  boundsToRect,
  buildPortraitAssetSignature,
  buildPortraitCacheKey,
  computePortraitFraming,
  computePrefabEntityMatrices,
  createBoundsAccumulator,
  createPrefabPortraitSource,
  expandBoundsWithOutline,
  hasValidBounds,
  isCanvasTextureHandle,
  isPortraitTextureHandle,
  Material,
  normalizePortraitOptions,
  OUTLINE_DIRECTIONS,
  PrefabPortraitCacheCore,
  PrefabPortraitNotReadyError,
  readPortraitMaterialParams,
  readPrefabComponent,
  resolveSpriteLocalBounds,
  sortPortraitDrawItems,
  TextureWrap,
  type Layers,
  type MeshData,
  type NormalizedPortraitOptions,
  type PortraitBoundsAccumulator,
  type PortraitCacheEntryBase,
  type PortraitFit,
  type PortraitFraming,
  type PortraitOutline,
  type PortraitPadding,
  type PrefabPortraitBaseHandle,
  type PrefabPortraitCacheStats,
  type PrefabPortraitOpaqueBounds,
  type PrefabPortraitOptions,
  type PrefabPortraitSourceLike,
  type PrefabPortraitSourceResult,
  type PrefabPortraitSourceSnapshot,
  type ShaderDef,
  type TextureSize,
} from "@takten/render";
import type {
  CompiledEntity,
  CompiledPrefab,
  PrefabOverrides,
  PrefabShape,
} from "@takten/scene/runtime";
import {
  buildLine,
  buildPolygon,
  Line2D,
  LineTexture,
  lineMesh,
  Mesh2D,
  Polygon2D,
  polygonMesh,
  Primitive2D,
  primitiveMesh,
  Shapes,
  type ShapesApi,
} from "@takten/shapes";
import {
  Flash2D,
  NineSlice,
  nineSliceMesh,
  Sprite,
  SpriteOutline,
  TilingSprite,
  tilingMesh,
} from "@takten/sprite";
import { Container, RenderTexture, Texture, type BLEND_MODES, type Renderer } from "pixi.js";

import { BatchSprite, setFlash, swapBytes } from "./batchNodes";
import { BLENDS } from "./blend";
import { clearColor } from "./compositor";
import { isBatchedSpriteShader } from "./customUniforms";
import { flip, Part, place } from "./drawList";
import { globalUboOf } from "./globalUbo";
import { MeshNode } from "./meshNode";
import { OutlineNode } from "./outlines";
import { ShadedSprite } from "./shadedSprites";
import type { TextureFilter } from "./textures";

export {
  createPrefabPortraitSource,
  isPortraitTextureHandle,
  PrefabPortraitNotReadyError,
  type PortraitFit,
  type PortraitOutline,
  type PortraitPadding,
  type PrefabPortraitCacheStats,
  type PrefabPortraitOpaqueBounds,
  type PrefabPortraitOptions,
  type PrefabPortraitSourceLike,
  type PrefabPortraitSourceResult,
  type PrefabPortraitSourceSnapshot,
};

const BACKEND_TAG = "render-pixi";
const SHAPE_DEFS: readonly AnyDataComponentDef[] = [
  Primitive2D as AnyDataComponentDef,
  Polygon2D as AnyDataComponentDef,
  Line2D as AnyDataComponentDef,
  Mesh2D as AnyDataComponentDef,
];
const QUAD_UVS = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
const QUAD_INDICES = new Uint32Array([0, 1, 2, 0, 2, 3]);

export interface PrefabPortraitHandle extends PrefabPortraitBaseHandle {
  readonly texture: RenderTexture;
}

export interface PrefabPortraitCacheDeps {
  readonly renderer: () => Renderer | undefined;
  readonly isDisposed?: () => boolean;
  readonly isDrawing?: () => boolean;
  readonly textureOf: (handle: number) => Texture | undefined;
  readonly textureSize?: (handle: number) => TextureSize | undefined;
  readonly textureVersion?: (handle: number) => number;
  readonly shaderOf?: (handle: number) => ShaderDef | undefined;
  readonly layers?: Layers;
  readonly app?: App;
  readonly assetStatus?: (handle: number) => AssetStatus | undefined;
  readonly defaultScaleMode?: TextureFilter;
  readonly maxUnusedEntries?: number;
  readonly opaqueBounds?: (handle: number) => PrefabPortraitOpaqueBounds | undefined;
}

interface DrawItem {
  readonly layer: number;
  readonly zIndex: number;
  readonly sortY: number;
  readonly entityIndex: number;
  readonly part: number;
  readonly node: Container;
  readonly destroy: () => void;
}

interface PixiCacheEntry extends PortraitCacheEntryBase {
  readonly texture: RenderTexture;
  needsRerender: boolean;
  readonly rerenderOptions: NormalizedPortraitOptions;
  readonly rerenderOverrides: PrefabOverrides | undefined;
}

function spriteQuadMesh(texture: Texture, anchorX: number, anchorY: number): MeshData {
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

function resolveShapeMesh(
  def: typeof Primitive2D | typeof Polygon2D | typeof Line2D | typeof Mesh2D,
  comp: Record<string, unknown>,
  shapesApi: ShapesApi | undefined,
  texHandle: number,
  shapeTex: Texture | undefined,
): { readonly meshData: MeshData | undefined; readonly wrap: number } {
  let meshData: MeshData | undefined;
  let wrap: number = TextureWrap.Clamp;
  if (def === Primitive2D) {
    meshData = primitiveMesh(comp as never);
  } else if (def === Polygon2D) {
    wrap = Number(comp["wrap"]);
    if (shapesApi) {
      meshData = buildPolygon(shapesApi, comp as never, shapeTex);
    } else if (Number(comp["outline"]) === 0) {
      const ptsView = comp["points"] as ReadonlyFixedArrayView<number>;
      const count = Number(comp["pointCount"]);
      if (count >= 3) {
        const pts = Array.from({ length: count * 2 }, (_, i) => ptsView.get(i));
        const colors = comp["vertexColors"]
          ? Array.from({ length: count }, (_, i) =>
              (comp["colors"] as ReadonlyFixedArrayView<number>).get(i),
            )
          : undefined;
        meshData = polygonMesh(
          { points: pts, ...(colors && { colors }) },
          shapeTex ?? { width: 1, height: 1 },
          comp as never,
          Number(comp["invertBorder"]),
        );
      }
    }
  } else if (def === Line2D) {
    wrap =
      Number(comp["textureMode"]) === LineTexture.Tile ? TextureWrap.Repeat : TextureWrap.Clamp;
    if (shapesApi) {
      meshData = buildLine(shapesApi, comp as never, shapeTex);
    } else if (
      Number(comp["outline"]) === 0 &&
      Number(comp["widthCurve"]) === 0 &&
      Number(comp["gradient"]) === 0
    ) {
      const ptsView = comp["points"] as ReadonlyFixedArrayView<number>;
      const count = Number(comp["pointCount"]);
      if (count >= 2) {
        const pts = Array.from({ length: count * 2 }, (_, i) => ptsView.get(i));
        const w = Number(comp["width"]);
        const tiled = texHandle !== 0 && Number(comp["textureMode"]) === LineTexture.Tile && w > 0;
        meshData = lineMesh({
          points: pts,
          closed: Boolean(comp["closed"]),
          width: w,
          joint: Number(comp["joint"]),
          beginCap: Number(comp["beginCap"]),
          endCap: Number(comp["endCap"]),
          miterLimit: Number(comp["miterLimit"]),
          roundPieces: Math.max(2, Number(comp["roundPieces"])),
          ...(tiled && shapeTex && { tileLength: (w * shapeTex.width) / shapeTex.height }),
        });
      }
    }
  } else if (def === Mesh2D && shapesApi) {
    wrap = Number(comp["wrap"]);
    meshData = shapesApi.meshes.get(Number(comp["mesh"]));
  }
  return { meshData, wrap };
}

function buildSceneItems(
  norm: NormalizedPortraitOptions,
  overrides: PrefabOverrides | undefined,
  deps: PrefabPortraitCacheDeps,
): {
  readonly items: DrawItem[];
  readonly bounds: PortraitBoundsAccumulator;
  readonly validBounds: boolean;
} {
  const { targetPrefab, opaqueBounds } = norm;
  const { entities } = targetPrefab;
  const matrices = computePrefabEntityMatrices(entities, overrides, targetPrefab.file, BACKEND_TAG);
  const bounds = createBoundsAccumulator();
  const items: DrawItem[] = [];
  const shapesApi = deps.app?.tryGet(Shapes);
  const activeRenderer = deps.renderer();

  const destroyAll = () => {
    for (const item of items) item.destroy();
  };

  try {
    for (let entityIndex = 0; entityIndex < entities.length; entityIndex++) {
      const entity = entities[entityIndex] as CompiledEntity;
      const ov = overrides?.[entity.id] as
        Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined;
      const baseMatrix = matrices[entityIndex] ?? mat2d.identity();

      const sprite = readPrefabComponent(entity, Sprite, ov);
      if (
        sprite &&
        Boolean(sprite["visible"]) &&
        Number(sprite["alpha"]) > 0 &&
        Number(sprite["texture"]) !== 0
      ) {
        const texHandle = Number(sprite["texture"]);
        const texture = deps.textureOf(texHandle);
        if (!texture) {
          throw new PrefabPortraitNotReadyError(
            targetPrefab.file,
            entity.id,
            "texture",
            texHandle,
            BACKEND_TAG,
          );
        }
        const anchorX = Number(sprite["anchorX"]);
        const anchorY = Number(sprite["anchorY"]);
        const tint = Number(sprite["tint"]);
        const alpha = Number(sprite["alpha"]);
        const layer = Number(sprite["layer"]);
        const zIndex = Number(sprite["zIndex"]);
        const mFlip: Mat2d = { ...baseMatrix };
        flip(mFlip, Boolean(sprite["flipX"]), Boolean(sprite["flipY"]));

        const mat = readPrefabComponent(entity, Material, ov);
        const blend: BLEND_MODES = mat ? (BLENDS[Number(mat["blend"])] ?? "normal") : "normal";
        const shaderHandle = mat ? Number(mat["shader"]) : 0;
        let shaderDef: ShaderDef | undefined;
        let mapTex = Texture.EMPTY;
        let shaderParams: Float32Array | undefined;
        if (shaderHandle !== 0) {
          shaderDef = deps.shaderOf?.(shaderHandle);
          if (!shaderDef) {
            throw new PrefabPortraitNotReadyError(
              targetPrefab.file,
              entity.id,
              "shader",
              shaderHandle,
              BACKEND_TAG,
            );
          }
          const mapHandle = Number(mat!["map"]);
          if (mapHandle !== 0) mapTex = deps.textureOf(mapHandle) ?? Texture.EMPTY;
          shaderParams = readPortraitMaterialParams(
            mat!["params"] as ReadonlyFixedArrayView<number>,
            shaderDef,
          );
        }

        const flash = readPrefabComponent(entity, Flash2D, ov);
        const flashAmount = flash ? Number(flash["amount"]) : 0;
        const flashValue =
          flash && flashAmount > 0
            ? swapBytes(
                ((Number(flash["color"]) & 0xffffff) << 8) |
                  Math.round(Math.min(1, flashAmount) * 255),
              )
            : 0;

        const nineSlice = readPrefabComponent(entity, NineSlice, ov);
        const tiling = readPrefabComponent(entity, TilingSprite, ov);
        if (nineSlice && tiling) {
          throw new Error(
            `[${BACKEND_TAG}] renderPrefabPortrait(${targetPrefab.file}): entity "${entity.id}" has both NineSlice and TilingSprite`,
          );
        }

        const customArg =
          shaderDef && shaderParams
            ? {
                def: shaderDef,
                map: mapTex,
                params: shaderParams,
                time: 0,
                globalGroup:
                  shaderDef.globals && activeRenderer
                    ? globalUboOf(activeRenderer)?.groupFor(shaderDef.globals)
                    : undefined,
              }
            : undefined;

        if (nineSlice) {
          const nw = Number(nineSlice["width"]);
          const nh = Number(nineSlice["height"]);
          const ns = Number(nineSlice["scale"]);
          if (nw > 0 && nh > 0 && ns > 0) {
            const meshData = nineSliceMesh(
              {
                width: nw,
                height: nh,
                left: Number(nineSlice["left"]),
                top: Number(nineSlice["top"]),
                right: Number(nineSlice["right"]),
                bottom: Number(nineSlice["bottom"]),
                scale: ns,
                fillX: Number(nineSlice["fillX"]),
                fillY: Number(nineSlice["fillY"]),
                drawCenter: Boolean(nineSlice["drawCenter"]),
              },
              texture,
              anchorX,
              anchorY,
            );
            const node = new MeshNode();
            node.update([1], () => meshData);
            node.draw(texture, TextureWrap.Clamp, TextureWrap.Clamp, tint, alpha, customArg);
            node.mesh.blendMode = blend;
            if (flashValue !== 0) setFlash(node.mesh, flashValue);
            place(node.mesh, mFlip);
            addRectToBounds(
              bounds,
              mFlip,
              -anchorX * nw,
              -anchorY * nh,
              (1 - anchorX) * nw,
              (1 - anchorY) * nh,
            );
            items.push({
              layer,
              zIndex,
              sortY: baseMatrix.ty,
              entityIndex,
              part: Part.Sprite,
              node: node.mesh,
              destroy: () => node.destroy(),
            });
          }
        } else if (tiling) {
          const tw = Number(tiling["width"]);
          const th = Number(tiling["height"]);
          if (tw > 0 && th > 0) {
            const meshData = tilingMesh(
              {
                width: tw,
                height: th,
                offsetX: Number(tiling["offsetX"]),
                offsetY: Number(tiling["offsetY"]),
                scaleX: Number(tiling["scaleX"]),
                scaleY: Number(tiling["scaleY"]),
              },
              texture,
              anchorX,
              anchorY,
              { x: -anchorX * tw, y: -anchorY * th, width: tw, height: th },
            );
            const node = new MeshNode();
            node.update([1], () => meshData);
            const wrapX = tiling["mirrorX"] ? TextureWrap.Mirror : TextureWrap.Repeat;
            const wrapY = tiling["mirrorY"] ? TextureWrap.Mirror : TextureWrap.Repeat;
            node.draw(texture, wrapX, wrapY, tint, alpha, customArg);
            node.mesh.blendMode = blend;
            if (flashValue !== 0) setFlash(node.mesh, flashValue);
            place(node.mesh, mFlip);
            addRectToBounds(
              bounds,
              mFlip,
              -anchorX * tw,
              -anchorY * th,
              (1 - anchorX) * tw,
              (1 - anchorY) * th,
            );
            items.push({
              layer,
              zIndex,
              sortY: baseMatrix.ty,
              entityIndex,
              part: Part.Sprite,
              node: node.mesh,
              destroy: () => node.destroy(),
            });
          }
        } else {
          const logical = isCanvasTextureHandle(texHandle)
            ? deps.textureSize?.(texHandle)
            : undefined;
          const origW = logical?.width ?? texture.orig.width;
          const origH = logical?.height ?? texture.orig.height;
          const local = resolveSpriteLocalBounds(
            origW,
            origH,
            anchorX,
            anchorY,
            texture.trim
              ? {
                  x: texture.trim.x,
                  y: texture.trim.y,
                  width: texture.trim.width,
                  height: texture.trim.height,
                }
              : undefined,
            opaqueBounds?.(texHandle),
          );

          if (!local.empty) {
            addRectToBounds(bounds, mFlip, local.x0, local.y0, local.x1, local.y1);
            const outlineComp = readPrefabComponent(entity, SpriteOutline, ov);
            const padOutline =
              outlineComp && Number(outlineComp["width"]) > 0 && Number(outlineComp["alpha"]) > 0
                ? Number(outlineComp["width"])
                : 0;
            const det = mFlip.a * mFlip.d - mFlip.b * mFlip.c;

            if (padOutline > 0 && det !== 0 && outlineComp) {
              expandBoundsWithOutline(
                bounds,
                mFlip,
                local.x0,
                local.y0,
                local.x1,
                local.y1,
                padOutline,
              );
              const outlineNode = new OutlineNode();
              outlineNode.update(
                spriteQuadMesh(texture, anchorX, anchorY),
                texture,
                mFlip,
                padOutline,
              );
              const outColor = Number(outlineComp["color"]) >>> 0;
              outlineNode.mesh.tint = outColor;
              outlineNode.mesh.alpha = Number(outlineComp["alpha"]) * alpha;
              setFlash(outlineNode.mesh, swapBytes(((outColor & 0xffffff) << 8) | 0xff));
              place(outlineNode.mesh, mFlip);
              items.push({
                layer,
                zIndex,
                sortY: baseMatrix.ty,
                entityIndex,
                part: Part.Outline,
                node: outlineNode.mesh,
                destroy: () => outlineNode.destroy(),
              });
            }

            if (shaderDef && shaderParams) {
              if (isBatchedSpriteShader(shaderDef)) {
                const shaded = new ShadedSprite({ texture });
                shaded.anchor.set(anchorX, anchorY);
                shaded.shade(shaderDef, mapTex);
                shaded.params.set(shaderParams.subarray(0, shaded.params.length));
                shaded.tint = tint;
                shaded.alpha = alpha;
                shaded.blendMode = blend;
                shaded.flash = flashValue;
                place(shaded, mFlip);
                items.push({
                  layer,
                  zIndex,
                  sortY: baseMatrix.ty,
                  entityIndex,
                  part: Part.Sprite,
                  node: shaded,
                  destroy: () => shaded.destroy(),
                });
              } else {
                const node = new MeshNode();
                const quad = spriteQuadMesh(texture, anchorX, anchorY);
                node.update([1], () => quad);
                node.draw(texture, TextureWrap.Clamp, TextureWrap.Clamp, tint, alpha, customArg);
                node.mesh.blendMode = blend;
                if (flashValue !== 0) setFlash(node.mesh, flashValue);
                place(node.mesh, mFlip);
                items.push({
                  layer,
                  zIndex,
                  sortY: baseMatrix.ty,
                  entityIndex,
                  part: Part.Sprite,
                  node: node.mesh,
                  destroy: () => node.destroy(),
                });
              }
            } else {
              const batchSprite = new BatchSprite({ texture });
              batchSprite.anchor.set(anchorX, anchorY);
              batchSprite.tint = tint;
              batchSprite.alpha = alpha;
              batchSprite.blendMode = blend;
              if (flashValue !== 0) setFlash(batchSprite, flashValue);
              place(batchSprite, mFlip);
              items.push({
                layer,
                zIndex,
                sortY: baseMatrix.ty,
                entityIndex,
                part: Part.Sprite,
                node: batchSprite,
                destroy: () => batchSprite.destroy(),
              });
            }
          }
        }
      }

      const shapeSpecs: readonly {
        readonly def: typeof Primitive2D | typeof Polygon2D | typeof Line2D | typeof Mesh2D;
        readonly part: number;
      }[] = [
        { def: Polygon2D, part: Part.Polygon },
        { def: Primitive2D, part: Part.Primitive },
        { def: Mesh2D, part: Part.Mesh },
        { def: Line2D, part: Part.Line },
      ];
      for (const { def, part } of shapeSpecs) {
        const comp = readPrefabComponent(entity, def as AnyDataComponentDef, ov);
        if (!comp || !comp["visible"] || Number(comp["alpha"]) <= 0) continue;
        const texHandle = Number(comp["texture"]);
        let shapeTex: Texture | undefined;
        if (texHandle !== 0) {
          shapeTex = deps.textureOf(texHandle);
          if (!shapeTex) {
            throw new PrefabPortraitNotReadyError(
              targetPrefab.file,
              entity.id,
              "texture",
              texHandle,
              BACKEND_TAG,
            );
          }
        }
        const { meshData, wrap } = resolveShapeMesh(def, comp, shapesApi, texHandle, shapeTex);
        if (!meshData || meshData.positions.length === 0) continue;
        const node = new MeshNode();
        node.update([1], () => meshData);
        node.draw(shapeTex, wrap, wrap, Number(comp["tint"]), Number(comp["alpha"]), undefined);
        place(node.mesh, baseMatrix);
        addPositionsToBounds(bounds, baseMatrix, meshData.positions);
        items.push({
          layer: Number(comp["layer"]),
          zIndex: Number(comp["zIndex"]),
          sortY: baseMatrix.ty,
          entityIndex,
          part,
          node: node.mesh,
          destroy: () => node.destroy(),
        });
      }
    }
  } catch (err) {
    destroyAll();
    throw err;
  }

  if (!hasValidBounds(bounds)) {
    destroyAll();
    if (!norm.allowEmpty) {
      throw new Error(
        `[${BACKEND_TAG}] renderPrefabPortrait(${targetPrefab.file}): prefab has no visible renderable bounds`,
      );
    }
    return { items: [], bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, validBounds: false };
  }

  sortPortraitDrawItems(items, deps.layers);
  return { items, bounds, validBounds: true };
}

function renderToTarget(
  renderer: Renderer,
  target: RenderTexture,
  norm: NormalizedPortraitOptions,
  items: readonly DrawItem[],
  framing: PortraitFraming,
): void {
  const contentContainer = new Container({ label: "prefabPortraitContent" });
  for (const item of items) contentContainer.addChild(item.node);
  place(contentContainer, {
    a: framing.sx,
    b: 0,
    c: 0,
    d: framing.sy,
    tx: framing.offsetX,
    ty: framing.offsetY,
  });

  const bg: [number, number, number, number] =
    norm.background !== undefined
      ? clearColor(norm.background, norm.backgroundAlpha)
      : [0, 0, 0, 0];

  if (!norm.outline) {
    try {
      renderer.render({ container: contentContainer, target, clear: true, clearColor: bg });
    } finally {
      contentContainer.removeChildren();
      contentContainer.destroy();
    }
    return;
  }

  const tempRt = RenderTexture.create({
    width: norm.width,
    height: norm.height,
    resolution: norm.pixelRatio,
    scaleMode: norm.scaleMode,
  });
  const outlineRoot = new Container({ label: "prefabPortraitOutlineRoot" });
  const outlineSprites: BatchSprite[] = [];
  try {
    renderer.render({
      container: contentContainer,
      target: tempRt,
      clear: true,
      clearColor: [0, 0, 0, 0],
    });
    const flashColor = swapBytes(((norm.outline.color & 0xffffff) << 8) | 0xff);
    for (const dir of OUTLINE_DIRECTIONS) {
      const s = new BatchSprite({ texture: tempRt });
      s.position.set(dir.x * norm.outline.width, dir.y * norm.outline.width);
      s.tint = norm.outline.color;
      s.alpha = norm.outline.alpha;
      setFlash(s, flashColor);
      outlineSprites.push(s);
      outlineRoot.addChild(s);
    }
    const center = new BatchSprite({ texture: tempRt });
    outlineSprites.push(center);
    outlineRoot.addChild(center);
    renderer.render({ container: outlineRoot, target, clear: true, clearColor: bg });
  } finally {
    for (const s of outlineSprites) s.destroy();
    outlineRoot.destroy();
    contentContainer.removeChildren();
    contentContainer.destroy();
    tempRt.destroy(true);
  }
}

/**
 * Ref-counted cache of offscreen prefab portrait `RenderTexture`s (with headless-safe framing
 * descriptors when no Pixi `Renderer` is attached).
 */
export class PrefabPortraitCache {
  private readonly core: PrefabPortraitCacheCore<PixiCacheEntry>;

  constructor(private readonly deps: PrefabPortraitCacheDeps) {
    this.core = new PrefabPortraitCacheCore<PixiCacheEntry>({
      maxUnusedEntries: () => this.deps.maxUnusedEntries ?? 0,
      isDisposed: this.deps.isDisposed,
      destroyResources: (entry) => entry.texture.destroy(true),
    });
  }

  get isDisposed(): boolean {
    return this.core.isDisposed;
  }

  has(key: string): boolean {
    return this.core.has(key);
  }

  get(key: string): PrefabPortraitHandle | undefined {
    if (this.isDisposed) {
      throw new Error(`[${BACKEND_TAG}] PrefabPortraitCache.get: renderer is disposed`);
    }
    const entry = this.core.lookupByKey(key);
    return entry ? this.activateEntry(entry) : undefined;
  }

  textureOf(handle: number): RenderTexture | undefined {
    const entry = this.core.lookupByHandle(handle);
    if (!entry) return undefined;
    if (entry.needsRerender) {
      const renderer = this.deps.renderer();
      if (renderer && !this.deps.isDrawing?.()) {
        this.tryRerenderEntry(entry, renderer);
      }
    }
    return entry.texture;
  }

  textureSize(handle: number): TextureSize | undefined {
    return this.core.textureSize(handle);
  }

  versionOf(handle: number): number {
    return this.core.versionOf(handle);
  }

  stats(): PrefabPortraitCacheStats {
    return this.core.stats();
  }

  getAssetStatus(handle: number): AssetStatus | undefined {
    return this.deps.assetStatus?.(handle);
  }

  acquire<TShape = PrefabShape>(options: PrefabPortraitOptions<TShape>): PrefabPortraitHandle {
    if (this.isDisposed) {
      const file = (options?.prefab as unknown as CompiledPrefab | undefined)?.file ?? "unknown";
      throw new Error(`[${BACKEND_TAG}] renderPrefabPortrait(${file}): renderer is disposed`);
    }
    if (this.deps.isDrawing?.()) {
      const file = (options?.prefab as unknown as CompiledPrefab | undefined)?.file ?? "unknown";
      throw new Error(
        `[${BACKEND_TAG}] renderPrefabPortrait(${file}): cannot render offscreen portrait during active frame draw`,
      );
    }

    const typedOptions = options as unknown as PrefabPortraitOptions;
    const norm = normalizePortraitOptions(typedOptions, {
      backendTag: BACKEND_TAG,
      defaultScaleMode: this.deps.defaultScaleMode,
      opaqueBounds: this.deps.opaqueBounds,
    });
    const assetSig = buildPortraitAssetSignature(norm.targetPrefab, typedOptions.overrides, {
      backendTag: BACKEND_TAG,
      spriteDef: Sprite as AnyDataComponentDef,
      shapeDefs: SHAPE_DEFS,
      resolveTexture: (h) => {
        const tex = this.deps.textureOf(h);
        return tex ? { id: tex.uid, width: tex.width, height: tex.height } : undefined;
      },
      textureVersion: this.deps.textureVersion,
      textureSize: this.deps.textureSize,
      resolveShader: this.deps.shaderOf,
      opaqueBounds: norm.opaqueBounds,
    });
    const key = buildPortraitCacheKey(norm, typedOptions, assetSig, BACKEND_TAG);

    const existing = this.core.lookupByKey(key);
    if (existing) return this.activateEntry(existing);

    const built = buildSceneItems(norm, typedOptions.overrides, this.deps);
    const contentBounds = boundsToRect(built.bounds);
    const framing = computePortraitFraming(norm, contentBounds);
    const texture = RenderTexture.create({
      width: norm.width,
      height: norm.height,
      resolution: norm.pixelRatio,
      scaleMode: norm.scaleMode,
    });

    const handle = this.core.allocHandle();
    let rendered = false;
    try {
      const renderer = this.deps.renderer();
      if (renderer) {
        renderToTarget(renderer, texture, norm, built.validBounds ? built.items : [], framing);
        rendered = true;
      }
    } catch (err) {
      texture.destroy(true);
      throw err;
    } finally {
      for (const item of built.items) item.destroy();
    }

    const entry: PixiCacheEntry = {
      handle,
      key,
      prefabFile: norm.targetPrefab.file,
      texture,
      width: norm.width,
      height: norm.height,
      pixelRatio: norm.pixelRatio,
      contentBounds,
      fitScale: framing.fitScale,
      offsetX: framing.offsetX,
      offsetY: framing.offsetY,
      partCount: built.items.length,
      rendered,
      needsRerender: !rendered,
      version: 1,
      refCount: 0,
      invalidated: false,
      rerenderOptions: norm,
      rerenderOverrides: typedOptions.overrides,
    };
    this.core.insert(entry);
    return this.retainHandle(entry);
  }

  invalidate(key: string): boolean {
    return this.core.invalidate(key);
  }

  invalidateHandle(textureHandle: number): boolean {
    return this.core.invalidateHandle(textureHandle);
  }

  invalidateByPrefab(prefabOrFile: string | CompiledPrefab): number {
    return this.core.invalidateByPrefab(prefabOrFile);
  }

  invalidateRenderTargets(): void {
    for (const entry of this.core.entriesByHandle.values()) {
      entry.needsRerender = true;
      entry.rendered = false;
      entry.version++;
    }
  }

  evictUnused(): number {
    return this.core.evictUnused();
  }

  clear(): void {
    this.core.clear();
  }

  dispose(): void {
    this.core.dispose();
  }

  private activateEntry(entry: PixiCacheEntry): PrefabPortraitHandle {
    this.core.markActive(entry);
    if (entry.needsRerender) {
      const renderer = this.deps.renderer();
      if (renderer && !this.deps.isDrawing?.()) {
        this.tryRerenderEntry(entry, renderer);
      }
    }
    return this.retainHandle(entry);
  }

  private tryRerenderEntry(entry: PixiCacheEntry, renderer: Renderer): void {
    const norm = entry.rerenderOptions;
    let built: ReturnType<typeof buildSceneItems>;
    try {
      built = buildSceneItems(norm, entry.rerenderOverrides, this.deps);
    } catch (err) {
      if (err instanceof PrefabPortraitNotReadyError) return;
      throw err;
    }
    try {
      const contentBounds = boundsToRect(built.bounds);
      const framing = computePortraitFraming(norm, contentBounds);
      renderToTarget(renderer, entry.texture, norm, built.validBounds ? built.items : [], framing);
      entry.rendered = true;
      entry.needsRerender = false;
      entry.version++;
    } finally {
      for (const item of built.items) item.destroy();
    }
  }

  private retainHandle(entry: PixiCacheEntry): PrefabPortraitHandle {
    const { release, getRefCount } = this.core.retain(entry);
    return {
      textureHandle: entry.handle,
      texture: entry.texture,
      key: entry.key,
      prefabFile: entry.prefabFile,
      width: entry.width,
      height: entry.height,
      pixelRatio: entry.pixelRatio,
      contentBounds: entry.contentBounds,
      fitScale: entry.fitScale,
      offsetX: entry.offsetX,
      offsetY: entry.offsetY,
      partCount: entry.partCount,
      get rendered() {
        return entry.rendered;
      },
      get refCount() {
        return getRefCount();
      },
      release,
    };
  }
}

/** One-shot offscreen portrait render helper using a dedicated `PrefabPortraitCache` lifecycle. */
export function renderPrefabPortrait<TShape = PrefabShape>(
  deps: PrefabPortraitCacheDeps,
  options: PrefabPortraitOptions<TShape>,
): PrefabPortraitHandle {
  const cache = new PrefabPortraitCache({ ...deps, maxUnusedEntries: 0 });
  const handle = cache.acquire(options);
  return {
    ...handle,
    get rendered() {
      return handle.rendered;
    },
    get refCount() {
      return handle.refCount;
    },
    release() {
      handle.release();
      cache.dispose();
    },
  };
}
