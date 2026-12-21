import type { AssetsApi, AssetStatus } from "@takten/assets";
import type {
  AnyDataComponentDef,
  ComponentInit,
  ComponentSchema,
  ReadonlyFixedArrayView,
} from "@takten/ecs";
import { mat2d, type Mat2d, type Rect } from "@takten/math";
import {
  BlendMode,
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

import type { NativeOffscreenPass, NativeRender, NativeTextureEntry } from "./backend";
import {
  BUILTIN_SHADER_ADDITIVE,
  BUILTIN_SHADER_BATCH,
  BUILTIN_SHADER_MATERIAL_NORMAL,
  packRgbaU32,
  WHITE_TEX_ID,
  type NativeBatchBuffer,
} from "./batch";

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
  readonly opaqueBounds?: (handle: number) => PrefabPortraitOpaqueBounds | undefined;
  readonly allowEmpty?: boolean;
  readonly key?: string;
}

export interface NativePrefabPortraitHandle {
  readonly textureHandle: number;
  readonly texId: number;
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
  readonly refCount: number;
  release(): void;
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
      `[render-native] renderPrefabPortrait(${prefabFile}): entity "${entityId}" ${assetKind} handle ${handle} is not loaded`,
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
  readonly pixelWidth: number;
  readonly pixelHeight: number;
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
  readonly allowEmpty: boolean;
  readonly opaqueBounds: ((handle: number) => PrefabPortraitOpaqueBounds | undefined) | undefined;
}

interface BoundsAccumulator {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const PartOrder = {
  Outline: 0,
  Polygon: 1,
  Primitive: 2,
  Mesh: 3,
  Sprite: 4,
  Line: 5,
} as const;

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

interface CacheEntry {
  readonly handle: number;
  readonly texId: number;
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
  refCount: number;
  invalidated: boolean;
}

const OUTLINE_DIRECTIONS: readonly { readonly x: number; readonly y: number }[] = Array.from(
  { length: 8 },
  (_, i) => {
    const angle = (i * 2 * Math.PI) / 8;
    return { x: Math.cos(angle), y: Math.sin(angle) };
  },
);

function applyFlip(m: Mat2d, flipX: boolean, flipY: boolean): void {
  if (flipX) {
    m.a = -m.a;
    m.b = -m.b;
  }
  if (flipY) {
    m.c = -m.c;
    m.d = -m.d;
  }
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
    throw new Error(`[render-native] renderPrefabPortrait(${prefab.file}): ${message}`);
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
          `[render-native] renderPrefabPortrait(${prefab.file}): "${id}" has no component "${name}" with fields`,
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
        `[render-native] renderPrefabPortrait(${file}): entity "${entity.id}" Inherit2D.within "${name}" is not an ancestor`,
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
        `[render-native] renderPrefabPortrait(${file}): padding must be finite and >= 0 (got ${String(padding)})`,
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
        `[render-native] renderPrefabPortrait(${file}): padding.${edge} must be finite and >= 0 (got ${String(val)})`,
      );
    }
  }
  return { top, right, bottom, left };
}

