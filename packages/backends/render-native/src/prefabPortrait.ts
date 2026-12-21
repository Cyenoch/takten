import type { AssetStatus } from "@takten/assets";
import type { AnyDataComponentDef, ReadonlyFixedArrayView } from "@takten/ecs";
import { mat2d, type Mat2d } from "@takten/math";
import {
  addPositionsToBounds,
  addRectToBounds,
  applyPortraitFlip,
  BlendMode,
  boundsToRect,
  buildPortraitAssetSignature,
  buildPortraitCacheKey,
  computePortraitFraming,
  computePrefabEntityMatrices,
  createBoundsAccumulator,
  createPrefabPortraitSource,
  expandBoundsWithOutline,
  hasValidBounds,
  isPortraitTextureHandle,
  Material,
  normalizePortraitOptions,
  OUTLINE_DIRECTIONS,
  PORTRAIT_PART_ORDER,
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
  type PortraitOutline,
  type PortraitPadding,
  type PortraitScaleMode,
  type PrefabPortraitBaseHandle,
  type PrefabPortraitCacheStats,
  type PrefabPortraitOpaqueBounds,
  type PrefabPortraitOptions,
  type PrefabPortraitSourceLike,
  type PrefabPortraitSourceResult,
  type PrefabPortraitSourceSnapshot,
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

import type { NativeOffscreenPass, NativeRender, NativeTextureEntry } from "./backend";
import {
  BUILTIN_SHADER_ADDITIVE,
  BUILTIN_SHADER_BATCH,
  BUILTIN_SHADER_MATERIAL_NORMAL,
  packRgbaU32,
  WHITE_TEX_ID,
  type NativeBatchBuffer,
} from "./batch";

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

const BACKEND_TAG = "render-native";
const SHAPE_DEFS: readonly AnyDataComponentDef[] = [
  Primitive2D as AnyDataComponentDef,
  Polygon2D as AnyDataComponentDef,
  Line2D as AnyDataComponentDef,
  Mesh2D as AnyDataComponentDef,
];

export interface NativePrefabPortraitHandle extends PrefabPortraitBaseHandle {
  readonly texId: number;
}

export interface NativePrefabPortraitCacheOptions {
  /** Maximum unreferenced portraits retained in the LRU cache before GPU eviction. Default `0` per spec. */
  readonly maxUnusedEntries?: number;
  /** Default scale mode when not specified per request. Default `"linear"`. */
  readonly defaultScaleMode?: PortraitScaleMode;
  /** Optional version tracker for dynamic textures (e.g. canvas textures). */
  readonly textureVersion?: (handle: number) => number;
  /** Optional opaque-bounds callback for tight sprite framing. */
  readonly opaqueBounds?: (handle: number) => PrefabPortraitOpaqueBounds | undefined;
}

interface BakedDrawItem {
  readonly layer: number;
  readonly zIndex: number;
  readonly sortY: number;
  readonly entityIndex: number;
  readonly part: number;
  readonly draw: (
    batch: NativeBatchBuffer,
    render: NativeRender,
    frameMat: Readonly<Mat2d>,
  ) => void;
}

interface NativeCacheEntry extends PortraitCacheEntryBase {
  readonly texId: number;
}

function emitTexturedQuad(
  batch: NativeBatchBuffer,
  m: Readonly<Mat2d>,
  lx0: number,
  ly0: number,
  lx1: number,
  ly1: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  r: number,
  g: number,
  b: number,
  a: number,
  shaderId: number,
  texId: number,
  addTag = 0,
): void {
  batch.pushQuad(
    m.a * lx0 + m.c * ly0 + m.tx,
    m.b * lx0 + m.d * ly0 + m.ty,
    m.a * lx1 + m.c * ly0 + m.tx,
    m.b * lx1 + m.d * ly0 + m.ty,
    m.a * lx1 + m.c * ly1 + m.tx,
    m.b * lx1 + m.d * ly1 + m.ty,
    m.a * lx0 + m.c * ly1 + m.tx,
    m.b * lx0 + m.d * ly1 + m.ty,
    u0,
    v0,
    u1,
    v0,
    u1,
    v1,
    u0,
    v1,
    r,
    g,
    b,
    a,
    shaderId,
    texId,
    0,
    addTag,
  );
}

function emitMeshItem(
  batch: NativeBatchBuffer,
  render: NativeRender,
  mesh: MeshData,
  m: Readonly<Mat2d>,
  tex: NativeTextureEntry | undefined,
  wrapX: number,
  wrapY: number,
  tint: number,
  alpha: number,
  blend: number,
  flashRgba: number,
  custom?: {
    readonly shaderId: number;
    readonly mapTex: NativeTextureEntry | undefined;
    readonly params: Float32Array;
  },
): void {
  const mc = mesh.color >>> 0;
  const cr = (((tint >>> 16) & 0xff) / 255) * (((mc >>> 24) & 0xff) / 255);
  const cg = (((tint >>> 8) & 0xff) / 255) * (((mc >>> 16) & 0xff) / 255);
  const cb = ((tint & 0xff) / 255) * (((mc >>> 8) & 0xff) / 255);
  const ca = alpha * ((mc & 0xff) / 255);
  const texId = tex ? tex.texId : WHITE_TEX_ID;

  if (custom) {
    render.bindCustomMaterial(
      batch,
      tex,
      custom.mapTex,
      wrapX,
      wrapY,
      flashRgba,
      tex?.width ?? 1,
      tex?.height ?? 1,
      0,
      custom.params,
      custom.params.length,
    );
    batch.pushMesh(
      mesh.positions,
      mesh.uvs,
      mesh.indices,
      m.a,
      m.b,
      m.c,
      m.d,
      m.tx,
      m.ty,
      cr,
      cg,
      cb,
      ca,
      custom.shaderId,
      texId,
      mesh.colors,
      0,
    );
    return;
  }

  const needsMaterial =
    flashRgba !== 0 ||
    wrapX !== TextureWrap.Clamp ||
    wrapY !== TextureWrap.Clamp ||
    blend === BlendMode.Multiply ||
    blend === BlendMode.Screen;
  const additive = !needsMaterial && blend === BlendMode.Add;
  const shaderId = needsMaterial
    ? render.builtinMaterialShader(blend)
    : additive
      ? BUILTIN_SHADER_ADDITIVE
      : BUILTIN_SHADER_BATCH;
  const addTag = additive ? 1 : 0;

  if (needsMaterial) {
    render.bindCustomMaterial(
      batch,
      tex,
      undefined,
      wrapX,
      wrapY,
      flashRgba,
      tex?.width ?? 1,
      tex?.height ?? 1,
      0,
    );
    batch.pushMesh(
      mesh.positions,
      mesh.uvs,
      mesh.indices,
      m.a,
      m.b,
      m.c,
      m.d,
      m.tx,
      m.ty,
      cr,
      cg,
      cb,
      ca,
      shaderId,
      texId,
      mesh.colors,
      0,
    );
    return;
  }

  let uvs: Float32Array | undefined = mesh.uvs;
  if (tex && (tex.u0 !== 0 || tex.v0 !== 0 || tex.u1 !== 1 || tex.v1 !== 1)) {
    const uSpan = tex.u1 - tex.u0;
    const vSpan = tex.v1 - tex.v0;
    const remapped = new Float32Array(mesh.uvs.length);
    for (let i = 0; i < mesh.uvs.length; i += 2) {
      remapped[i] = tex.u0 + mesh.uvs[i]! * uSpan;
      remapped[i + 1] = tex.v0 + mesh.uvs[i + 1]! * vSpan;
    }
    uvs = remapped;
  }

  batch.pushMesh(
    mesh.positions,
    uvs,
    mesh.indices,
    m.a,
    m.b,
    m.c,
    m.d,
    m.tx,
    m.ty,
    cr,
    cg,
    cb,
    ca,
    shaderId,
    texId,
    mesh.colors,
    addTag,
  );
}

function buildSceneItems(
  norm: NormalizedPortraitOptions,
  overrides: PrefabOverrides | undefined,
  render: NativeRender,
  layers: Layers,
): {
  readonly items: BakedDrawItem[];
  readonly bounds: PortraitBoundsAccumulator;
  readonly validBounds: boolean;
} {
  const { targetPrefab, opaqueBounds } = norm;
  const { entities } = targetPrefab;
  const matrices = computePrefabEntityMatrices(entities, overrides, targetPrefab.file, BACKEND_TAG);
  const bounds = createBoundsAccumulator();
  const items: BakedDrawItem[] = [];
  const shapesApi: ShapesApi | undefined = render.app.tryGet?.(Shapes);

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
      const tex = render.resolveTexture(texHandle);
      if (!tex) {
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
      applyPortraitFlip(mFlip, Boolean(sprite["flipX"]), Boolean(sprite["flipY"]));

      const mat = readPrefabComponent(entity, Material, ov);
      const blend = mat ? Number(mat["blend"]) : BlendMode.Normal;
      const shaderHandle = mat ? Number(mat["shader"]) : 0;
      let customShader:
        | {
            readonly shaderId: number;
            readonly mapTex: NativeTextureEntry | undefined;
            readonly params: Float32Array;
          }
        | undefined;
      if (shaderHandle !== 0) {
        const shaderDef = render.resolveShader(shaderHandle);
        if (!shaderDef) {
          throw new PrefabPortraitNotReadyError(
            targetPrefab.file,
            entity.id,
            "shader",
            shaderHandle,
            BACKEND_TAG,
          );
        }
        const compiledId = render.compileCustomShader(shaderDef, blend);
        const mapHandle = Number(mat!["map"]);
        let mapTex: NativeTextureEntry | undefined;
        if (mapHandle !== 0) {
          mapTex = render.resolveTexture(mapHandle);
          if (!mapTex) {
            throw new PrefabPortraitNotReadyError(
              targetPrefab.file,
              entity.id,
              "texture",
              mapHandle,
              BACKEND_TAG,
            );
          }
        }
        if (compiledId !== 0) {
          customShader = {
            shaderId: compiledId,
            mapTex,
            params: readPortraitMaterialParams(
              mat!["params"] as ReadonlyFixedArrayView<number>,
              shaderDef,
            ),
          };
        }
      }

      const flash = readPrefabComponent(entity, Flash2D, ov);
      const flashAmount = flash ? Number(flash["amount"]) : 0;
      const flashRgba =
        flash && flashAmount > 0
          ? (((Number(flash["color"]) & 0xffffff) << 8) |
              Math.round(Math.min(1, flashAmount) * 255)) >>>
            0
          : 0;

      const nineSlice = readPrefabComponent(entity, NineSlice, ov);
      const tiling = readPrefabComponent(entity, TilingSprite, ov);
      if (nineSlice && tiling) {
        throw new Error(
          `[${BACKEND_TAG}] renderPrefabPortrait(${targetPrefab.file}): entity "${entity.id}" has both NineSlice and TilingSprite`,
        );
      }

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
            { width: tex.width, height: tex.height },
            anchorX,
            anchorY,
          );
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
            part: PORTRAIT_PART_ORDER.Sprite,
            draw: (batch, r, frameMat) => {
              const combined = mat2d.multiply(mat2d.identity(), frameMat, mFlip);
              emitMeshItem(
                batch,
                r,
                meshData,
                combined,
                tex,
                TextureWrap.Clamp,
                TextureWrap.Clamp,
                tint,
                alpha,
                blend,
                flashRgba,
                customShader,
              );
            },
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
            { width: tex.width, height: tex.height },
            anchorX,
            anchorY,
            { x: -anchorX * tw, y: -anchorY * th, width: tw, height: th },
          );
          const wrapX = tiling["mirrorX"] ? TextureWrap.Mirror : TextureWrap.Repeat;
          const wrapY = tiling["mirrorY"] ? TextureWrap.Mirror : TextureWrap.Repeat;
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
            part: PORTRAIT_PART_ORDER.Sprite,
            draw: (batch, r, frameMat) => {
              const combined = mat2d.multiply(mat2d.identity(), frameMat, mFlip);
              emitMeshItem(
                batch,
                r,
                meshData,
                combined,
                tex,
                wrapX,
                wrapY,
                tint,
                alpha,
                blend,
                flashRgba,
                customShader,
              );
            },
          });
        }
      } else {
        const origW = tex.width;
        const origH = tex.height;
        const hasTrim =
          tex.trimX !== 0 ||
          tex.trimY !== 0 ||
          tex.frameWidth !== origW ||
          tex.frameHeight !== origH;
        const local = resolveSpriteLocalBounds(
          origW,
          origH,
          anchorX,
          anchorY,
          hasTrim
            ? { x: tex.trimX, y: tex.trimY, width: tex.frameWidth, height: tex.frameHeight }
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
            const outColor = Number(outlineComp["color"]) >>> 0;
            const outAlpha = Number(outlineComp["alpha"]) * alpha;
            const outFlash = (((outColor & 0xffffff) << 8) | 0xff) >>> 0;
            const or = ((outColor >>> 16) & 0xff) / 255;
            const og = ((outColor >>> 8) & 0xff) / 255;
            const ob = (outColor & 0xff) / 255;
            const lx0 = -anchorX * origW;
            const ly0 = -anchorY * origH;
            items.push({
              layer,
              zIndex,
              sortY: baseMatrix.ty,
              entityIndex,
              part: PORTRAIT_PART_ORDER.Outline,
              draw: (batch, r, frameMat) => {
                r.bindCustomMaterial(
                  batch,
                  tex,
                  undefined,
                  TextureWrap.Clamp,
                  TextureWrap.Clamp,
                  outFlash,
                  origW,
                  origH,
                  0,
                );
                for (const dir of OUTLINE_DIRECTIONS) {
                  const shifted: Mat2d = {
                    a: mFlip.a,
                    b: mFlip.b,
                    c: mFlip.c,
                    d: mFlip.d,
                    tx: mFlip.tx + dir.x * padOutline,
                    ty: mFlip.ty + dir.y * padOutline,
                  };
                  const combined = mat2d.multiply(mat2d.identity(), frameMat, shifted);
                  emitTexturedQuad(
                    batch,
                    combined,
                    lx0,
                    ly0,
                    lx0 + origW,
                    ly0 + origH,
                    0,
                    0,
                    1,
                    1,
                    or,
                    og,
                    ob,
                    outAlpha,
                    BUILTIN_SHADER_MATERIAL_NORMAL,
                    tex.texId,
                  );
                }
              },
            });
          }

          const tr = ((tint >>> 16) & 0xff) / 255;
          const tg = ((tint >>> 8) & 0xff) / 255;
          const tb = (tint & 0xff) / 255;
          const needsMaterial =
            customShader !== undefined ||
            flashRgba !== 0 ||
            blend === BlendMode.Multiply ||
            blend === BlendMode.Screen;

          items.push({
            layer,
            zIndex,
            sortY: baseMatrix.ty,
            entityIndex,
            part: PORTRAIT_PART_ORDER.Sprite,
            draw: (batch, r, frameMat) => {
              const combined = mat2d.multiply(mat2d.identity(), frameMat, mFlip);
              if (needsMaterial) {
                const shaderId = customShader
                  ? customShader.shaderId
                  : r.builtinMaterialShader(blend);
                r.bindCustomMaterial(
                  batch,
                  tex,
                  customShader?.mapTex,
                  TextureWrap.Clamp,
                  TextureWrap.Clamp,
                  flashRgba,
                  origW,
                  origH,
                  0,
                  customShader?.params,
                  customShader?.params.length ?? 0,
                );
                const lx0 = -anchorX * origW;
                const ly0 = -anchorY * origH;
                emitTexturedQuad(
                  batch,
                  combined,
                  lx0,
                  ly0,
                  lx0 + origW,
                  ly0 + origH,
                  0,
                  0,
                  1,
                  1,
                  tr,
                  tg,
                  tb,
                  alpha,
                  shaderId,
                  tex.texId,
                );
              } else {
                const additive = blend === BlendMode.Add;
                const shaderId = additive ? BUILTIN_SHADER_ADDITIVE : BUILTIN_SHADER_BATCH;
                const lx0 = -anchorX * origW + tex.trimX;
                const ly0 = -anchorY * origH + tex.trimY;
                emitTexturedQuad(
                  batch,
                  combined,
                  lx0,
                  ly0,
                  lx0 + tex.frameWidth,
                  ly0 + tex.frameHeight,
                  tex.u0,
                  tex.v0,
                  tex.u1,
                  tex.v1,
                  tr,
                  tg,
                  tb,
                  alpha,
                  shaderId,
                  tex.texId,
                  additive ? 1 : 0,
                );
              }
            },
          });
        }
      }
    }

    const shapeSpecs: readonly {
      readonly def: typeof Primitive2D | typeof Polygon2D | typeof Line2D | typeof Mesh2D;
      readonly part: number;
    }[] = [
      { def: Polygon2D, part: PORTRAIT_PART_ORDER.Polygon },
      { def: Primitive2D, part: PORTRAIT_PART_ORDER.Primitive },
      { def: Mesh2D, part: PORTRAIT_PART_ORDER.Mesh },
      { def: Line2D, part: PORTRAIT_PART_ORDER.Line },
    ];
    for (const { def, part } of shapeSpecs) {
      const comp = readPrefabComponent(entity, def as AnyDataComponentDef, ov);
      if (!comp || !comp["visible"] || Number(comp["alpha"]) <= 0) continue;
      const texHandle = Number(comp["texture"]);
      let shapeTex: NativeTextureEntry | undefined;
      if (texHandle !== 0) {
        shapeTex = render.resolveTexture(texHandle);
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
      const texSize = shapeTex ? { width: shapeTex.width, height: shapeTex.height } : undefined;
      let meshData: MeshData | undefined;
      let wrap: number = TextureWrap.Clamp;
      if (def === Primitive2D) {
        meshData = primitiveMesh(comp as never);
      } else if (def === Polygon2D) {
        wrap = Number(comp["wrap"]);
        if (shapesApi) {
          meshData = buildPolygon(shapesApi, comp as never, texSize);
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
              texSize ?? { width: 1, height: 1 },
              comp as never,
              Number(comp["invertBorder"]),
            );
          }
        }
      } else if (def === Line2D) {
        wrap =
          Number(comp["textureMode"]) === LineTexture.Tile ? TextureWrap.Repeat : TextureWrap.Clamp;
        if (shapesApi) {
          meshData = buildLine(shapesApi, comp as never, texSize);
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
            const tiled =
              texHandle !== 0 && Number(comp["textureMode"]) === LineTexture.Tile && w > 0;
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
      if (!meshData || meshData.positions.length === 0) continue;
      addPositionsToBounds(bounds, baseMatrix, meshData.positions);
      const capturedMesh = meshData;
      const capturedTex = shapeTex;
      const capturedWrap = wrap;
      const tint = Number(comp["tint"]);
      const alpha = Number(comp["alpha"]);
      items.push({
        layer: Number(comp["layer"]),
        zIndex: Number(comp["zIndex"]),
        sortY: baseMatrix.ty,
        entityIndex,
        part,
        draw: (batch, r, frameMat) => {
          const combined = mat2d.multiply(mat2d.identity(), frameMat, baseMatrix);
          emitMeshItem(
            batch,
            r,
            capturedMesh,
            combined,
            capturedTex,
            capturedWrap,
            capturedWrap,
            tint,
            alpha,
            BlendMode.Normal,
            0,
          );
        },
      });
    }
  }

  if (!hasValidBounds(bounds)) {
    if (!norm.allowEmpty) {
      throw new Error(
        `[${BACKEND_TAG}] renderPrefabPortrait(${targetPrefab.file}): prefab has no visible renderable bounds`,
      );
    }
    return { items: [], bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, validBounds: false };
  }

  sortPortraitDrawItems(items, layers);
  return { items, bounds, validBounds: true };
}

