import { type AssetsApi, type AssetStatus } from "@takten/assets";
import type { App } from "@takten/core";
import type {
  AnyDataComponentDef,
  ComponentInit,
  ComponentSchema,
  ReadonlyFixedArrayView,
} from "@takten/ecs";
import { mat2d, WHITE, type Mat2d, type Rect } from "@takten/math";
import {
  isCanvasTextureHandle,
  Material,
  shaderParamSize,
  TextureWrap,
  type Layers,
  type MeshData,
  type ShaderDef,
  type TextureSize,
} from "@takten/render";
import {
  prefabPart,
  type CompiledEntity,
  type CompiledPrefab,
  type PrefabOverrides,
  type PrefabShape,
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
import { Inherit2D, Transform2D, inheritedMatrix } from "@takten/transform";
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

/** Portrait handles occupy negative integers, disjoint from `0`, `Assets`, and `CanvasTexture` handles. */
export const isPortraitTextureHandle = (handle: number): boolean =>
  Number.isInteger(handle) && handle < 0;

export type PortraitFit = "contain" | "cover";

export interface PortraitPadding {
  readonly top?: number;
  readonly right?: number;
  readonly bottom?: number;
  readonly left?: number;
}

export interface PortraitOutline {
  readonly color: number;
  readonly width: number;
  readonly alpha?: number;
}

export interface PrefabPortraitOpaqueBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly empty?: boolean;
}

export interface PrefabPortraitOptions<TShape = PrefabShape> {
  readonly prefab: CompiledPrefab<TShape>;
  readonly partId?: Extract<keyof NoInfer<TShape>, string>;
  readonly overrides?: PrefabOverrides<NoInfer<TShape>>;
  readonly width: number;
  readonly height: number;
  readonly fit?: PortraitFit;
  readonly padding?: number | PortraitPadding;
  readonly pixelRatio?: number;
  readonly background?: number;
  readonly backgroundAlpha?: number;
  readonly outline?: PortraitOutline;
  readonly flipX?: boolean;
  readonly flipY?: boolean;
  readonly scaleMode?: TextureFilter;
  readonly opaqueBounds?: (handle: number) => PrefabPortraitOpaqueBounds | undefined;
  readonly allowEmpty?: boolean;
  readonly key?: string;
}

export interface PrefabPortraitHandle {
  readonly textureHandle: number;
  readonly texture: RenderTexture;
  readonly key: string;
  readonly prefabFile: string;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
  readonly contentBounds: Rect;
  readonly fitScale: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly partCount: number;
  readonly rendered: boolean;
  readonly refCount: number;
  release(): void;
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

export interface PrefabPortraitCacheStats {
  readonly activeCount: number;
  readonly unusedCount: number;
  readonly totalRefs: number;
}

export interface PrefabPortraitSourceResult {
  readonly textureHandle: number;
  readonly width: number;
  readonly height: number;
  release(): void;
}

export type PrefabPortraitSourceSnapshot =
  | { readonly status: "ready"; readonly portrait: PrefabPortraitSourceResult }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: unknown };

export interface PrefabPortraitSourceLike<TPrefab = CompiledPrefab, TOverrides = PrefabOverrides> {
  resolve(request: {
    readonly prefab: TPrefab;
    readonly partId?: string;
    readonly overrides?: TOverrides;
    readonly width: number;
    readonly height: number;
    readonly fit?: PortraitFit;
    readonly padding?: number | PortraitPadding;
    readonly pixelRatio?: number;
    readonly background?: number;
    readonly backgroundAlpha?: number;
    readonly outline?: PortraitOutline;
    readonly flipX?: boolean;
    readonly flipY?: boolean;
    readonly key?: string;
  }): PrefabPortraitSourceSnapshot;
}

/** Raised when a visible prefab part references a non-zero asset handle that is not loaded yet. */
export class PrefabPortraitNotReadyError extends Error {
  constructor(
    readonly prefabFile: string,
    readonly entityId: string,
    readonly assetKind: "texture" | "shader",
    readonly handle: number,
  ) {
    super(
      `[render-pixi] renderPrefabPortrait(${prefabFile}): entity "${entityId}" ${assetKind} handle ${handle} is not loaded`,
    );
    this.name = "PrefabPortraitNotReadyError";
  }
}

