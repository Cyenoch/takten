import type { AssetsApi, AssetStatus } from "@takten/assets";
import type {
  AnyDataComponentDef,
  ComponentInit,
  ComponentSchema,
  ReadonlyFixedArrayView,
} from "@takten/ecs";
import { mat2d, type Mat2d, type Rect } from "@takten/math";
import {
  prefabPart,
  type CompiledEntity,
  type CompiledPrefab,
  type PrefabOverrides,
  type PrefabShape,
} from "@takten/scene/runtime";
import { Inherit2D, Transform2D, inheritedMatrix } from "@takten/transform";

import { isCanvasTextureHandle } from "./canvasTexture";
import type { TextureSize } from "./contract";
import type { Layers } from "./layers";
import { Material } from "./material";
import { shaderParamSize, type ShaderDef } from "./shader";

/** Portrait handles occupy negative integers, disjoint from `0`, `Assets`, and `CanvasTexture` handles. */
export const isPortraitTextureHandle = (handle: number): boolean =>
  Number.isInteger(handle) && handle < 0;

export type PortraitFit = "contain" | "cover";
export type PortraitScaleMode = "linear" | "nearest";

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
  readonly scaleMode?: PortraitScaleMode;
  readonly opaqueBounds?: (handle: number) => PrefabPortraitOpaqueBounds | undefined;
  readonly allowEmpty?: boolean;
  readonly key?: string;
}

export interface PrefabPortraitBaseHandle {
  readonly textureHandle: number;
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
    readonly scaleMode?: PortraitScaleMode;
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
    backendTag = "render",
  ) {
    super(
      `[${backendTag}] renderPrefabPortrait(${prefabFile}): entity "${entityId}" ${assetKind} handle ${handle} is not loaded`,
    );
    this.name = "PrefabPortraitNotReadyError";
  }
}