/**
 * Ref-counted LRU cache of offscreen `wgpu` prefab portrait `RenderTarget`s.
 * Enqueues one-shot offscreen bake passes into `NativeRender` before UI draws,
 * with zero `pixi.js` and zero DOM dependencies.
 */
export class NativePrefabPortraitCache {
  private readonly core: PrefabPortraitCacheCore<NativeCacheEntry>;
  private readonly outlineScratchRts = new Map<string, number>();

  constructor(
    private readonly render: NativeRender,
    private readonly options: NativePrefabPortraitCacheOptions = {},
  ) {
    this.core = new PrefabPortraitCacheCore<NativeCacheEntry>({
      maxUnusedEntries: () => this.options.maxUnusedEntries ?? 0,
      destroyResources: (entry) => {
        this.render.unregisterPortraitTexture(entry.handle);
        this.render.destroyTexture(entry.texId);
      },
    });
  }

  get isDisposed(): boolean {
    return this.core.isDisposed;
  }

  has(key: string): boolean {
    return this.core.has(key);
  }

  get(key: string): NativePrefabPortraitHandle | undefined {
    if (this.isDisposed) {
      throw new Error(`[${BACKEND_TAG}] NativePrefabPortraitCache.get: cache is disposed`);
    }
    const entry = this.core.lookupByKey(key);
    return entry ? this.retainHandle(entry) : undefined;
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
    return this.render.getAssetStatus(handle);
  }