interface ResolvedPadding {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

interface NormalizedOptions {
  readonly prefab: CompiledPrefab;
  readonly targetPrefab: CompiledPrefab;
  readonly width: number;
  readonly height: number;
  readonly fit: PortraitFit;
  readonly padding: ResolvedPadding;
  readonly innerW: number;
  readonly innerH: number;
  readonly pixelRatio: number;
  readonly background: number | undefined;
  readonly backgroundAlpha: number;
  readonly outline:
    { readonly color: number; readonly width: number; readonly alpha: number } | undefined;
  readonly flipX: boolean;
  readonly flipY: boolean;
  readonly scaleMode: TextureFilter;
  readonly allowEmpty: boolean;
  readonly opaqueBounds: ((handle: number) => PrefabPortraitOpaqueBounds | undefined) | undefined;
}

interface BoundsAccumulator {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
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

interface CacheEntry {
  readonly handle: number;
  readonly key: string;
  readonly prefabFile: string;
  readonly texture: RenderTexture;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
  readonly contentBounds: Rect;
  readonly fitScale: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly partCount: number;
  rendered: boolean;
  needsRerender: boolean;
  version: number;
  refCount: number;
  invalidated: boolean;
  readonly rerenderOptions: NormalizedOptions;
  readonly rerenderOverrides: PrefabOverrides | undefined;
}

const OUTLINE_DIRECTIONS: readonly { readonly x: number; readonly y: number }[] = Array.from(
  { length: 8 },
  (_, i) => {
    const angle = (i * 2 * Math.PI) / 8;
    return { x: Math.cos(angle), y: Math.sin(angle) };
  },
);

const QUAD_UVS = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
const QUAD_INDICES = new Uint32Array([0, 1, 2, 0, 2, 3]);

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

function makeFixedArrayView<T extends number | boolean | string>(
  raw: unknown,
  length: number,
  fallback: T,
): ReadonlyFixedArrayView<T> {
  const arr = Array.isArray(raw) ? (raw as readonly T[]) : undefined;
  return {
    length,
    get(index: number): T {
      const v = arr?.[index];
      return v === undefined ? fallback : v;
    },
    indexOf(value: T): number {
      for (let i = 0; i < length; i++) {
        const v = arr?.[i];
        if ((v === undefined ? fallback : v) === value) return i;
      }
      return -1;
    },
  };
}

function readComponent<S extends ComponentSchema>(
  entity: CompiledEntity,
  def: AnyDataComponentDef<S>,
  overrides: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
): Record<string, unknown> | undefined {
  let hasBase = false;
  let base: ComponentInit<S> | undefined;
  for (const item of entity.blueprint.entries) {
    if (item.kind === "data" && item.def.id === def.id) {
      hasBase = true;
      base = item.init as ComponentInit<S> | undefined;
      break;
    }
  }
  const extra = overrides?.[def.name];
  if (!hasBase && !extra) return undefined;
  const out: Record<string, unknown> = {};
  for (const [field, fieldDef] of Object.entries(def.schema)) {
    const hasExtra =
      extra !== undefined && Object.hasOwn(extra, field) && extra[field] !== undefined;
    const raw = hasExtra
      ? extra[field]
      : base && Object.hasOwn(base, field)
        ? (base as Record<string, unknown>)[field]
        : undefined;
    if (fieldDef.isFixedArray) {
      out[field] = makeFixedArrayView(
        raw,
        fieldDef.length,
        fieldDef.element.defaultValue as number | boolean | string,
      );
    } else {
      out[field] = raw === undefined ? fieldDef.defaultValue : raw;
    }
  }
  return out;
}

function checkOverrides(
  prefab: CompiledPrefab,
  overrides: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): void {
  const fail = (message: string): never => {
    throw new Error(`[render-pixi] renderPrefabPortrait(${prefab.file}): ${message}`);
  };
  for (const [id, components] of Object.entries(overrides)) {
    const entity = prefab.entities.find((e) => e.id === id);
    if (!entity) fail(`the prefab has no entity "${id}"`);
    const resolved = entity!;
    for (const [name, fields] of Object.entries(components ?? {})) {
      if (resolved.relations.some(({ def }) => def.name === name)) {
        const unknown = Object.keys(fields ?? {}).find((field) => field !== "target");
        if (unknown !== undefined) fail(`${name} has no field "${unknown}"`);
        continue;
      }
      const item = resolved.blueprint.entries.find((e) => e.def.name === name);
      if (!item || item.kind !== "data") {
        throw new Error(
          `[render-pixi] renderPrefabPortrait(${prefab.file}): "${id}" has no component "${name}" with fields`,
        );
      }
      for (const field of Object.keys(fields ?? {})) {
        if (!Object.hasOwn(item.def.schema, field)) fail(`${name} has no field "${field}"`);
      }
    }
  }
}

function computeEntityMatrices(
  entities: readonly CompiledEntity[],
  overrides: PrefabOverrides | undefined,
  file: string,
): (Mat2d | null)[] {
  const out: (Mat2d | null | undefined)[] = entities.map(() => undefined);
  const entityOverrides = (id: string) =>
    overrides?.[id] as Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined;

  const matrixWithin = (entity: CompiledEntity): Mat2d | null => {
    const refs = entity.references.find(({ def }) => def.id === Inherit2D.id);
    const within = (refs?.fields["within"] ?? -1) as number;
    if (within < 0) return null;
    let above = entity.parent;
    while (above >= 0 && above !== within) above = (entities[above] as CompiledEntity).parent;
    if (above < 0) {
      const name = (entities[within] as CompiledEntity | undefined)?.id ?? String(within);
      throw new Error(
        `[render-pixi] renderPrefabPortrait(${file}): entity "${entity.id}" Inherit2D.within "${name}" is not an ancestor`,
      );
    }
    return compute(within);
  };

  const compute = (index: number): Mat2d | null => {
    const cached = out[index];
    if (cached !== undefined) return cached;
    const entity = entities[index] as CompiledEntity;
    const tr = readComponent(entity, Transform2D, entityOverrides(entity.id));
    let matrix: Mat2d | null = null;
    if (tr) {
      let parent = entity.parent < 0 ? null : compute(entity.parent);
      const inherit = readComponent(entity, Inherit2D, entityOverrides(entity.id));
      if (parent && inherit) {
        parent = inheritedMatrix(
          mat2d.identity(),
          parent,
          matrixWithin(entity),
          {
            position: Boolean(inherit["position"]),
            rotation: Boolean(inherit["rotation"]),
            scale: Boolean(inherit["scale"]),
          },
          Number(tr["x"]),
          Number(tr["y"]),
        );
      }
      matrix = mat2d.fromTRS(
        mat2d.identity(),
        Number(tr["x"]),
        Number(tr["y"]),
        Number(tr["rotation"]),
        Number(tr["scaleX"]),
        Number(tr["scaleY"]),
      );
      if (parent) mat2d.multiply(matrix, parent, matrix);
    }
    out[index] = matrix;
    return matrix;
  };

  return entities.map((_, index) => compute(index));
}

function addPointToBounds(
  bounds: BoundsAccumulator,
  m: Readonly<Mat2d>,
  x: number,
  y: number,
): void {
  const wx = m.a * x + m.c * y + m.tx;
  const wy = m.b * x + m.d * y + m.ty;
  if (wx < bounds.minX) bounds.minX = wx;
  if (wy < bounds.minY) bounds.minY = wy;
  if (wx > bounds.maxX) bounds.maxX = wx;
  if (wy > bounds.maxY) bounds.maxY = wy;
}

function addRectToBounds(
  bounds: BoundsAccumulator,
  m: Readonly<Mat2d>,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): void {
  addPointToBounds(bounds, m, x0, y0);
  addPointToBounds(bounds, m, x1, y0);
  addPointToBounds(bounds, m, x1, y1);
  addPointToBounds(bounds, m, x0, y1);
}

function addPositionsToBounds(
  bounds: BoundsAccumulator,
  m: Readonly<Mat2d>,
  positions: Float32Array,
): void {
  for (let i = 0; i < positions.length; i += 2) {
    addPointToBounds(bounds, m, positions[i]!, positions[i + 1]!);
  }
}

function validatePadding(
  padding: number | PortraitPadding | undefined,
  file: string,
): ResolvedPadding {
  if (padding === undefined) return { top: 0, right: 0, bottom: 0, left: 0 };
  if (typeof padding === "number") {
    if (!Number.isFinite(padding) || padding < 0) {
      throw new Error(
        `[render-pixi] renderPrefabPortrait(${file}): padding must be finite and >= 0 (got ${String(padding)})`,
      );
    }
    return { top: padding, right: padding, bottom: padding, left: padding };
  }
  const top = padding.top ?? 0;
  const right = padding.right ?? 0;
  const bottom = padding.bottom ?? 0;
  const left = padding.left ?? 0;
  for (const [edge, val] of [
    ["top", top],
    ["right", right],
    ["bottom", bottom],
    ["left", left],
  ] as const) {
    if (!Number.isFinite(val) || val < 0) {
      throw new Error(
        `[render-pixi] renderPrefabPortrait(${file}): padding.${edge} must be finite and >= 0 (got ${String(val)})`,
      );
    }
  }
  return { top, right, bottom, left };
}

function normalizeOptions(
  options: PrefabPortraitOptions,
  deps: PrefabPortraitCacheDeps,
): NormalizedOptions {
  const { prefab } = options;
  if (
    !prefab ||
    typeof prefab !== "object" ||
    typeof prefab.file !== "string" ||
    !Array.isArray(prefab.entities)
  ) {
    throw new Error("[render-pixi] renderPrefabPortrait: invalid CompiledPrefab descriptor");
  }
  if (!Number.isInteger(prefab.root) || prefab.root < 0 || prefab.root >= prefab.entities.length) {
    throw new Error(
      `[render-pixi] renderPrefabPortrait(${prefab.file}): invalid root entity index ${String(prefab.root)}`,
    );
  }
  const targetPrefab = options.partId !== undefined ? prefabPart(prefab, options.partId) : prefab;
  if (options.overrides !== undefined) {
    if (typeof options.overrides !== "object" || options.overrides === null) {
      throw new Error(
        `[render-pixi] renderPrefabPortrait(${targetPrefab.file}): overrides must be a plain object`,
      );
    }
    checkOverrides(
      targetPrefab,
      options.overrides as Readonly<Record<string, Readonly<Record<string, unknown>>>>,
    );
  }

  const { width, height } = options;
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new Error(
      `[render-pixi] renderPrefabPortrait(${targetPrefab.file}): width and height must be positive finite numbers (got ${String(width)}x${String(height)})`,
    );
  }