function normalizeOptions(options: PrefabPortraitOptions): NormalizedOptions {
  const { prefab } = options;
  if (
    !prefab ||
    typeof prefab !== "object" ||
    typeof prefab.file !== "string" ||
    !Array.isArray(prefab.entities)
  ) {
    throw new Error("[render-native] renderPrefabPortrait: invalid CompiledPrefab descriptor");
  }
  if (!Number.isInteger(prefab.root) || prefab.root < 0 || prefab.root >= prefab.entities.length) {
    throw new Error(
      `[render-native] renderPrefabPortrait(${prefab.file}): invalid root entity index ${String(prefab.root)}`,
    );
  }
  const targetPrefab = options.partId !== undefined ? prefabPart(prefab, options.partId) : prefab;
  if (options.overrides !== undefined) {
    if (typeof options.overrides !== "object" || options.overrides === null) {
      throw new Error(
        `[render-native] renderPrefabPortrait(${targetPrefab.file}): overrides must be a plain object`,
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
      `[render-native] renderPrefabPortrait(${targetPrefab.file}): width and height must be positive finite numbers (got ${String(width)}x${String(height)})`,
    );
  }

  const pixelRatio = options.pixelRatio ?? 1;
  if (!Number.isFinite(pixelRatio) || pixelRatio <= 0) {
    throw new Error(
      `[render-native] renderPrefabPortrait(${targetPrefab.file}): pixelRatio must be positive and finite (got ${String(pixelRatio)})`,
    );
  }

  const fit = options.fit ?? "contain";
  if (fit !== "contain" && fit !== "cover") {
    throw new Error(
      `[render-native] renderPrefabPortrait(${targetPrefab.file}): fit must be "contain" or "cover" (got ${String(fit)})`,
    );
  }

  const padding = validatePadding(options.padding, targetPrefab.file);
  const innerW = width - padding.left - padding.right;
  const innerH = height - padding.top - padding.bottom;
  if (!(innerW > 0 && innerH > 0)) {
    throw new Error(
      `[render-native] renderPrefabPortrait(${targetPrefab.file}): padding leaves non-positive inner viewport (${innerW}x${innerH})`,
    );
  }

  const background = options.background;
  const backgroundAlpha = background === undefined ? 0 : (options.backgroundAlpha ?? 1);
  if (!Number.isFinite(backgroundAlpha) || backgroundAlpha < 0 || backgroundAlpha > 1) {
    throw new Error(
      `[render-native] renderPrefabPortrait(${targetPrefab.file}): backgroundAlpha must be within [0, 1] (got ${String(backgroundAlpha)})`,
    );
  }

  let outline: NormalizedOptions["outline"];
  if (options.outline) {
    const ow = options.outline.width;
    const oa = options.outline.alpha ?? 1;
    if (!Number.isFinite(ow) || ow < 0) {
      throw new Error(
        `[render-native] renderPrefabPortrait(${targetPrefab.file}): outline.width must be finite and >= 0 (got ${String(ow)})`,
      );
    }
    if (!Number.isFinite(oa) || oa < 0 || oa > 1) {
      throw new Error(
        `[render-native] renderPrefabPortrait(${targetPrefab.file}): outline.alpha must be within [0, 1] (got ${String(oa)})`,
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
    pixelWidth: Math.max(1, Math.round(width * pixelRatio)),
    pixelHeight: Math.max(1, Math.round(height * pixelRatio)),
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
    allowEmpty: Boolean(options.allowEmpty),
    opaqueBounds: options.opaqueBounds,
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
  if (seen.has(obj)) throw new Error("[render-native] cyclic overrides in PrefabPortraitOptions");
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

function buildAssetSignature(
  prefab: CompiledPrefab,
  overrides: PrefabOverrides | undefined,
  render: NativeRender,
  opaqueBounds?: (handle: number) => PrefabPortraitOpaqueBounds | undefined,
): string {
  const parts: string[] = [];
  const touchTexture = (entityId: string, handle: number, includeOpaque = false) => {
    if (handle === 0) return;
    const tex = render.resolveTexture(handle);
    if (!tex) throw new PrefabPortraitNotReadyError(prefab.file, entityId, "texture", handle);
    const ob = includeOpaque ? opaqueBounds?.(handle) : undefined;
    const obKey = ob ? `ob:${ob.x},${ob.y},${ob.width},${ob.height},${ob.empty ? 1 : 0}` : "";
    parts.push(`t:${handle}:${tex.texId}:${tex.width}x${tex.height}:${tex.u0},${tex.v0}:${obKey}`);
  };
  const touchShader = (entityId: string, handle: number) => {
    if (handle === 0) return;
    const def = render.resolveShader(handle);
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
  norm: NormalizedOptions,
  overrides: PrefabOverrides | undefined,
  render: NativeRender,
  layers: Layers,
): {
  readonly items: BakedDrawItem[];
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
  const items: BakedDrawItem[] = [];
  const shapesApi: ShapesApi | undefined = render.app.tryGet?.(Shapes);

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
      const tex = render.resolveTexture(texHandle);
      if (!tex) {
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
      applyFlip(mFlip, flipX, flipY);

      const mat = readComponent(entity, Material, ov);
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
            );
          }
        }
        if (compiledId !== 0) {
          customShader = {
            shaderId: compiledId,
            mapTex,
            params: readMaterialParams(mat!["params"] as ReadonlyFixedArrayView<number>, shaderDef),
          };
        }
      }

      const flash = readComponent(entity, Flash2D, ov);
      const flashAmount = flash ? Number(flash["amount"]) : 0;
      const flashRgba =
        flash && flashAmount > 0
          ? (((Number(flash["color"]) & 0xffffff) << 8) |
              Math.round(Math.min(1, flashAmount) * 255)) >>>
            0
          : 0;

      const nineSlice = readComponent(entity, NineSlice, ov);
      const tiling = readComponent(entity, TilingSprite, ov);
      if (nineSlice && tiling) {
        throw new Error(
          `[render-native] renderPrefabPortrait(${targetPrefab.file}): entity "${entity.id}" has both NineSlice and TilingSprite`,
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
          const worldMat = mFlip;
          items.push({
            layer,
            zIndex,
            sortY: baseMatrix.ty,
            entityIndex,
            part: PartOrder.Sprite,
            draw: (batch, r, frameMat) => {
              const combined = mat2d.multiply(mat2d.identity(), frameMat, worldMat);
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
          const worldMat = mFlip;
          items.push({
            layer,
            zIndex,
            sortY: baseMatrix.ty,
            entityIndex,
            part: PartOrder.Sprite,
            draw: (batch, r, frameMat) => {
              const combined = mat2d.multiply(mat2d.identity(), frameMat, worldMat);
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
        // Plain Sprite
        const origW = tex.width;
        const origH = tex.height;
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
        } else if (
          tex.trimX !== 0 ||
          tex.trimY !== 0 ||
          tex.frameWidth !== origW ||
          tex.frameHeight !== origH
        ) {
          x0 = tex.trimX - anchorX * origW;
          y0 = tex.trimY - anchorY * origH;
          x1 = x0 + tex.frameWidth;
          y1 = y0 + tex.frameHeight;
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
          const worldMat = mFlip;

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
            const outColor = Number(outlineComp["color"]) >>> 0;
            const outAlpha = Number(outlineComp["alpha"]) * alpha;
            const outFlash = (((outColor & 0xffffff) << 8) | 0xff) >>> 0;
            const or = ((outColor >>> 16) & 0xff) / 255;
            const og = ((outColor >>> 8) & 0xff) / 255;
            const ob = (outColor & 0xff) / 255;
            const lx0 = -anchorX * origW;
            const ly0 = -anchorY * origH;
            const lx1 = lx0 + origW;
            const ly1 = ly0 + origH;

            items.push({
              layer,
              zIndex,
              sortY: baseMatrix.ty,
              entityIndex,
              part: PartOrder.Outline,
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
                    a: worldMat.a,
                    b: worldMat.b,
                    c: worldMat.c,
                    d: worldMat.d,
                    tx: worldMat.tx + dir.x * padOutline,
                    ty: worldMat.ty + dir.y * padOutline,
                  };
                  const combined = mat2d.multiply(mat2d.identity(), frameMat, shifted);
                  emitTexturedQuad(
                    batch,
                    combined,
                    lx0,
                    ly0,
                    lx1,
                    ly1,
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
            part: PartOrder.Sprite,
            draw: (batch, r, frameMat) => {
              const combined = mat2d.multiply(mat2d.identity(), frameMat, worldMat);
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

    // 2. Shapes (Primitive2D, Polygon2D, Line2D, Mesh2D)
    const shapeSpecs: readonly {
      readonly def: typeof Primitive2D | typeof Polygon2D | typeof Line2D | typeof Mesh2D;
      readonly part: number;
    }[] = [
      { def: Polygon2D, part: PartOrder.Polygon },
      { def: Primitive2D, part: PartOrder.Primitive },
      { def: Mesh2D, part: PartOrder.Mesh },
      { def: Line2D, part: PartOrder.Line },
    ];
    for (const { def, part } of shapeSpecs) {
      const comp = readComponent(entity, def as AnyDataComponentDef, ov);
      if (!comp || !comp["visible"] || Number(comp["alpha"]) <= 0) continue;
      const texHandle = Number(comp["texture"]);
      let shapeTex: NativeTextureEntry | undefined;
      if (texHandle !== 0) {
        shapeTex = render.resolveTexture(texHandle);
        if (!shapeTex) {
          throw new PrefabPortraitNotReadyError(targetPrefab.file, entity.id, "texture", texHandle);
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

  const validBounds =
    Number.isFinite(bounds.minX) &&
    Number.isFinite(bounds.minY) &&
    bounds.maxX > bounds.minX &&
    bounds.maxY > bounds.minY;

  if (!validBounds) {
    if (!norm.allowEmpty) {
      throw new Error(
        `[render-native] renderPrefabPortrait(${targetPrefab.file}): prefab has no visible renderable bounds`,
      );
    }
    return { items: [], bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, validBounds: false };
  }

  const layerDefs = layers.defs;
  items.sort((a, b) => {
    if (a.layer !== b.layer) return a.layer - b.layer;
    if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex;
    if (layerDefs[a.layer]?.sort === "y" && a.sortY !== b.sortY) return a.sortY - b.sortY;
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

export interface NativePrefabPortraitCacheOptions {
  /** Maximum unreferenced portraits retained in the LRU cache before GPU eviction. Default `32`. */
  readonly maxUnusedEntries?: number;
}

/**
 * Ref-counted LRU cache of offscreen `wgpu` prefab portrait `RenderTarget`s.
 * Enqueues one-shot offscreen bake passes into `NativeRender` before UI draws,
 * with zero `pixi.js` and zero DOM dependencies.
 */
export class NativePrefabPortraitCache {
  private readonly entriesByKey = new Map<string, CacheEntry>();
  private readonly entriesByHandle = new Map<number, CacheEntry>();
  private readonly unusedOrder: string[] = [];
  private readonly outlineScratchRts = new Map<string, number>();
  private nextHandle = -1;
  private disposed = false;
  private readonly maxUnusedEntries: number;

  constructor(
    private readonly render: NativeRender,
    options: NativePrefabPortraitCacheOptions = {},
  ) {
    this.maxUnusedEntries = options.maxUnusedEntries ?? 32;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  has(key: string): boolean {
    return this.entriesByKey.has(key);
  }

  get(key: string): NativePrefabPortraitHandle | undefined {
    if (this.disposed) {
      throw new Error("[render-native] NativePrefabPortraitCache.get: cache is disposed");
    }
    const entry = this.entriesByKey.get(key);
    if (!entry || entry.invalidated) return undefined;
    return this.activateEntry(entry);
  }

  textureSize(handle: number): TextureSize | undefined {
    const entry = this.entriesByHandle.get(handle);
    if (!entry || entry.invalidated) return undefined;
    return { width: entry.width, height: entry.height };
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
    return this.render.getAssetStatus(handle);
  }

  acquire<TShape = PrefabShape>(
    options: PrefabPortraitOptions<TShape>,
  ): NativePrefabPortraitHandle {
    if (this.disposed) {
      const file = (options?.prefab as unknown as CompiledPrefab | undefined)?.file ?? "unknown";
      throw new Error(`[render-native] renderPrefabPortrait(${file}): renderer is disposed`);
    }

    const typedOptions = options as unknown as PrefabPortraitOptions;
    const norm = normalizeOptions(typedOptions);
    const assetSig = buildAssetSignature(
      norm.targetPrefab,
      typedOptions.overrides,
      this.render,
      norm.opaqueBounds,
    );
    const key = buildCacheKey(norm, typedOptions, assetSig);

    const existing = this.entriesByKey.get(key);
    if (existing && !existing.invalidated) {
      return this.activateEntry(existing);
    }

    const built = buildSceneItems(norm, typedOptions.overrides, this.render, this.render.layers);
    const contentBounds: Rect = {
      x: built.bounds.minX,
      y: built.bounds.minY,
      width: built.bounds.maxX - built.bounds.minX,
      height: built.bounds.maxY - built.bounds.minY,
    };
    const framing = computeFraming(norm, contentBounds);

    const texId = this.render.createRenderTarget(
      norm.pixelWidth,
      norm.pixelHeight,
      norm.width,
      norm.height,
    );
    const handle = this.nextHandle--;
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
    const entry: CacheEntry = {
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
          return 1;
        }
        // Pass 1: draw framed prefab into scratch transparent RT.
        batch.setRenderTarget(tempTexId, 0, true);
        batch.setGlobals(uboOffset);
        for (let i = 0; i < drawItems.length; i++) {
          drawItems[i]!.draw(batch, r, frameMat);
        }
        // Pass 2: composite 8 silhouette outline copies + centered sprite into target RT.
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
        return 2;
      },
    };
    this.render.enqueueOffscreenPass(bakePass);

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
    for (const texId of this.outlineScratchRts.values()) {
      this.render.destroyTexture(texId);
    }
    this.outlineScratchRts.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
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

  private activateEntry(entry: CacheEntry): NativePrefabPortraitHandle {
    const idx = this.unusedOrder.indexOf(entry.key);
    if (idx >= 0) this.unusedOrder.splice(idx, 1);
    return this.retainEntry(entry);
  }

  private retainEntry(entry: CacheEntry): NativePrefabPortraitHandle {
    entry.refCount++;
    let released = false;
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
      get refCount() {
        return entry.invalidated ? 0 : entry.refCount;
      },
      release: () => {
        if (released) return;
        released = true;
        if (entry.invalidated) return;
        if (entry.refCount > 0) entry.refCount--;
        if (entry.refCount === 0) {
          if (this.maxUnusedEntries <= 0) {
            this.destroyEntry(entry);
          } else {
            this.unusedOrder.push(entry.key);
            while (this.unusedOrder.length > this.maxUnusedEntries) {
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
    this.render.unregisterPortraitTexture(entry.handle);
    this.render.destroyTexture(entry.texId);
  }
}

/**
 * Adapts `NativeRender` (or a `NativePrefabPortraitCache`) into `@takten/ui-kit`'s
 * `PrefabPortraitSource` contract without any Pixi dependency.
 */
export function createPrefabPortraitSource(
  target:
    | NativePrefabPortraitCache
    | {
        acquirePrefabPortrait<TShape = PrefabShape>(
          options: PrefabPortraitOptions<TShape>,
        ): NativePrefabPortraitHandle;
        readonly prefabPortraitCache: NativePrefabPortraitCache;
      },
  assets?: Pick<AssetsApi, "status">,
): PrefabPortraitSourceLike<CompiledPrefab, PrefabOverrides> {
  const cache = target instanceof NativePrefabPortraitCache ? target : target.prefabPortraitCache;
  const acquire =
    target instanceof NativePrefabPortraitCache
      ? (req: PrefabPortraitOptions) => target.acquire(req)
      : (req: PrefabPortraitOptions) => target.acquirePrefabPortrait(req);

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