  acquire<TShape = PrefabShape>(
    options: PrefabPortraitOptions<TShape>,
  ): NativePrefabPortraitHandle {
    if (this.isDisposed) {
      const file = (options?.prefab as unknown as CompiledPrefab | undefined)?.file ?? "unknown";
      throw new Error(`[${BACKEND_TAG}] renderPrefabPortrait(${file}): renderer is disposed`);
    }

    const typedOptions = options as unknown as PrefabPortraitOptions;
    const norm = normalizePortraitOptions(typedOptions, {
      backendTag: BACKEND_TAG,
      defaultScaleMode: this.options.defaultScaleMode,
      opaqueBounds: this.options.opaqueBounds,
    });
    const assetSig = buildPortraitAssetSignature(norm.targetPrefab, typedOptions.overrides, {
      backendTag: BACKEND_TAG,
      spriteDef: Sprite as AnyDataComponentDef,
      shapeDefs: SHAPE_DEFS,
      resolveTexture: (h) => {
        const tex = this.render.resolveTexture(h);
        return tex
          ? {
              id: tex.texId,
              width: tex.width,
              height: tex.height,
              subrect: `${tex.u0},${tex.v0},${tex.u1},${tex.v1}`,
            }
          : undefined;
      },
      textureVersion: this.options.textureVersion,
      textureSize: (h) => this.render.textureSize(h),
      resolveShader: (h) => this.render.resolveShader(h),
      opaqueBounds: norm.opaqueBounds,
    });
    const key = buildPortraitCacheKey(norm, typedOptions, assetSig, BACKEND_TAG);

    const existing = this.core.lookupByKey(key);
    if (existing) return this.retainHandle(existing);

    const built = buildSceneItems(norm, typedOptions.overrides, this.render, this.render.layers);
    const contentBounds = boundsToRect(built.bounds);
    const framing = computePortraitFraming(norm, contentBounds);

    const texId = this.render.createRenderTarget(
      norm.pixelWidth,
      norm.pixelHeight,
      norm.width,
      norm.height,
    );
    const handle = this.core.allocHandle();
    const texEntry: NativeTextureEntry = {
      texId,
      width: norm.width,
      height: norm.height,
      frameWidth: norm.width,
      frameHeight: norm.height,
      trimX: 0,
      trimY: 0,
      u0: 0,
      v0: 0,
      u1: 1,
      v1: 1,
      pageWidth: norm.pixelWidth,
      pageHeight: norm.pixelHeight,
    };
    this.render.registerPortraitTexture(handle, texEntry);

    const frameMat: Mat2d = {
      a: framing.sx,
      b: 0,
      c: 0,
      d: framing.sy,
      tx: framing.offsetX,
      ty: framing.offsetY,
    };
    const bgRgba =
      norm.background !== undefined ? packRgbaU32(norm.background, norm.backgroundAlpha) : 0;
    const drawItems = built.validBounds ? built.items : [];
    const entry: NativeCacheEntry = {
      handle,
      texId,
      key,
      prefabFile: norm.targetPrefab.file,
      width: norm.width,
      height: norm.height,
      pixelRatio: norm.pixelRatio,
      contentBounds,
      fitScale: framing.fitScale,
      offsetX: framing.offsetX,
      offsetY: framing.offsetY,
      partCount: drawItems.length,
      rendered: false,
      version: 1,
      refCount: 0,
      invalidated: false,
    };

    const outline = norm.outline;
    const tempTexId = outline
      ? this.ensureOutlineScratchRt(norm.pixelWidth, norm.pixelHeight, norm.width, norm.height)
      : 0;
    const tempEntry: NativeTextureEntry | undefined = outline
      ? {
          texId: tempTexId,
          width: norm.width,
          height: norm.height,
          frameWidth: norm.width,
          frameHeight: norm.height,
          trimX: 0,
          trimY: 0,
          u0: 0,
          v0: 0,
          u1: 1,
          v1: 1,
          pageWidth: norm.pixelWidth,
          pageHeight: norm.pixelHeight,
        }
      : undefined;

    const bakePass: NativeOffscreenPass = {
      emit: (batch, r) => {
        if (entry.invalidated) return 0;
        const uboOffset = batch.pushGlobals(norm.width, norm.height);
        if (!outline || !tempEntry) {
          batch.setRenderTarget(texId, bgRgba, true);
          batch.setGlobals(uboOffset);
          for (let i = 0; i < drawItems.length; i++) {
            drawItems[i]!.draw(batch, r, frameMat);
          }
          entry.rendered = true;
          return 1;
        }
        batch.setRenderTarget(tempTexId, 0, true);
        batch.setGlobals(uboOffset);
        for (let i = 0; i < drawItems.length; i++) {
          drawItems[i]!.draw(batch, r, frameMat);
        }
        batch.setRenderTarget(texId, bgRgba, true);
        batch.setGlobals(uboOffset);
        const outFlash = (((outline.color & 0xffffff) << 8) | 0xff) >>> 0;
        const or = ((outline.color >>> 16) & 0xff) / 255;
        const og = ((outline.color >>> 8) & 0xff) / 255;
        const ob = (outline.color & 0xff) / 255;
        r.bindCustomMaterial(
          batch,
          tempEntry,
          undefined,
          TextureWrap.Clamp,
          TextureWrap.Clamp,
          outFlash,
          norm.width,
          norm.height,
          0,
        );
        for (const dir of OUTLINE_DIRECTIONS) {
          const ox = dir.x * outline.width;
          const oy = dir.y * outline.width;
          batch.pushQuad(
            ox,
            oy,
            ox + norm.width,
            oy,
            ox + norm.width,
            oy + norm.height,
            ox,
            oy + norm.height,
            0,
            0,
            1,
            0,
            1,
            1,
            0,
            1,
            or,
            og,
            ob,
            outline.alpha,
            BUILTIN_SHADER_MATERIAL_NORMAL,
            tempTexId,
          );
        }
        batch.pushQuad(
          0,
          0,
          norm.width,
          0,
          norm.width,
          norm.height,
          0,
          norm.height,
          0,
          0,
          1,
          0,
          1,
          1,
          0,
          1,
          1,
          1,
          1,
          1,
          BUILTIN_SHADER_BATCH,
          tempTexId,
        );
        entry.rendered = true;
        return 2;
      },
    };
    this.render.enqueueOffscreenPass(bakePass);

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

  evictUnused(): number {
    return this.core.evictUnused();
  }

  clear(): void {
    this.core.clear();
    for (const texId of this.outlineScratchRts.values()) {
      this.render.destroyTexture(texId);
    }
    this.outlineScratchRts.clear();
  }

  dispose(): void {
    this.core.dispose();
    for (const texId of this.outlineScratchRts.values()) {
      this.render.destroyTexture(texId);
    }
    this.outlineScratchRts.clear();
  }

  private ensureOutlineScratchRt(
    pixelW: number,
    pixelH: number,
    logicalW: number,
    logicalH: number,
  ): number {
    const key = `${pixelW}x${pixelH}`;
    const existing = this.outlineScratchRts.get(key);
    if (existing !== undefined) return existing;
    const texId = this.render.createRenderTarget(pixelW, pixelH, logicalW, logicalH);
    this.outlineScratchRts.set(key, texId);
    return texId;
  }

  private retainHandle(entry: NativeCacheEntry): NativePrefabPortraitHandle {
    const { release, getRefCount } = this.core.retain(entry);
    return {
      textureHandle: entry.handle,
      texId: entry.texId,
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