  const pixelRatio = options.pixelRatio ?? 1;
  if (!Number.isFinite(pixelRatio) || pixelRatio <= 0) {
    throw new Error(
      `[render-pixi] renderPrefabPortrait(${targetPrefab.file}): pixelRatio must be positive and finite (got ${String(pixelRatio)})`,
    );
  }

  const fit = options.fit ?? "contain";
  if (fit !== "contain" && fit !== "cover") {
    throw new Error(
      `[render-pixi] renderPrefabPortrait(${targetPrefab.file}): fit must be "contain" or "cover" (got ${String(fit)})`,
    );
  }

  const padding = validatePadding(options.padding, targetPrefab.file);
  const innerW = width - padding.left - padding.right;
  const innerH = height - padding.top - padding.bottom;
  if (!(innerW > 0 && innerH > 0)) {
    throw new Error(
      `[render-pixi] renderPrefabPortrait(${targetPrefab.file}): padding leaves non-positive inner viewport (${innerW}x${innerH})`,
    );
  }

  const background = options.background;
  const backgroundAlpha = background === undefined ? 0 : (options.backgroundAlpha ?? 1);
  if (!Number.isFinite(backgroundAlpha) || backgroundAlpha < 0 || backgroundAlpha > 1) {
    throw new Error(
      `[render-pixi] renderPrefabPortrait(${targetPrefab.file}): backgroundAlpha must be within [0, 1] (got ${String(backgroundAlpha)})`,
    );
  }