export interface ResolvedPortraitPadding {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface NormalizedPortraitOptions {
  readonly prefab: CompiledPrefab;
  readonly targetPrefab: CompiledPrefab;
  readonly width: number;
  readonly height: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly fit: PortraitFit;
  readonly padding: ResolvedPortraitPadding;
  readonly innerW: number;
  readonly innerH: number;
  readonly pixelRatio: number;
  readonly background: number | undefined;
  readonly backgroundAlpha: number;
  readonly outline:
    { readonly color: number; readonly width: number; readonly alpha: number } | undefined;
  readonly flipX: boolean;
  readonly flipY: boolean;
  readonly scaleMode: PortraitScaleMode;
  readonly allowEmpty: boolean;
  readonly opaqueBounds: ((handle: number) => PrefabPortraitOpaqueBounds | undefined) | undefined;
}

export interface PortraitBoundsAccumulator {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface PortraitFraming {
  readonly fitScale: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly sx: number;
  readonly sy: number;
}

export interface PortraitSortableItem {
  readonly layer: number;
  readonly zIndex: number;
  readonly sortY: number;
  readonly entityIndex: number;
  readonly part: number;
}

export const PORTRAIT_PART_ORDER = {
  Outline: 0,
  Sprite: 1,
  Polygon: 2,
  Primitive: 3,
  Mesh: 4,
  Line: 5,
} as const;

export const OUTLINE_DIRECTIONS: readonly { readonly x: number; readonly y: number }[] = Array.from(
  { length: 8 },
  (_, i) => {
    const angle = (i * 2 * Math.PI) / 8;
    return { x: Math.cos(angle), y: Math.sin(angle) };
  },
);

export function makeFixedArrayView<T extends number | boolean | string>(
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

export function readPrefabComponent<S extends ComponentSchema>(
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

export function checkPrefabPortraitOverrides(
  prefab: CompiledPrefab,
  overrides: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  backendTag = "render",
): void {
  const fail = (message: string): never => {
    throw new Error(`[${backendTag}] renderPrefabPortrait(${prefab.file}): ${message}`);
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
          `[${backendTag}] renderPrefabPortrait(${prefab.file}): "${id}" has no component "${name}" with fields`,
        );
      }
      for (const field of Object.keys(fields ?? {})) {
        if (!Object.hasOwn(item.def.schema, field)) fail(`${name} has no field "${field}"`);
      }
    }
  }
}

export function computePrefabEntityMatrices(
  entities: readonly CompiledEntity[],
  overrides: PrefabOverrides | undefined,
  file: string,
  backendTag = "render",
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
        `[${backendTag}] renderPrefabPortrait(${file}): entity "${entity.id}" Inherit2D.within "${name}" is not an ancestor`,
      );
    }
    return compute(within);
  };

  const compute = (index: number): Mat2d | null => {
    const cached = out[index];
    if (cached !== undefined) return cached;
    const entity = entities[index] as CompiledEntity;
    const tr = readPrefabComponent(entity, Transform2D, entityOverrides(entity.id));
    let matrix: Mat2d | null = null;
    if (tr) {
      let parent = entity.parent < 0 ? null : compute(entity.parent);
      const inherit = readPrefabComponent(entity, Inherit2D, entityOverrides(entity.id));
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

export function applyPortraitFlip(m: Mat2d, flipX: boolean, flipY: boolean): void {
  if (flipX) {
    m.a = -m.a;
    m.b = -m.b;
  }
  if (flipY) {
    m.c = -m.c;
    m.d = -m.d;
  }
}

export function createBoundsAccumulator(): PortraitBoundsAccumulator {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

export function addPointToBounds(
  bounds: PortraitBoundsAccumulator,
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

export function addRectToBounds(
  bounds: PortraitBoundsAccumulator,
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

export function addPositionsToBounds(
  bounds: PortraitBoundsAccumulator,
  m: Readonly<Mat2d>,
  positions: Float32Array,
): void {
  for (let i = 0; i < positions.length; i += 2) {
    addPointToBounds(bounds, m, positions[i]!, positions[i + 1]!);
  }
}

export function expandBoundsWithOutline(
  bounds: PortraitBoundsAccumulator,
  m: Readonly<Mat2d>,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  padOutline: number,
): void {
  const spriteWorld = createBoundsAccumulator();
  addRectToBounds(spriteWorld, m, x0, y0, x1, y1);
  if (spriteWorld.minX - padOutline < bounds.minX) bounds.minX = spriteWorld.minX - padOutline;
  if (spriteWorld.minY - padOutline < bounds.minY) bounds.minY = spriteWorld.minY - padOutline;
  if (spriteWorld.maxX + padOutline > bounds.maxX) bounds.maxX = spriteWorld.maxX + padOutline;
  if (spriteWorld.maxY + padOutline > bounds.maxY) bounds.maxY = spriteWorld.maxY + padOutline;
}

export function hasValidBounds(bounds: PortraitBoundsAccumulator): boolean {
  return (
    Number.isFinite(bounds.minX) &&
    Number.isFinite(bounds.minY) &&
    bounds.maxX > bounds.minX &&
    bounds.maxY > bounds.minY
  );
}

export function boundsToRect(bounds: PortraitBoundsAccumulator): Rect {
  return {
    x: bounds.minX,
    y: bounds.minY,
    width: bounds.maxX - bounds.minX,
    height: bounds.maxY - bounds.minY,
  };
}

export function resolveSpriteLocalBounds(
  origW: number,
  origH: number,
  anchorX: number,
  anchorY: number,
  trim:
    | { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    | undefined,
  opaque: PrefabPortraitOpaqueBounds | undefined,
):
  | { readonly empty: true }
  | {
      readonly empty: false;
      readonly x0: number;
      readonly y0: number;
      readonly x1: number;
      readonly y1: number;
    } {
  if (opaque) {
    if (opaque.empty || opaque.width <= 0 || opaque.height <= 0) {
      return { empty: true };
    }
    const x0 = opaque.x - anchorX * origW;
    const y0 = opaque.y - anchorY * origH;
    return { empty: false, x0, y0, x1: x0 + opaque.width, y1: y0 + opaque.height };
  }
  if (trim) {
    const x0 = trim.x - anchorX * origW;
    const y0 = trim.y - anchorY * origH;
    return { empty: false, x0, y0, x1: x0 + trim.width, y1: y0 + trim.height };
  }
  const x0 = -anchorX * origW;
  const y0 = -anchorY * origH;
  return { empty: false, x0, y0, x1: x0 + origW, y1: y0 + origH };
}

export function validatePortraitPadding(
  padding: number | PortraitPadding | undefined,
  file: string,
  backendTag = "render",
): ResolvedPortraitPadding {
  if (padding === undefined) return { top: 0, right: 0, bottom: 0, left: 0 };
  if (typeof padding === "number") {
    if (!Number.isFinite(padding) || padding < 0) {
      throw new Error(
        `[${backendTag}] renderPrefabPortrait(${file}): padding must be finite and >= 0 (got ${String(padding)})`,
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
        `[${backendTag}] renderPrefabPortrait(${file}): padding.${edge} must be finite and >= 0 (got ${String(val)})`,
      );
    }
  }
  return { top, right, bottom, left };
}

export function normalizePortraitOptions(
  options: PrefabPortraitOptions,
  defaults: {
    readonly backendTag?: string;
    readonly defaultScaleMode?: PortraitScaleMode;
    readonly opaqueBounds?: (handle: number) => PrefabPortraitOpaqueBounds | undefined;
  } = {},
): NormalizedPortraitOptions {
  const backendTag = defaults.backendTag ?? "render";
  const { prefab } = options;
  if (
    !prefab ||
    typeof prefab !== "object" ||
    typeof prefab.file !== "string" ||
    !Array.isArray(prefab.entities)
  ) {
    throw new Error(`[${backendTag}] renderPrefabPortrait: invalid CompiledPrefab descriptor`);
  }
  if (!Number.isInteger(prefab.root) || prefab.root < 0 || prefab.root >= prefab.entities.length) {
    throw new Error(
      `[${backendTag}] renderPrefabPortrait(${prefab.file}): invalid root entity index ${String(prefab.root)}`,
    );
  }
  const targetPrefab = options.partId !== undefined ? prefabPart(prefab, options.partId) : prefab;
  if (options.overrides !== undefined) {
    if (typeof options.overrides !== "object" || options.overrides === null) {
      throw new Error(
        `[${backendTag}] renderPrefabPortrait(${targetPrefab.file}): overrides must be a plain object`,
      );
    }
    checkPrefabPortraitOverrides(
      targetPrefab,
      options.overrides as Readonly<Record<string, Readonly<Record<string, unknown>>>>,
      backendTag,
    );
  }

  const { width, height } = options;
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new Error(
      `[${backendTag}] renderPrefabPortrait(${targetPrefab.file}): width and height must be positive finite numbers (got ${String(width)}x${String(height)})`,
    );
  }

  const pixelRatio = options.pixelRatio ?? 1;
  if (!Number.isFinite(pixelRatio) || pixelRatio <= 0) {
    throw new Error(
      `[${backendTag}] renderPrefabPortrait(${targetPrefab.file}): pixelRatio must be positive and finite (got ${String(pixelRatio)})`,
    );
  }

  const fit = options.fit ?? "contain";
  if (fit !== "contain" && fit !== "cover") {
    throw new Error(
      `[${backendTag}] renderPrefabPortrait(${targetPrefab.file}): fit must be "contain" or "cover" (got ${String(fit)})`,
    );
  }

  const padding = validatePortraitPadding(options.padding, targetPrefab.file, backendTag);
  const innerW = width - padding.left - padding.right;
  const innerH = height - padding.top - padding.bottom;
  if (!(innerW > 0 && innerH > 0)) {
    throw new Error(
      `[${backendTag}] renderPrefabPortrait(${targetPrefab.file}): padding leaves non-positive inner viewport (${innerW}x${innerH})`,
    );
  }

  const background = options.background;
  const backgroundAlpha = background === undefined ? 0 : (options.backgroundAlpha ?? 1);
  if (!Number.isFinite(backgroundAlpha) || backgroundAlpha < 0 || backgroundAlpha > 1) {
    throw new Error(
      `[${backendTag}] renderPrefabPortrait(${targetPrefab.file}): backgroundAlpha must be within [0, 1] (got ${String(backgroundAlpha)})`,
    );
  }

  let outline: NormalizedPortraitOptions["outline"];
  if (options.outline) {
    const ow = options.outline.width;
    const oa = options.outline.alpha ?? 1;
    if (!Number.isFinite(ow) || ow < 0) {
      throw new Error(
        `[${backendTag}] renderPrefabPortrait(${targetPrefab.file}): outline.width must be finite and >= 0 (got ${String(ow)})`,
      );
    }
    if (!Number.isFinite(oa) || oa < 0 || oa > 1) {
      throw new Error(
        `[${backendTag}] renderPrefabPortrait(${targetPrefab.file}): outline.alpha must be within [0, 1] (got ${String(oa)})`,
      );
    }
    if (ow > 0 && oa > 0) {
      outline = { color: options.outline.color >>> 0, width: ow, alpha: oa };
    }
  }

  const scaleMode = options.scaleMode ?? defaults.defaultScaleMode ?? "linear";
  if (scaleMode !== "linear" && scaleMode !== "nearest") {
    throw new Error(
      `[${backendTag}] renderPrefabPortrait(${targetPrefab.file}): scaleMode must be "linear" or "nearest" (got ${String(scaleMode)})`,
    );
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
    scaleMode,
    allowEmpty: Boolean(options.allowEmpty),
    opaqueBounds: options.opaqueBounds ?? defaults.opaqueBounds,
  };
}

export function canonicalPortraitValue(
  value: unknown,
  backendTag = "render",
  seen = new WeakSet<object>(),
): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const kind = typeof value;
  if (kind === "number" || kind === "boolean") return String(value);
  if (kind === "string") return JSON.stringify(value);
  if (kind !== "object") return String(value);
  const obj = value as object;
  if (seen.has(obj)) throw new Error(`[${backendTag}] cyclic overrides in PrefabPortraitOptions`);
  seen.add(obj);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((v) => canonicalPortraitValue(v, backendTag, seen)).join(",")}]`;
    }
    if (ArrayBuffer.isView(value)) {
      return `typed[${Array.from(value as unknown as ArrayLike<number>).join(",")}]`;
    }
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    const parts: string[] = [];
    for (const k of keys) {
      if (rec[k] !== undefined) {
        parts.push(`${JSON.stringify(k)}:${canonicalPortraitValue(rec[k], backendTag, seen)}`);
      }
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

export function buildPrefabEntitySnapshotKey(
  prefab: CompiledPrefab,
  backendTag = "render",
): string {
  return JSON.stringify(
    prefab.entities.map((entity) => [
      entity.id,
      entity.parent,
      entity.blueprint.entries.map((entry) =>
        entry.kind === "tag"
          ? entry.def.name
          : [entry.def.name, canonicalPortraitValue(entry.init ?? {}, backendTag)],
      ),
      entity.references.map((r) => [r.def.name, canonicalPortraitValue(r.fields, backendTag)]),
      entity.relations.map((r) => [r.def.name, r.target]),
    ]),
  );
}

export function canonicalPortraitOverrides(
  overrides: PrefabOverrides | undefined,
  backendTag = "render",
): string {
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
          fieldEntries.push(`${JSON.stringify(fname)}:${canonicalPortraitValue(val, backendTag)}`);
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

export interface PortraitTextureSignatureInfo {
  readonly id: string | number;
  readonly width: number;
  readonly height: number;
  readonly subrect?: string;
}

export interface PortraitAssetSignatureDeps {
  readonly backendTag: string;
  readonly spriteDef: AnyDataComponentDef;
  readonly shapeDefs: readonly AnyDataComponentDef[];
  readonly resolveTexture: (handle: number) => PortraitTextureSignatureInfo | undefined;
  readonly textureVersion?: (handle: number) => number;
  readonly textureSize?: (handle: number) => TextureSize | undefined;
  readonly resolveShader?: (handle: number) => ShaderDef | undefined;
  readonly opaqueBounds?: (handle: number) => PrefabPortraitOpaqueBounds | undefined;
}

export function buildPortraitAssetSignature(
  prefab: CompiledPrefab,
  overrides: PrefabOverrides | undefined,
  deps: PortraitAssetSignatureDeps,
): string {
  const parts: string[] = [];
  const touchTexture = (entityId: string, handle: number, includeOpaque = false) => {
    if (handle === 0) return;
    const tex = deps.resolveTexture(handle);
    if (!tex) {
      throw new PrefabPortraitNotReadyError(
        prefab.file,
        entityId,
        "texture",
        handle,
        deps.backendTag,
      );
    }
    const ver = deps.textureVersion?.(handle) ?? 0;
    const size = isCanvasTextureHandle(handle) ? deps.textureSize?.(handle) : undefined;
    const ob = includeOpaque ? deps.opaqueBounds?.(handle) : undefined;
    const obKey = ob ? `ob:${ob.x},${ob.y},${ob.width},${ob.height},${ob.empty ? 1 : 0}` : "";
    const subKey = tex.subrect ? `:${tex.subrect}` : "";
    parts.push(
      `t:${handle}:${tex.id}:${ver}:${size?.width ?? tex.width}x${size?.height ?? tex.height}${subKey}:${obKey}`,
    );
  };
  const touchShader = (entityId: string, handle: number) => {
    if (handle === 0) return;
    const def = deps.resolveShader?.(handle);
    if (!def) {
      throw new PrefabPortraitNotReadyError(
        prefab.file,
        entityId,
        "shader",
        handle,
        deps.backendTag,
      );
    }
    parts.push(`s:${handle}:${def.name}`);
  };

  for (const entity of prefab.entities) {
    const ov = overrides?.[entity.id] as
      Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined;
    const sprite = readPrefabComponent(entity, deps.spriteDef, ov);
    if (
      sprite &&
      sprite["visible"] &&
      Number(sprite["alpha"]) > 0 &&
      Number(sprite["texture"]) !== 0
    ) {
      touchTexture(entity.id, Number(sprite["texture"]), true);
      const mat = readPrefabComponent(entity, Material, ov);
      if (mat) {
        touchShader(entity.id, Number(mat["shader"]));
        if (Number(mat["shader"]) !== 0 && Number(mat["map"]) !== 0) {
          touchTexture(entity.id, Number(mat["map"]));
        }
      }
    }
    for (const def of deps.shapeDefs) {
      const shape = readPrefabComponent(entity, def, ov);
      if (shape && shape["visible"] && Number(shape["alpha"]) > 0) {
        touchTexture(entity.id, Number(shape["texture"]));
      }
    }
  }
  return JSON.stringify(parts);
}

export function buildPortraitCacheKey(
  norm: NormalizedPortraitOptions,
  options: PrefabPortraitOptions,
  assetSig: string,
  backendTag = "render",
): string {
  const { targetPrefab } = norm;
  return JSON.stringify([
    targetPrefab.file,
    options.partId ?? "",
    targetPrefab.root,
    buildPrefabEntitySnapshotKey(targetPrefab, backendTag),
    canonicalPortraitOverrides(options.overrides, backendTag),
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

export function readPortraitMaterialParams(
  rawParams: ReadonlyFixedArrayView<number>,
  def: ShaderDef,
): Float32Array {
  const needed = shaderParamSize(def);
  const out = new Float32Array(Math.max(16, needed));
  const limit = Math.min(rawParams.length, out.length);
  for (let i = 0; i < limit; i++) out[i] = rawParams.get(i);
  return out;
}

export function sortPortraitDrawItems<T extends PortraitSortableItem>(
  items: T[],
  layers?: Layers,
): void {
  const layerDefs = layers?.defs;
  items.sort((a, b) => {
    if (a.layer !== b.layer) return a.layer - b.layer;
    if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex;
    if (layerDefs?.[a.layer]?.sort === "y" && a.sortY !== b.sortY) return a.sortY - b.sortY;
    if (a.entityIndex !== b.entityIndex) return a.entityIndex - b.entityIndex;
    return a.part - b.part;
  });
}

export function computePortraitFraming(
  norm: NormalizedPortraitOptions,
  contentBounds: Rect,
): PortraitFraming {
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

export interface PortraitCacheEntryBase {
  readonly handle: number;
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
  rendered: boolean;
  version: number;
  refCount: number;
  invalidated: boolean;
}

/**
 * Shared ref-counted LRU cache core for offscreen prefab portraits across render backends.
 * Defaults `maxUnusedEntries` to `0` per `system-rendering-shaders/spec.md` so unreferenced
 * render targets are destroyed immediately on final `release()` unless LRU retention is opted in.
 */
export class PrefabPortraitCacheCore<TEntry extends PortraitCacheEntryBase> {
  readonly entriesByKey = new Map<string, TEntry>();
  readonly entriesByHandle = new Map<number, TEntry>();
  private readonly unusedOrder: string[] = [];
  private nextHandle = -1;
  private disposed = false;

  constructor(
    private readonly hooks: {
      readonly maxUnusedEntries: () => number;
      readonly isDisposed?: () => boolean;
      readonly destroyResources: (entry: TEntry) => void;
    },
  ) {}

  get isDisposed(): boolean {
    return this.disposed || this.hooks.isDisposed?.() === true;
  }

  allocHandle(): number {
    return this.nextHandle--;
  }

  has(key: string): boolean {
    return this.entriesByKey.has(key);
  }

  lookupByKey(key: string): TEntry | undefined {
    const entry = this.entriesByKey.get(key);
    return entry && !entry.invalidated ? entry : undefined;
  }

  lookupByHandle(handle: number): TEntry | undefined {
    const entry = this.entriesByHandle.get(handle);
    return entry && !entry.invalidated ? entry : undefined;
  }

  insert(entry: TEntry): void {
    this.entriesByKey.set(entry.key, entry);
    this.entriesByHandle.set(entry.handle, entry);
  }

  textureSize(handle: number): TextureSize | undefined {
    const entry = this.lookupByHandle(handle);
    return entry ? { width: entry.width, height: entry.height } : undefined;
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

  markActive(entry: TEntry): void {
    const idx = this.unusedOrder.indexOf(entry.key);
    if (idx >= 0) this.unusedOrder.splice(idx, 1);
  }

  retain(entry: TEntry): { readonly release: () => void; readonly getRefCount: () => number } {
    this.markActive(entry);
    entry.refCount++;
    let released = false;
    return {
      getRefCount: () => (entry.invalidated ? 0 : entry.refCount),
      release: () => {
        if (released) return;
        released = true;
        if (entry.invalidated) return;
        if (entry.refCount > 0) entry.refCount--;
        if (entry.refCount === 0) {
          const maxUnused = this.hooks.maxUnusedEntries();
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
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
  }

  destroyEntry(entry: TEntry): void {
    if (entry.invalidated) return;
    entry.invalidated = true;
    entry.refCount = 0;
    this.entriesByKey.delete(entry.key);
    this.entriesByHandle.delete(entry.handle);
    const idx = this.unusedOrder.indexOf(entry.key);
    if (idx >= 0) this.unusedOrder.splice(idx, 1);
    this.hooks.destroyResources(entry);
  }
}

export interface PrefabPortraitCacheLike<
  THandle extends PrefabPortraitSourceResult = PrefabPortraitSourceResult,
> {
  acquire<TShape = PrefabShape>(options: PrefabPortraitOptions<TShape>): THandle;
  getAssetStatus(handle: number): AssetStatus | undefined;
}

export interface PrefabPortraitRenderLike<
  TCache extends PrefabPortraitCacheLike = PrefabPortraitCacheLike,
  THandle extends PrefabPortraitSourceResult = PrefabPortraitSourceResult,
> {
  acquirePrefabPortrait<TShape = PrefabShape>(options: PrefabPortraitOptions<TShape>): THandle;
  readonly prefabPortraitCache: TCache;
}

/**
 * Adapts any render backend (`PixiRender`, `NativeRender`, or their portrait cache)
 * into `@takten/ui-kit`'s `PrefabPortraitSource` contract.
 */
export function createPrefabPortraitSource<
  THandle extends PrefabPortraitSourceResult = PrefabPortraitSourceResult,
>(
  target:
    | PrefabPortraitCacheLike<THandle>
    | PrefabPortraitRenderLike<PrefabPortraitCacheLike<THandle>, THandle>,
  assets?: Pick<AssetsApi, "status">,
): PrefabPortraitSourceLike<CompiledPrefab, PrefabOverrides> {
  const isCache = (
    value:
      | PrefabPortraitCacheLike<THandle>
      | PrefabPortraitRenderLike<PrefabPortraitCacheLike<THandle>, THandle>,
  ): value is PrefabPortraitCacheLike<THandle> =>
    typeof (value as PrefabPortraitCacheLike<THandle>).acquire === "function";

  const cache = isCache(target) ? target : target.prefabPortraitCache;
  const acquire = isCache(target)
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