  let outline: NormalizedOptions["outline"];
  if (options.outline) {
    const ow = options.outline.width;
    const oa = options.outline.alpha ?? 1;
    if (!Number.isFinite(ow) || ow < 0) {
      throw new Error(
        `[render-pixi] renderPrefabPortrait(${targetPrefab.file}): outline.width must be finite and >= 0 (got ${String(ow)})`,
      );
    }
    if (!Number.isFinite(oa) || oa < 0 || oa > 1) {
      throw new Error(
        `[render-pixi] renderPrefabPortrait(${targetPrefab.file}): outline.alpha must be within [0, 1] (got ${String(oa)})`,
      );
    }
    if (ow > 0 && oa > 0) {
      outline = { color: options.outline.color >>> 0, width: ow, alpha: oa };
    }
  }

  return {
    prefab,
    targetPrefab,
    width,
    height,
    fit,
    padding,
    innerW,
    innerH,
    pixelRatio,
    background: background === undefined ? undefined : background >>> 0,
    backgroundAlpha,
    outline,
    flipX: Boolean(options.flipX),
    flipY: Boolean(options.flipY),
    scaleMode: options.scaleMode ?? deps.defaultScaleMode ?? "linear",
    allowEmpty: Boolean(options.allowEmpty),
    opaqueBounds: options.opaqueBounds ?? deps.opaqueBounds,
  };
}

function canonicalValue(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const kind = typeof value;
  if (kind === "number" || kind === "boolean") return String(value);
  if (kind === "string") return JSON.stringify(value);
  if (kind !== "object") return String(value);
  const obj = value as object;
  if (seen.has(obj)) throw new Error("[render-pixi] cyclic overrides in PrefabPortraitOptions");
  seen.add(obj);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((v) => canonicalValue(v, seen)).join(",")}]`;
    }
    if (ArrayBuffer.isView(value)) {
      return `typed[${Array.from(value as unknown as ArrayLike<number>).join(",")}]`;
    }
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    const parts: string[] = [];
    for (const k of keys) {
      if (rec[k] !== undefined) parts.push(`${JSON.stringify(k)}:${canonicalValue(rec[k], seen)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

function buildAssetSignature(
  prefab: CompiledPrefab,
  overrides: PrefabOverrides | undefined,
  deps: PrefabPortraitCacheDeps,
  opaqueBounds?: (handle: number) => PrefabPortraitOpaqueBounds | undefined,
): string {
  const parts: string[] = [];
  const touchTexture = (entityId: string, handle: number, includeOpaque = false) => {
    if (handle === 0) return;
    const tex = deps.textureOf(handle);
    if (!tex) throw new PrefabPortraitNotReadyError(prefab.file, entityId, "texture", handle);
    const ver = deps.textureVersion?.(handle) ?? 0;
    const size = isCanvasTextureHandle(handle) ? deps.textureSize?.(handle) : undefined;
    const ob = includeOpaque ? opaqueBounds?.(handle) : undefined;
    const obKey = ob ? `ob:${ob.x},${ob.y},${ob.width},${ob.height},${ob.empty ? 1 : 0}` : "";
    parts.push(
      `t:${handle}:${tex.uid}:${ver}:${size?.width ?? tex.width}x${size?.height ?? tex.height}:${obKey}`,
    );
  };
  const touchShader = (entityId: string, handle: number) => {
    if (handle === 0) return;
    const def = deps.shaderOf?.(handle);
    if (!def) throw new PrefabPortraitNotReadyError(prefab.file, entityId, "shader", handle);
    parts.push(`s:${handle}:${def.name}`);
  };

  for (const entity of prefab.entities) {
    const ov = overrides?.[entity.id] as
      Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined;
    const sprite = readComponent(entity, Sprite, ov);
    if (
      sprite &&
      sprite["visible"] &&
      Number(sprite["alpha"]) > 0 &&
      Number(sprite["texture"]) !== 0
    ) {
      touchTexture(entity.id, Number(sprite["texture"]), true);
      const mat = readComponent(entity, Material, ov);
      if (mat) {
        touchShader(entity.id, Number(mat["shader"]));
        if (Number(mat["shader"]) !== 0 && Number(mat["map"]) !== 0) {
          touchTexture(entity.id, Number(mat["map"]));
        }
      }
    }
    for (const def of [Primitive2D, Polygon2D, Line2D, Mesh2D] as const) {
      const shape = readComponent(entity, def as AnyDataComponentDef, ov);
      if (shape && shape["visible"] && Number(shape["alpha"]) > 0) {
        touchTexture(entity.id, Number(shape["texture"]));
      }
    }
  }
  return JSON.stringify(parts);
}

function buildEntitySnapshotKey(prefab: CompiledPrefab): string {
  return JSON.stringify(
    prefab.entities.map((entity) => [
      entity.id,
      entity.parent,
      entity.blueprint.entries.map((entry) =>
        entry.kind === "tag" ? entry.def.name : [entry.def.name, canonicalValue(entry.init ?? {})],
      ),
      entity.references.map((r) => [r.def.name, canonicalValue(r.fields)]),
      entity.relations.map((r) => [r.def.name, r.target]),
    ]),
  );
}

function canonicalOverrides(overrides: PrefabOverrides | undefined): string {
  if (!overrides) return "{}";
  const entityEntries: string[] = [];
  for (const eid of Object.keys(overrides).sort()) {
    const comps = overrides[eid];
    if (!comps) continue;
    const compEntries: string[] = [];
    for (const cname of Object.keys(comps).sort()) {
      const fields = comps[cname];
      if (!fields) continue;
      const fieldEntries: string[] = [];
      for (const fname of Object.keys(fields).sort()) {
        const val = (fields as Record<string, unknown>)[fname];
        if (val !== undefined) {
          fieldEntries.push(`${JSON.stringify(fname)}:${canonicalValue(val)}`);
        }
      }
      if (fieldEntries.length > 0) {
        compEntries.push(`${JSON.stringify(cname)}:{${fieldEntries.join(",")}}`);
      }
    }
    if (compEntries.length > 0) {
      entityEntries.push(`${JSON.stringify(eid)}:{${compEntries.join(",")}}`);
    }
  }
  return `{${entityEntries.join(",")}}`;
}

function buildCacheKey(
  norm: NormalizedOptions,
  options: PrefabPortraitOptions,
  assetSig: string,
): string {
  const { targetPrefab } = norm;
  return JSON.stringify([
    targetPrefab.file,
    options.partId ?? "",
    targetPrefab.root,
    buildEntitySnapshotKey(targetPrefab),
    canonicalOverrides(options.overrides),
    norm.width,
    norm.height,
    norm.pixelRatio,
    norm.fit,
    [norm.padding.top, norm.padding.right, norm.padding.bottom, norm.padding.left],
    norm.background === undefined ? null : [norm.background, norm.backgroundAlpha],
    norm.outline ? [norm.outline.color, norm.outline.width, norm.outline.alpha] : null,
    norm.flipX ? 1 : 0,
    norm.flipY ? 1 : 0,
    norm.scaleMode,
    norm.allowEmpty ? 1 : 0,
    options.key ?? "",
    assetSig,
  ]);
}

function readMaterialParams(
  rawParams: ReadonlyFixedArrayView<number>,
  def: ShaderDef,
): Float32Array {
  const needed = shaderParamSize(def);
  const out = new Float32Array(Math.max(16, needed));
  const limit = Math.min(rawParams.length, out.length);
  for (let i = 0; i < limit; i++) out[i] = rawParams.get(i);
  return out;
}

function resolveShapesApi(app: App | undefined): ShapesApi | undefined {
  return app?.tryGet(Shapes);
}

function buildSceneItems(
  norm: NormalizedOptions,
  overrides: PrefabOverrides | undefined,
  deps: PrefabPortraitCacheDeps,
): {
  readonly items: DrawItem[];
  readonly bounds: BoundsAccumulator;
  readonly validBounds: boolean;
} {
  const { targetPrefab, opaqueBounds } = norm;
  const { entities } = targetPrefab;
  const matrices = computeEntityMatrices(entities, overrides, targetPrefab.file);
  const bounds: BoundsAccumulator = {
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  };
  const items: DrawItem[] = [];
  const shapesApi = resolveShapesApi(deps.app);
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

      // 1. Sprite / NineSlice / TilingSprite (+ Material, Flash2D, SpriteOutline)
      const sprite = readComponent(entity, Sprite, ov);
      if (
        sprite &&
        Boolean(sprite["visible"]) &&
        Number(sprite["alpha"]) > 0 &&
        Number(sprite["texture"]) !== 0
      ) {
        const texHandle = Number(sprite["texture"]);
        const texture = deps.textureOf(texHandle);
        if (!texture) {
          throw new PrefabPortraitNotReadyError(targetPrefab.file, entity.id, "texture", texHandle);
        }
        const anchorX = Number(sprite["anchorX"]);
        const anchorY = Number(sprite["anchorY"]);
        const tint = Number(sprite["tint"]);
        const alpha = Number(sprite["alpha"]);
        const layer = Number(sprite["layer"]);
        const zIndex = Number(sprite["zIndex"]);
        const flipX = Boolean(sprite["flipX"]);
        const flipY = Boolean(sprite["flipY"]);

        const mFlip: Mat2d = { ...baseMatrix };
        flip(mFlip, flipX, flipY);

        const mat = readComponent(entity, Material, ov);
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
            );
          }
          const mapHandle = Number(mat!["map"]);
          if (mapHandle !== 0) {
            mapTex = deps.textureOf(mapHandle) ?? Texture.EMPTY;
          }
          shaderParams = readMaterialParams(
            mat!["params"] as ReadonlyFixedArrayView<number>,
            shaderDef,
          );
        }

        const flash = readComponent(entity, Flash2D, ov);
        const flashAmount = flash ? Number(flash["amount"]) : 0;
        const flashValue =
          flash && flashAmount > 0
            ? swapBytes(
                ((Number(flash["color"]) & 0xffffff) << 8) |
                  Math.round(Math.min(1, flashAmount) * 255),
              )
            : 0;

        const nineSlice = readComponent(entity, NineSlice, ov);
        const tiling = readComponent(entity, TilingSprite, ov);
        if (nineSlice && tiling) {
          throw new Error(
            `[render-pixi] renderPrefabPortrait(${targetPrefab.file}): entity "${entity.id}" has both NineSlice and TilingSprite`,
          );
        }

        const outlineComp = readComponent(entity, SpriteOutline, ov);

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
            const custom =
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
            node.draw(texture, TextureWrap.Clamp, TextureWrap.Clamp, tint, alpha, custom);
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
            const custom =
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
            node.draw(texture, wrapX, wrapY, tint, alpha, custom);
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
          // Plain Sprite
          const logical = isCanvasTextureHandle(texHandle)
            ? deps.textureSize?.(texHandle)
            : undefined;
          const origW = logical?.width ?? texture.orig.width;
          const origH = logical?.height ?? texture.orig.height;
          const opaque = opaqueBounds?.(texHandle);
          let skippedEmpty = false;
          let x0: number;
          let y0: number;
          let x1: number;
          let y1: number;
          if (opaque) {
            if (opaque.empty || opaque.width <= 0 || opaque.height <= 0) {
              skippedEmpty = true;
              x0 = y0 = x1 = y1 = 0;
            } else {
              x0 = opaque.x - anchorX * origW;
              y0 = opaque.y - anchorY * origH;
              x1 = x0 + opaque.width;
              y1 = y0 + opaque.height;
            }
          } else if (texture.trim) {
            x0 = texture.trim.x - anchorX * origW;
            y0 = texture.trim.y - anchorY * origH;
            x1 = x0 + texture.trim.width;
            y1 = y0 + texture.trim.height;
          } else {
            x0 = -anchorX * origW;
            y0 = -anchorY * origH;
            x1 = x0 + origW;
            y1 = y0 + origH;
          }

          if (!skippedEmpty) {
            addRectToBounds(bounds, mFlip, x0, y0, x1, y1);
            const padOutline =
              outlineComp && Number(outlineComp["width"]) > 0 && Number(outlineComp["alpha"]) > 0
                ? Number(outlineComp["width"])
                : 0;
            const det = mFlip.a * mFlip.d - mFlip.b * mFlip.c;

            if (padOutline > 0 && det !== 0 && outlineComp) {
              const spriteWorld: BoundsAccumulator = {
                minX: Infinity,
                minY: Infinity,
                maxX: -Infinity,
                maxY: -Infinity,
              };
              addRectToBounds(spriteWorld, mFlip, x0, y0, x1, y1);
              if (spriteWorld.minX - padOutline < bounds.minX) {
                bounds.minX = spriteWorld.minX - padOutline;
              }
              if (spriteWorld.minY - padOutline < bounds.minY) {
                bounds.minY = spriteWorld.minY - padOutline;
              }
              if (spriteWorld.maxX + padOutline > bounds.maxX) {
                bounds.maxX = spriteWorld.maxX + padOutline;
              }
              if (spriteWorld.maxY + padOutline > bounds.maxY) {
                bounds.maxY = spriteWorld.maxY + padOutline;
              }

              const outlineNode = new OutlineNode();
              const quadShape = spriteQuadMesh(texture, anchorX, anchorY);
              outlineNode.update(quadShape, texture, mFlip, padOutline);
              const outColor = Number(outlineComp["color"]) >>> 0;
              const outAlpha = Number(outlineComp["alpha"]) * alpha;
              outlineNode.mesh.tint = outColor;
              outlineNode.mesh.alpha = outAlpha;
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
                node.draw(texture, TextureWrap.Clamp, TextureWrap.Clamp, tint, alpha, {
                  def: shaderDef,
                  map: mapTex,
                  params: shaderParams,
                  time: 0,
                  globalGroup:
                    shaderDef.globals && activeRenderer
                      ? globalUboOf(activeRenderer)?.groupFor(shaderDef.globals)
                      : undefined,
                });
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

      // 2. Shapes (Primitive2D, Polygon2D, Line2D, Mesh2D)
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
        const comp = readComponent(entity, def as AnyDataComponentDef, ov);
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
            );
          }
        }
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
            Number(comp["textureMode"]) === LineTexture.Tile
              ? TextureWrap.Repeat
              : TextureWrap.Clamp;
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

  const validBounds =
    Number.isFinite(bounds.minX) &&
    Number.isFinite(bounds.minY) &&
    bounds.maxX > bounds.minX &&
    bounds.maxY > bounds.minY;

  if (!validBounds) {
    destroyAll();
    if (!norm.allowEmpty) {
      throw new Error(
        `[render-pixi] renderPrefabPortrait(${targetPrefab.file}): prefab has no visible renderable bounds`,
      );
    }
    return { items: [], bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, validBounds: false };
  }

  const layerDefs = deps.layers?.defs;
  items.sort((a, b) => {
    if (a.layer !== b.layer) return a.layer - b.layer;
    if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex;
    if (layerDefs?.[a.layer]?.sort === "y" && a.sortY !== b.sortY) return a.sortY - b.sortY;
    if (a.entityIndex !== b.entityIndex) return a.entityIndex - b.entityIndex;
    return a.part - b.part;
  });

  return { items, bounds, validBounds: true };
}

function computeFraming(
  norm: NormalizedOptions,
  contentBounds: Rect,
): {
  readonly fitScale: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly sx: number;
  readonly sy: number;
} {
  const outlinePad =
    norm.fit === "contain" && norm.outline
      ? Math.min(norm.outline.width, Math.min(norm.innerW, norm.innerH) * 0.25)
      : 0;
  const availW = Math.max(1e-6, norm.innerW - 2 * outlinePad);
  const availH = Math.max(1e-6, norm.innerH - 2 * outlinePad);
  const scaleX = availW / contentBounds.width;
  const scaleY = availH / contentBounds.height;
  const fitScale = norm.fit === "cover" ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY);
  const sx = norm.flipX ? -fitScale : fitScale;
  const sy = norm.flipY ? -fitScale : fitScale;
  const cx = contentBounds.x + contentBounds.width / 2;
  const cy = contentBounds.y + contentBounds.height / 2;
  const tx = norm.padding.left + norm.innerW / 2;
  const ty = norm.padding.top + norm.innerH / 2;
  const offsetX = tx - cx * sx;
  const offsetY = ty - cy * sy;
  return { fitScale, offsetX, offsetY, sx, sy };
}

function renderToTarget(
  renderer: Renderer,
  target: RenderTexture,
  norm: NormalizedOptions,
  items: readonly DrawItem[],
  framing: ReturnType<typeof computeFraming>,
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
      renderer.render({
        container: contentContainer,
        target,
        clear: true,
        clearColor: bg,
      });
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

    renderer.render({
      container: outlineRoot,
      target,
      clear: true,
      clearColor: bg,
    });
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
  private readonly entriesByKey = new Map<string, CacheEntry>();
  private readonly entriesByHandle = new Map<number, CacheEntry>();
  private readonly unusedOrder: string[] = [];
  private nextHandle = -1;
  private disposed = false;

  constructor(private readonly deps: PrefabPortraitCacheDeps) {}

  get isDisposed(): boolean {
    return this.disposed || this.deps.isDisposed?.() === true;
  }

  has(key: string): boolean {
    return this.entriesByKey.has(key);
  }

  get(key: string): PrefabPortraitHandle | undefined {
    if (this.isDisposed) {
      throw new Error("[render-pixi] PrefabPortraitCache.get: renderer is disposed");
    }
    const entry = this.entriesByKey.get(key);
    if (!entry || entry.invalidated) return undefined;
    return this.activateEntry(entry);
  }

  textureOf(handle: number): RenderTexture | undefined {
    const entry = this.entriesByHandle.get(handle);
    if (!entry || entry.invalidated) return undefined;
    if (entry.needsRerender) {
      const renderer = this.deps.renderer();
      if (renderer && !this.deps.isDrawing?.()) {
        this.tryRerenderEntry(entry, renderer);
      }
    }
    return entry.texture;
  }

  textureSize(handle: number): TextureSize | undefined {
    const entry = this.entriesByHandle.get(handle);
    if (!entry || entry.invalidated) return undefined;
    return { width: entry.width, height: entry.height };
  }

  versionOf(handle: number): number {
    return this.entriesByHandle.get(handle)?.version ?? 0;
  }

  stats(): PrefabPortraitCacheStats {
    let unusedCount = 0;
    let totalRefs = 0;
    for (const entry of this.entriesByHandle.values()) {
      if (entry.refCount === 0) unusedCount++;
      totalRefs += entry.refCount;
    }
    return {
      activeCount: this.entriesByHandle.size - unusedCount,
      unusedCount,
      totalRefs,
    };
  }

  getAssetStatus(handle: number): AssetStatus | undefined {
    return this.deps.assetStatus?.(handle);
  }

  acquire<TShape = PrefabShape>(options: PrefabPortraitOptions<TShape>): PrefabPortraitHandle {
    if (this.isDisposed) {
      const file = (options?.prefab as unknown as CompiledPrefab | undefined)?.file ?? "unknown";
      throw new Error(`[render-pixi] renderPrefabPortrait(${file}): renderer is disposed`);
    }
    if (this.deps.isDrawing?.()) {
      const file = (options?.prefab as unknown as CompiledPrefab | undefined)?.file ?? "unknown";
      throw new Error(
        `[render-pixi] renderPrefabPortrait(${file}): cannot render offscreen portrait during active frame draw`,
      );
    }

    const typedOptions = options as unknown as PrefabPortraitOptions;
    const norm = normalizeOptions(typedOptions, this.deps);
    const assetSig = buildAssetSignature(
      norm.targetPrefab,
      typedOptions.overrides,
      this.deps,
      norm.opaqueBounds,
    );
    const key = buildCacheKey(norm, typedOptions, assetSig);

    const existing = this.entriesByKey.get(key);
    if (existing && !existing.invalidated) {
      return this.activateEntry(existing);
    }

    const built = buildSceneItems(norm, typedOptions.overrides, this.deps);
    const contentBounds: Rect = {
      x: built.bounds.minX,
      y: built.bounds.minY,
      width: built.bounds.maxX - built.bounds.minX,
      height: built.bounds.maxY - built.bounds.minY,
    };
    const framing = computeFraming(norm, contentBounds);
    const texture = RenderTexture.create({
      width: norm.width,
      height: norm.height,
      resolution: norm.pixelRatio,
      scaleMode: norm.scaleMode,
    });

    const handle = this.nextHandle--;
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

    const entry: CacheEntry = {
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
    this.entriesByKey.set(key, entry);
    this.entriesByHandle.set(handle, entry);
    return this.retainEntry(entry);
  }

  invalidate(key: string): boolean {
    const entry = this.entriesByKey.get(key);
    if (!entry) return false;
    this.destroyEntry(entry);
    return true;
  }

  invalidateHandle(textureHandle: number): boolean {
    const entry = this.entriesByHandle.get(textureHandle);
    if (!entry) return false;
    this.destroyEntry(entry);
    return true;
  }

  invalidateByPrefab(prefabOrFile: string | CompiledPrefab): number {
    const file = typeof prefabOrFile === "string" ? prefabOrFile : prefabOrFile.file;
    let count = 0;
    for (const entry of Array.from(this.entriesByHandle.values())) {
      if (entry.prefabFile === file) {
        this.destroyEntry(entry);
        count++;
      }
    }
    return count;
  }

  invalidateRenderTargets(): void {
    for (const entry of this.entriesByHandle.values()) {
      entry.needsRerender = true;
      entry.rendered = false;
      entry.version++;
    }
  }

  evictUnused(): number {
    let count = 0;
    while (this.unusedOrder.length > 0) {
      const key = this.unusedOrder.shift()!;
      const entry = this.entriesByKey.get(key);
      if (entry && entry.refCount === 0) {
        this.destroyEntry(entry);
        count++;
      }
    }
    return count;
  }

  clear(): void {
    for (const entry of Array.from(this.entriesByHandle.values())) {
      this.destroyEntry(entry);
    }
    this.unusedOrder.length = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
  }

  private activateEntry(entry: CacheEntry): PrefabPortraitHandle {
    const idx = this.unusedOrder.indexOf(entry.key);
    if (idx >= 0) this.unusedOrder.splice(idx, 1);
    if (entry.needsRerender) {
      const renderer = this.deps.renderer();
      if (renderer && !this.deps.isDrawing?.()) {
        this.tryRerenderEntry(entry, renderer);
      }
    }
    return this.retainEntry(entry);
  }

  private tryRerenderEntry(entry: CacheEntry, renderer: Renderer): void {
    const norm = entry.rerenderOptions;
    let built: ReturnType<typeof buildSceneItems>;
    try {
      built = buildSceneItems(norm, entry.rerenderOverrides, this.deps);
    } catch (err) {
      if (err instanceof PrefabPortraitNotReadyError) return;
      throw err;
    }
    try {
      const contentBounds: Rect = {
        x: built.bounds.minX,
        y: built.bounds.minY,
        width: built.bounds.maxX - built.bounds.minX,
        height: built.bounds.maxY - built.bounds.minY,
      };
      const framing = computeFraming(norm, contentBounds);
      renderToTarget(renderer, entry.texture, norm, built.validBounds ? built.items : [], framing);
      entry.rendered = true;
      entry.needsRerender = false;
      entry.version++;
    } finally {
      for (const item of built.items) item.destroy();
    }
  }

  private retainEntry(entry: CacheEntry): PrefabPortraitHandle {
    entry.refCount++;
    let released = false;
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
      rendered: entry.rendered,
      get refCount() {
        return entry.invalidated ? 0 : entry.refCount;
      },
      release: () => {
        if (released) return;
        released = true;
        if (entry.invalidated) return;
        if (entry.refCount > 0) entry.refCount--;
        if (entry.refCount === 0) {
          const maxUnused = this.deps.maxUnusedEntries ?? 0;
          if (maxUnused <= 0) {
            this.destroyEntry(entry);
          } else {
            this.unusedOrder.push(entry.key);
            while (this.unusedOrder.length > maxUnused) {
              const oldestKey = this.unusedOrder.shift()!;
              const oldest = this.entriesByKey.get(oldestKey);
              if (oldest && oldest.refCount === 0) this.destroyEntry(oldest);
            }
          }
        }
      },
    };
  }

  private destroyEntry(entry: CacheEntry): void {
    if (entry.invalidated) return;
    entry.invalidated = true;
    entry.refCount = 0;
    this.entriesByKey.delete(entry.key);
    this.entriesByHandle.delete(entry.handle);
    const idx = this.unusedOrder.indexOf(entry.key);
    if (idx >= 0) this.unusedOrder.splice(idx, 1);
    entry.texture.destroy(true);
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
    get refCount() {
      return handle.refCount;
    },
    release() {
      handle.release();
      cache.dispose();
    },
  };
}

/** Adapts `PixiRender` or a `PrefabPortraitCache` into a `@takten/ui-kit` `PrefabPortraitSource`. */
export function createPrefabPortraitSource(
  target:
    | PrefabPortraitCache
    | {
        acquirePrefabPortrait<TShape = PrefabShape>(
          options: PrefabPortraitOptions<TShape>,
        ): PrefabPortraitHandle;
        readonly prefabPortraitCache: PrefabPortraitCache;
      },
  assets?: Pick<AssetsApi, "status">,
): PrefabPortraitSourceLike<CompiledPrefab, PrefabOverrides> {
  const cache = target instanceof PrefabPortraitCache ? target : target.prefabPortraitCache;
  const acquire =
    target instanceof PrefabPortraitCache
      ? (req: PrefabPortraitOptions) => target.acquire(req as PrefabPortraitOptions)
      : (req: PrefabPortraitOptions) => target.acquirePrefabPortrait(req as PrefabPortraitOptions);

  return {
    resolve(request) {
      try {
        const handle = acquire(request as unknown as PrefabPortraitOptions);
        return {
          status: "ready",
          portrait: {
            textureHandle: handle.textureHandle,
            width: handle.width,
            height: handle.height,
            release: () => handle.release(),
          },
        };
      } catch (error) {
        if (error instanceof PrefabPortraitNotReadyError) {
          try {
            const status = assets?.status(error.handle) ?? cache.getAssetStatus(error.handle);
            if (status?.state === "pending") return { status: "loading" };
            if (status?.state === "failed") return { status: "error", error: status.error };
          } catch (statusError) {
            return { status: "error", error: statusError };
          }
        }
        return { status: "error", error };
      }
    },
  };
}
