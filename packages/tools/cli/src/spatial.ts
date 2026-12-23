import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  loadAuthoring,
  PlayedGame,
  type ProjectSnapshot,
  type SnapshotReceipt,
} from "@takten/build";
import type { Affine3D } from "@takten/math";
import {
  Collider2D,
  composeFrame,
  frame,
  inheritedFrames,
  ShapeKind,
  type Frame2D,
} from "@takten/physics2d";
import { colliderShapes } from "@takten/physics2d/authoring";
import { Hulls, InvalidGeometry2D, partCount } from "@takten/physics2d/queries";
import type { DataRoot } from "@takten/commands";
import { project3D, showsLayer, view2D, view3D, worldToScreen } from "@takten/render";
import {
  compareKeys,
  componentFieldValue,
  fixedArrayEntries,
  isObject,
  own,
  resolveDocument,
  type ComponentRegistry,
  type DocumentSet,
} from "@takten/scene";
import type { Project, ToolHost } from "@takten/tools-host";
import { Effect } from "effect";

import { frustumIntersects, spatialPoses, unionBounds3D, type SpatialPose } from "./spatial3d";
import { withSession } from "./editing";
import { openSnapshot, runReceipt, type SnapshotSelection } from "./snapshot";

export interface WorldRect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly width: number;
  readonly height: number;
}

export interface SpatialMatrix {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly tx: number;
  readonly ty: number;
}

export interface SpatialPageOptions {
  readonly limit?: number;
  readonly cursor?: string;
  readonly fields?: readonly string[];
  readonly format?: "json" | "csv";
}

export interface SceneBoundsQuery extends SpatialPageOptions {
  readonly scene?: string;
  readonly ids?: readonly string[];
  readonly layer?: string;
  readonly components?: readonly string[];
  readonly within?: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  };
}

export interface CameraVisibleQuery extends SpatialPageOptions {
  readonly scene?: string;
  readonly camera?: string;
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
  readonly includeInvisible?: boolean;
}

export interface UiLayoutTreeQuery extends SpatialPageOptions {
  readonly scene?: string;
  readonly root?: string;
  readonly layer?: string;
  readonly includeAll?: boolean;
  readonly maxDepth?: number;
}

export interface PhysicsOverlapsQuery extends SpatialPageOptions {
  readonly scene?: string;
  readonly entity?: string;
  readonly region?: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  };
  readonly mode?: "colliders" | "bounds";
  readonly respectMasks?: boolean;
  readonly includeSensors?: boolean;
}

interface NormalizedEntity {
  readonly pose?: Affine3D;
  readonly world?: "game" | "presentation";
  readonly id: string;
  readonly parent: string | null;
  readonly components: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly colliderFrame: Frame2D | undefined;
  readonly worldX: number;
  readonly worldY: number;
  readonly layer: string | null;
  readonly layerIndex: number;
  readonly visible: boolean;
  readonly bounds: WorldRect;
  readonly boundsSource: string;
}

export interface RuntimeUiTreeNode {
  readonly id: number;
  readonly name: string;
  readonly rect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly clipMode: string;
  readonly canvasGroup: boolean;
  readonly focusable: boolean;
  readonly focused: boolean;
  readonly hit: string;
  readonly text?: string;
  readonly role?: string;
  readonly label?: string;
  readonly value?: string;
  readonly disabled?: true;
  readonly debugSource?: { readonly file: string; readonly line: number; readonly column: number };
  readonly children: readonly RuntimeUiTreeNode[];
}

interface SpatialContext {
  readonly snapshot?: SnapshotReceipt;
  readonly scene: string;
  readonly source: "scene" | "run";
  readonly viewSize: { readonly width: number; readonly height: number };
  readonly registry: ComponentRegistry | null;
  readonly layerNames: readonly string[];
  readonly entities: readonly NormalizedEntity[];
  readonly byId: ReadonlyMap<string, NormalizedEntity>;
  readonly spatial: ReadonlyMap<string, SpatialPose>;
  readonly defaultCamera?: string;
  readonly spatialCameras?: Awaited<ReturnType<PlayedGame["entities"]>>["spatialCameras"];
  readonly surface?: Awaited<ReturnType<PlayedGame["pick"]>>;
  readonly uiTree?: RuntimeUiTreeNode | null;
}

const MAX_UI_TEXT_CHARS = 256;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const DEFAULT_VIEW_SIZE = { width: 1280, height: 720 };

const VISUAL_COMPONENTS = new Set([
  "Sprite",
  "NineSlice",
  "TilingSprite",
  "Primitive2D",
  "Polygon2D",
  "Line2D",
  "Mesh2D",
  "InstancedMesh2D",
  "Text2D",
  "TileLayer",
]);

const LAYER_HOLDING_COMPONENTS = [
  "Sprite",
  "Primitive2D",
  "Polygon2D",
  "Line2D",
  "Mesh2D",
  "InstancedMesh2D",
  "Text2D",
  "TileLayer",
  "Primitive3D",
  "Model3D",
  "Billboard3D",
  "Light3D",
] as const;

const UI_LAYER_NAMES = new Set(["ui", "hud", "overlay"]);

function roundMetric(value: number): number {
  if (!Number.isFinite(value)) return value;
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return rounded === 0 ? 0 : rounded;
}

function matrixFromTrs(
  x: number,
  y: number,
  rotation: number,
  scaleX: number,
  scaleY: number,
): SpatialMatrix {
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return {
    a: cos * scaleX,
    b: sin * scaleX,
    c: -sin * scaleY,
    d: cos * scaleY,
    tx: x,
    ty: y,
  };
}

function multiplyMatrix(p: SpatialMatrix, c: SpatialMatrix): SpatialMatrix {
  return {
    a: p.a * c.a + p.c * c.b,
    b: p.b * c.a + p.d * c.b,
    c: p.a * c.c + p.c * c.d,
    d: p.b * c.c + p.d * c.d,
    tx: p.a * c.tx + p.c * c.ty + p.tx,
    ty: p.b * c.tx + p.d * c.ty + p.ty,
  };
}

function transformPoint(m: SpatialMatrix, x: number, y: number): { x: number; y: number } {
  return {
    x: m.a * x + m.c * y + m.tx,
    y: m.b * x + m.d * y + m.ty,
  };
}

function finiteNum(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

function numField(
  comp: Readonly<Record<string, unknown>> | undefined,
  registry: ComponentRegistry | null,
  compName: string,
  fieldName: string,
  fallback: number,
): number {
  const raw = comp?.[fieldName];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const def = registry?.get(compName)?.fields.get(fieldName);
  if (def && (def.kind === "number" || def.kind === "integer") && Number.isFinite(def.default)) {
    return def.default;
  }
  return fallback;
}

function boolField(
  comp: Readonly<Record<string, unknown>> | undefined,
  registry: ComponentRegistry | null,
  compName: string,
  fieldName: string,
  fallback: boolean,
): boolean {
  const raw = comp?.[fieldName];
  if (typeof raw === "boolean") return raw;
  const def = registry?.get(compName)?.fields.get(fieldName);
  if (def && def.kind === "boolean") return def.default;
  return fallback;
}

function resolveLayerNames(registry: ComponentRegistry | null): string[] {
  if (!registry) return [];
  for (const name of LAYER_HOLDING_COMPONENTS) {
    const field = registry.get(name)?.fields.get("layer");
    if (field?.kind === "enum") {
      return Object.entries(field.values)
        .sort((a, b) => a[1] - b[1])
        .map(([key]) => key);
    }
  }
  return [];
}

function resolveLayer(
  components: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  registry: ComponentRegistry | null,
  layerNames: readonly string[],
): { readonly layer: string | null; readonly layerIndex: number } {
  for (const compName of LAYER_HOLDING_COMPONENTS) {
    const comp = own(components, compName);
    if (!comp) continue;
    const raw = comp.layer;
    if (typeof raw === "number" && Number.isInteger(raw)) {
      return { layer: layerNames[raw] ?? String(raw), layerIndex: raw };
    }
    if (typeof raw === "string" && raw !== "") {
      const enumValues = registry?.get(compName)?.fields.get("layer");
      const index =
        enumValues?.kind === "enum" && Object.hasOwn(enumValues.values, raw)
          ? enumValues.values[raw]!
          : layerNames.indexOf(raw);
      return { layer: raw, layerIndex: index >= 0 ? index : 0 };
    }
    const def = registry?.get(compName)?.fields.get("layer");
    if (def?.kind === "enum") {
      const idx = Object.hasOwn(def.values, def.default) ? def.values[def.default]! : 0;
      return { layer: layerNames[idx] ?? (def.default || null), layerIndex: idx };
    }
    return { layer: layerNames[0] ?? "0", layerIndex: 0 };
  }
  return { layer: null, layerIndex: 0 };
}

function resolveFlagsMask(
  raw: unknown,
  registry: ComponentRegistry | null,
  compName: string,
  fieldName: string,
  fallbackMask: number,
): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw >>> 0;
  const def = registry?.get(compName)?.fields.get(fieldName);
  if (typeof raw === "string" && def?.kind === "flags") {
    let mask = 0;
    for (const token of raw.split(" ")) {
      if (token !== "" && Object.hasOwn(def.values, token)) {
        mask = (mask | (1 << def.values[token]!)) >>> 0;
      }
    }
    return mask;
  }
  if (raw === undefined && def?.kind === "flags") {
    if (def.default === "") return fallbackMask;
    return resolveFlagsMask(def.default, registry, compName, fieldName, fallbackMask);
  }
  return fallbackMask;
}

function resolveSingleBitLayer(
  raw: unknown,
  registry: ComponentRegistry | null,
  compName: string,
  fieldName: string,
): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw >>> 0;
  return resolveFlagsMask(raw, registry, compName, fieldName, 1);
}

/** Reads pixel dimensions from PNG/GIF/JPEG/WebP headers without spawning external tools. */
function readImageDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length >= 24) {
    // PNG
    if (
      bytes[0] === 137 &&
      bytes[1] === 80 &&
      bytes[2] === 78 &&
      bytes[3] === 71 &&
      bytes[12] === 73 &&
      bytes[13] === 72 &&
      bytes[14] === 68 &&
      bytes[15] === 82
    ) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
    }
    // GIF
    if (bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    }
  }
  // JPEG SOF0/SOF2
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 2;
    while (offset + 8 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1]!;
      const len = view.getUint16(offset + 2, false);
      if (marker === 0xc0 || marker === 0xc2) {
        return {
          height: view.getUint16(offset + 5, false),
          width: view.getUint16(offset + 7, false),
        };
      }
      if (len < 2) break;
      offset += 2 + len;
    }
  }
  return undefined;
}

function worldRect(minX: number, minY: number, maxX: number, maxY: number): WorldRect {
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

/** Keep the bounds used for filtering and intersection at full precision. */
function displayRect(rect: WorldRect): WorldRect {
  return {
    minX: roundMetric(rect.minX),
    minY: roundMetric(rect.minY),
    maxX: roundMetric(rect.maxX),
    maxY: roundMetric(rect.maxY),
    width: roundMetric(rect.width),
    height: roundMetric(rect.height),
  };
}

function rectFromLocalBox(
  m: SpatialMatrix,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): WorldRect {
  const c0 = transformPoint(m, minX, minY);
  const c1 = transformPoint(m, maxX, minY);
  const c2 = transformPoint(m, maxX, maxY);
  const c3 = transformPoint(m, minX, maxY);
  const xs = [c0.x, c1.x, c2.x, c3.x];
  const ys = [c0.y, c1.y, c2.y, c3.y];
  return worldRect(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
}

function pointRect(x: number, y: number): WorldRect {
  return worldRect(x, y, x, y);
}

/** Live components carry the entire storage array. Documents carry only authored slots. */
function pointCoordinates(
  comp: Readonly<Record<string, unknown>>,
  name: "Collider2D" | "Polygon2D" | "Line2D",
  registry: ComponentRegistry | null,
): number[] {
  const field = name === "Collider2D" ? "vertices" : "points";
  const count = name === "Collider2D" ? "vertexCount" : "pointCount";
  const raw = comp[field];
  if (Array.isArray(raw)) return raw.slice(0, 2 * Number(comp[count]));
  if (!isObject(raw)) return [];
  const type = registry?.get(name);
  const list = type?.fields.get(field);
  if (!type || list?.kind !== "list")
    throw new Error(`[query] missing ${name}.${field} definition`);
  const length = 2 * Number(componentFieldValue(type, { [field]: raw }, count));
  const entries = fixedArrayEntries(list, raw, length);
  if (typeof entries === "string") throw new Error(`[query] ${name}.${field}: ${entries}`);
  // All three components store point coordinates in Float32 arrays in the ECS.
  return entries.map(([, value]) => Math.fround(Number(value)));
}

function readPointsBounds(
  comp: Readonly<Record<string, unknown>>,
  name: "Polygon2D" | "Line2D",
  registry: ComponentRegistry | null,
  pad = 0,
) {
  const points = pointCoordinates(comp, name, registry);
  if (points.length === 0) return null;
  const xs = points.filter((_, i) => i % 2 === 0);
  const ys = points.filter((_, i) => i % 2 === 1);
  return {
    minX: Math.min(...xs) - pad,
    minY: Math.min(...ys) - pad,
    maxX: Math.max(...xs) + pad,
    maxY: Math.max(...ys) + pad,
  };
}

/** Render matrices lose rotations at zero scale and can skew under non-uniform parents.
 * Physics composes the authored transforms and only scales the position of each child. */
function colliderFrames<
  Id extends string | number,
  T extends { readonly components: Readonly<Record<string, unknown>> },
>(entities: ReadonlyMap<Id, T>, parentOf: (entity: T) => Id | null | undefined) {
  const cache = new Map<Id, Frame2D>();
  const visiting = new Set<Id>();
  const identity = frame();
  const resolve = (id: Id): Frame2D => {
    const cached = cache.get(id);
    if (cached) return cached;
    const entity = entities.get(id);
    const local = entity?.components.Transform2D;
    if (!entity || !isObject(local)) return identity;
    if (visiting.has(id))
      throw new Error(`[query] entity "${id}" has a cycle in its physics hierarchy`);
    visiting.add(id);
    const above = parentOf(entity);
    const parent = above == null ? identity : resolve(above);
    const inherit = entity.components.Inherit2D;
    let place: Readonly<Frame2D> = parent;
    let turn: Readonly<Frame2D> = parent;
    if (isObject(inherit)) {
      let base = identity;
      if (inherit.within) {
        let ancestor = above;
        while (ancestor != null && ancestor !== inherit.within) {
          const node = entities.get(ancestor);
          ancestor = node?.components.Transform2D ? parentOf(node) : null;
        }
        if (ancestor == null)
          throw new Error(`[query] entity "${id}" has invalid Inherit2D.within ${inherit.within}`);
        base = resolve(ancestor);
      }
      ({ place, turn } = inheritedFrames(parent, base, {
        position: inherit.position !== false,
        rotation: inherit.rotation !== false,
        scale: inherit.scale !== false,
      }));
    }
    const result = frame();
    composeFrame(
      result,
      place,
      finiteNum(local.x, 0),
      finiteNum(local.y, 0),
      finiteNum(local.rotation, 0),
      finiteNum(local.scaleX, 1),
      finiteNum(local.scaleY, 1),
      turn,
    );
    visiting.delete(id);
    cache.set(id, result);
    return result;
  };
  return resolve;
}

const colliderKinds = Object.entries(colliderShapes);
// The same tight bounds as Physics2D, including rounded ends and only the solid parts of a chain.
const hull = new Hulls(1);

function colliderWorldGeometry(
  collider: Readonly<Record<string, unknown>>,
  world: Readonly<Frame2D>,
  registry: ComponentRegistry | null,
  entityId: string,
) {
  const defaults = Collider2D.schema;
  const raw = collider.shape ?? defaults.shape.defaultValue;
  const kind = colliderKinds.find(([name, value]) => name === raw || value === raw);
  if (!kind) throw new Error(`[query] entity "${entityId}" has unknown Collider2D.shape ${raw}`);
  const vertices = pointCoordinates(collider, "Collider2D", registry);
  const source = {
    shape: kind[1],
    radius: Number(collider.radius ?? defaults.radius.defaultValue),
    halfHeight: Number(collider.halfHeight ?? defaults.halfHeight.defaultValue),
    halfWidth: Number(collider.halfWidth ?? defaults.halfWidth.defaultValue),
    offsetX: Number(collider.offsetX ?? defaults.offsetX.defaultValue),
    offsetY: Number(collider.offsetY ?? defaults.offsetY.defaultValue),
    vertexCount: vertices.length / 2,
    vertices,
    base: 0,
  };
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  const parts = partCount(source.shape, source.vertexCount);
  try {
    for (let part = 0; part < parts; part++) {
      hull.set(0, source, world.x, world.y, world.rotation, null, part);
      minX = Math.min(minX, hull.minX[0]!);
      minY = Math.min(minY, hull.minY[0]!);
      maxX = Math.max(maxX, hull.maxX[0]!);
      maxY = Math.max(maxY, hull.maxY[0]!);
    }
  } catch (cause) {
    if (!(cause instanceof InvalidGeometry2D)) throw cause;
    throw new Error(`[query] entity "${entityId}" has invalid Collider2D: ${cause.message}`, {
      cause,
    });
  }
  const circle = source.shape === ShapeKind.Circle;
  return {
    shape: kind[0],
    bounds: worldRect(minX, minY, maxX, maxY),
    centerX: circle ? hull.x[0]! : (minX + maxX) / 2,
    centerY: circle ? hull.y[0]! : (minY + maxY) / 2,
    radius: circle ? source.radius : undefined,
  };
}

function tilemapBoundsFor(
  tileLayer: Readonly<Record<string, unknown>>,
  data: DataRoot | undefined,
): { width: number; height: number } | undefined {
  if (!isObject(data)) return undefined;
  const tileW =
    typeof data.tileWidth === "number" && Number.isFinite(data.tileWidth) ? data.tileWidth : 0;
  const tileH =
    typeof data.tileHeight === "number" && Number.isFinite(data.tileHeight) ? data.tileHeight : 0;
  if (!(tileW > 0 && tileH > 0)) return undefined;
  const width = typeof data.width === "number" && Number.isFinite(data.width) ? data.width : 0;
  const height = typeof data.height === "number" && Number.isFinite(data.height) ? data.height : 0;
  if (width > 0 && height > 0) {
    const w = width * tileW;
    const h = height * tileH;
    return Number.isFinite(w) && Number.isFinite(h) ? { width: w, height: h } : undefined;
  }
  const layers = (data as { layers?: unknown }).layers;
  if (Array.isArray(layers)) {
    const index =
      typeof tileLayer.index === "number" &&
      Number.isInteger(tileLayer.index) &&
      tileLayer.index >= 0
        ? tileLayer.index
        : 0;
    const layer = layers[index] as { width?: unknown; height?: unknown } | undefined;
    if (
      layer &&
      typeof layer.width === "number" &&
      typeof layer.height === "number" &&
      Number.isFinite(layer.width) &&
      Number.isFinite(layer.height) &&
      layer.width > 0 &&
      layer.height > 0
    ) {
      const w = layer.width * tileW;
      const h = layer.height * tileH;
      return Number.isFinite(w) && Number.isFinite(h) ? { width: w, height: h } : undefined;
    }
  }
  return undefined;
}

function computeEntityBounds(
  components: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  matrix: SpatialMatrix,
  colliderFrame: Frame2D | undefined,
  registry: ComponentRegistry | null,
  textureSize: { width: number; height: number } | undefined,
  tilemapSize: { width: number; height: number } | undefined,
  entityId: string,
): { readonly bounds: WorldRect; readonly source: string } {
  const sprite = own(components, "Sprite");
  const anchorX = numField(sprite, registry, "Sprite", "anchorX", 0.5);
  const anchorY = numField(sprite, registry, "Sprite", "anchorY", 0.5);

  const nineSlice = own(components, "NineSlice");
  if (nineSlice) {
    const w = numField(nineSlice, registry, "NineSlice", "width", 64);
    const h = numField(nineSlice, registry, "NineSlice", "height", 64);
    return {
      bounds: rectFromLocalBox(
        matrix,
        -anchorX * w,
        -anchorY * h,
        (1 - anchorX) * w,
        (1 - anchorY) * h,
      ),
      source: "NineSlice",
    };
  }

  const tiling = own(components, "TilingSprite");
  if (tiling) {
    const w = numField(tiling, registry, "TilingSprite", "width", 0);
    const h = numField(tiling, registry, "TilingSprite", "height", 0);
    if (w > 0 && h > 0) {
      return {
        bounds: rectFromLocalBox(
          matrix,
          -anchorX * w,
          -anchorY * h,
          (1 - anchorX) * w,
          (1 - anchorY) * h,
        ),
        source: "TilingSprite",
      };
    }
  }

  if (sprite && textureSize) {
    const w = textureSize.width;
    const h = textureSize.height;
    return {
      bounds: rectFromLocalBox(
        matrix,
        -anchorX * w,
        -anchorY * h,
        (1 - anchorX) * w,
        (1 - anchorY) * h,
      ),
      source: "Sprite",
    };
  }

  const primitive = own(components, "Primitive2D");
  if (primitive) {
    const w = numField(primitive, registry, "Primitive2D", "width", 32);
    const h = numField(primitive, registry, "Primitive2D", "height", 32);
    return {
      bounds: rectFromLocalBox(matrix, -w / 2, -h / 2, w / 2, h / 2),
      source: "Primitive2D",
    };
  }

  const polygon = own(components, "Polygon2D");
  if (polygon) {
    const box = readPointsBounds(polygon, "Polygon2D", registry);
    if (box) {
      return {
        bounds: rectFromLocalBox(matrix, box.minX, box.minY, box.maxX, box.maxY),
        source: "Polygon2D",
      };
    }
  }

  const line = own(components, "Line2D");
  if (line) {
    const halfWidth = numField(line, registry, "Line2D", "width", 10) / 2;
    const box = readPointsBounds(line, "Line2D", registry, halfWidth);
    if (box) {
      return {
        bounds: rectFromLocalBox(matrix, box.minX, box.minY, box.maxX, box.maxY),
        source: "Line2D",
      };
    }
  }

  const text2d = own(components, "Text2D");
  if (text2d) {
    const size = numField(text2d, registry, "Text2D", "size", 24);
    const lineHeight = numField(text2d, registry, "Text2D", "lineHeight", 1.25);
    const maxWidth = numField(text2d, registry, "Text2D", "maxWidth", 0);
    const rawText = typeof text2d.text === "string" ? text2d.text : "";
    const w = maxWidth > 0 ? maxWidth : Math.max(size, rawText.length * size * 0.6);
    const h = size * lineHeight;
    const ax = numField(text2d, registry, "Text2D", "anchorX", 0.5);
    const ay = numField(text2d, registry, "Text2D", "anchorY", 0.5);
    return {
      bounds: rectFromLocalBox(matrix, -ax * w, -ay * h, (1 - ax) * w, (1 - ay) * h),
      source: "Text2D",
    };
  }

  const collider = own(components, "Collider2D");
  if (collider && colliderFrame) {
    const geom = colliderWorldGeometry(collider, colliderFrame, registry, entityId);
    return {
      bounds: geom.bounds,
      source: "Collider2D",
    };
  }

  const zone = own(components, "CameraZone");
  if (zone) {
    const w = numField(zone, registry, "CameraZone", "width", 0);
    const h = numField(zone, registry, "CameraZone", "height", 0);
    return { bounds: rectFromLocalBox(matrix, -w / 2, -h / 2, w / 2, h / 2), source: "CameraZone" };
  }

  if (own(components, "TileLayer") && tilemapSize) {
    return {
      bounds: rectFromLocalBox(matrix, 0, 0, tilemapSize.width, tilemapSize.height),
      source: "TileLayer",
    };
  }

  return { bounds: pointRect(matrix.tx, matrix.ty), source: "Transform2D" };
}

function readTextureSizeFromDisk(
  project: Project,
  assetsFolder: string,
  texturePath: string,
  cache: Map<string, { width: number; height: number } | null>,
): { width: number; height: number } | undefined {
  const clean = texturePath.split("#")[0] ?? "";
  if (clean === "") return undefined;
  const cached = cache.get(clean);
  if (cached !== undefined) return cached ?? undefined;
  const fullPath = join(project.root, assetsFolder, clean);
  let size: { width: number; height: number } | null = null;
  if (existsSync(fullPath)) {
    try {
      size = readImageDimensions(readFileSync(fullPath)) ?? null;
    } catch {
      size = null;
    }
  }
  cache.set(clean, size);
  return size ?? undefined;
}

function buildContextFromDocuments(
  project: Project,
  registry: ComponentRegistry,
  documents: DocumentSet,
  data: ReadonlyMap<string, DataRoot>,
  assetsFolder: string,
  sceneFile: string,
): SpatialContext {
  if (!documents.has(sceneFile)) {
    throw new Error(`[query] scene "${sceneFile}" does not exist`);
  }
  const resolved = resolveDocument(documents, registry, sceneFile);
  const layerNames = resolveLayerNames(registry);
  const textureCache = new Map<string, { width: number; height: number } | null>();
  const physicsFrame = colliderFrames(resolved.entities, (entity) => entity.parent);
  const worldMatrices = new Map<string, SpatialMatrix>();
  const visiting = new Set<string>();

  const matrixOf = (id: string): SpatialMatrix => {
    const cached = worldMatrices.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return matrixFromTrs(0, 0, 0, 1, 1);
    visiting.add(id);
    const ent = resolved.entities.get(id);
    const t = ent ? own(ent.components, "Transform2D") : undefined;
    const local = matrixFromTrs(
      numField(t, registry, "Transform2D", "x", 0),
      numField(t, registry, "Transform2D", "y", 0),
      numField(t, registry, "Transform2D", "rotation", 0),
      numField(t, registry, "Transform2D", "scaleX", 1),
      numField(t, registry, "Transform2D", "scaleY", 1),
    );
    const result =
      ent?.parent && resolved.entities.has(ent.parent) && t
        ? multiplyMatrix(matrixOf(ent.parent), local)
        : local;
    visiting.delete(id);
    worldMatrices.set(id, result);
    return result;
  };

  const entities: NormalizedEntity[] = [];
  const byId = new Map<string, NormalizedEntity>();

  for (const id of [...resolved.entities.keys()].sort(compareKeys)) {
    const ent = resolved.entities.get(id)!;
    const components = ent.components as Readonly<
      Record<string, Readonly<Record<string, unknown>>>
    >;
    const matrix = matrixOf(id);
    const sprite = own(components, "Sprite");
    const texturePath = sprite && typeof sprite.texture === "string" ? sprite.texture : "";
    const textureSize =
      texturePath !== ""
        ? readTextureSizeFromDisk(project, assetsFolder, texturePath, textureCache)
        : undefined;
    const tileLayer = own(components, "TileLayer");
    const mapPath = tileLayer && typeof tileLayer.map === "string" ? tileLayer.map : "";
    const mapAssetKey =
      mapPath !== "" ? (assetsFolder ? `${assetsFolder}/${mapPath}` : mapPath) : "";
    const tilemapSize = tileLayer ? tilemapBoundsFor(tileLayer, data.get(mapAssetKey)) : undefined;
    const colliderFrame = own(components, "Collider2D") ? physicsFrame(id) : undefined;
    const { bounds, source } = computeEntityBounds(
      components,
      matrix,
      colliderFrame,
      registry,
      textureSize,
      tilemapSize,
      id,
    );
    const { layer, layerIndex } = resolveLayer(components, registry, layerNames);
    const visible = LAYER_HOLDING_COMPONENTS.every((name) => {
      const comp = own(components, name);
      return comp === undefined || boolField(comp, registry, name, "visible", true);
    });
    const normalized: NormalizedEntity = {
      id,
      parent: ent.parent,
      components,
      colliderFrame,
      worldX: roundMetric(source === "Collider2D" ? colliderFrame!.x : matrix.tx),
      worldY: roundMetric(source === "Collider2D" ? colliderFrame!.y : matrix.ty),
      layer,
      layerIndex,
      visible,
      bounds,
      boundsSource: source,
    };
    entities.push(normalized);
    byId.set(id, normalized);
  }

  return {
    scene: sceneFile,
    source: "scene",
    viewSize: project.config.viewSize ?? DEFAULT_VIEW_SIZE,
    registry,
    layerNames,
    entities,
    byId,
    spatial: spatialPoses(byId),
  };
}

export async function buildContextFromRun(
  project: Project,
  registry: ComponentRegistry | null,
  run: PlayedGame,
  options: { readonly includeUiTree?: boolean; readonly spatial?: boolean } = {},
): Promise<SpatialContext> {
  const layerNames = resolveLayerNames(registry);
  const start = project.config.startScene;
  const scene = run.state?.scene ?? (typeof start === "string" ? start : start.id);
  const uiTree =
    options.includeUiTree && typeof run.uiTree === "function"
      ? ((await run.uiTree()) as RuntimeUiTreeNode | null)
      : null;
  if (uiTree !== null && uiTree !== undefined) {
    return {
      scene,
      source: "run",
      viewSize: run.size ?? project.config.viewSize ?? DEFAULT_VIEW_SIZE,
      registry,
      layerNames,
      entities: [],
      byId: new Map(),
      spatial: new Map(),
      uiTree,
    };
  }
  // Spatial queries include both Worlds and need the full hierarchy before filtering and paging.
  const limit = options.spatial && registry?.get("Transform3D") ? 4096 : MAX_LIMIT;
  const {
    total,
    entities: raw,
    defaultCamera,
    spatialCameras,
  } = await run.entities({ limit, spatial: options.spatial, precision: "stored" });
  if (total > raw.length) {
    throw new Error(
      `[query] live run has ${total} entities, exceeding the runtime inspection limit of ${raw.length}; cannot inspect without truncation`,
    );
  }
  const byWorld = {
    game: new Map<number, (typeof raw)[number]>(),
    presentation: new Map<number, (typeof raw)[number]>(),
  };
  for (const item of raw) byWorld[item.world ?? "game"].set(item.entity, item);
  const frames = {
    game: colliderFrames(byWorld.game, (entity) => entity.relations?.ChildOf?.[0]),
    presentation: colliderFrames(byWorld.presentation, (entity) => entity.relations?.ChildOf?.[0]),
  };

  const entities: NormalizedEntity[] = [];
  const byId = new Map<string, NormalizedEntity>();
  for (const item of raw) {
    const id = item.id ?? `entity:${item.entity}`;
    const components = item.components as Readonly<
      Record<string, Readonly<Record<string, unknown>>>
    >;
    const globalT = own(components, "GlobalTransform2D");
    const localT = own(components, "Transform2D");
    const matrix: SpatialMatrix = globalT
      ? {
          a: finiteNum(globalT.a, 1),
          b: finiteNum(globalT.b, 0),
          c: finiteNum(globalT.c, 0),
          d: finiteNum(globalT.d, 1),
          tx: finiteNum(globalT.tx, 0),
          ty: finiteNum(globalT.ty, 0),
        }
      : matrixFromTrs(
          finiteNum(localT?.x, 0),
          finiteNum(localT?.y, 0),
          finiteNum(localT?.rotation, 0),
          finiteNum(localT?.scaleX, 1),
          finiteNum(localT?.scaleY, 1),
        );
    const parentSlot = item.relations?.ChildOf?.[0];
    const parentEnt =
      parentSlot !== undefined ? byWorld[item.world ?? "game"].get(parentSlot) : undefined;
    const colliderFrame = own(components, "Collider2D")
      ? frames[item.world ?? "game"](item.entity)
      : undefined;
    const parent = parentEnt ? (parentEnt.id ?? `entity:${parentEnt.entity}`) : null;
    const { bounds, source } = computeEntityBounds(
      components,
      matrix,
      colliderFrame,
      registry,
      undefined,
      undefined,
      id,
    );
    const { layer, layerIndex } = resolveLayer(components, registry, layerNames);
    const visible = LAYER_HOLDING_COMPONENTS.every((name) => {
      const comp = own(components, name);
      return comp === undefined || comp.visible !== false;
    });
    const normalized: NormalizedEntity = {
      id,
      world: item.world,
      pose: item.pose,
      parent,
      components,
      colliderFrame,
      worldX: roundMetric(source === "Collider2D" ? colliderFrame!.x : matrix.tx),
      worldY: roundMetric(source === "Collider2D" ? colliderFrame!.y : matrix.ty),
      layer,
      layerIndex,
      visible,
      bounds,
      boundsSource: source,
    };
    entities.push(normalized);
    byId.set(id, normalized);
  }
  entities.sort((a, b) => compareKeys(a.id, b.id));
  return {
    scene,
    source: "run",
    viewSize: run.size ?? project.config.viewSize ?? DEFAULT_VIEW_SIZE,
    registry,
    layerNames,
    entities,
    byId,
    spatial: spatialPoses(byId),
    defaultCamera,
    spatialCameras,
    uiTree: null,
  };
}

export function loadSpatialContext(
  host: ToolHost,
  options: SnapshotSelection & {
    readonly scene?: string;
    readonly spatial?: boolean;
    readonly camera?: string;
    readonly pickX?: number;
    readonly pickY?: number;
    readonly viewportWidth?: number;
    readonly viewportHeight?: number;
    readonly step?: number;
    readonly seed?: number;
    readonly run?: ProjectSnapshot & { readonly game: PlayedGame };
    readonly includeUiTree?: boolean;
  } = {},
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const view = options.run ?? (yield* openSnapshot(host, options));
      const { receipt } = view;
      if (
        (options.source !== undefined && options.source !== receipt.source) ||
        (options.expectedRevision !== undefined && options.expectedRevision !== receipt.revision)
      ) {
        return yield* Effect.fail(
          new Error(
            "[query] the requested input differs from the run's pinned revision " +
              receipt.revision,
          ),
        );
      }
      const project = yield* view.host.project.current;
      let game = options.run?.game;
      const { step, seed, scene } = options;
      if (step !== undefined) {
        const opened = yield* PlayedGame.open(view.host, {
          ...(project.config.viewSize ?? DEFAULT_VIEW_SIZE),
          seed,
          scene,
        });
        game = opened.game;
        if (step > 0) {
          const state = yield* Effect.tryPromise({
            try: () => opened.game.frames({}, step),
            catch: (error) => error,
          });
          if (state.step !== step) {
            return yield* Effect.fail(
              new Error(`[query] requested step ${step}, reached ${state.step}`),
            );
          }
        }
      }
      const context = game
        ? yield* Effect.tryPromise({
            try: async () => {
              const { registry } = await loadAuthoring(project);
              return buildContextFromRun(project, registry, game, options);
            },
            catch: (error) => error,
          })
        : yield* withSession(
            view.host,
            async ({ client, authoring }) =>
              buildContextFromDocuments(
                project,
                authoring!.registry,
                client.state.documents,
                client.state.data,
                client.state.assetsFolder,
                options.scene ?? client.state.startScene,
              ),
            { source: "disk" },
          );
      const snapshot =
        game && step !== undefined
          ? { ...runReceipt(receipt, "web-dev", seed), launch: game.state.launch }
          : receipt;
      const { pickX, pickY } = options;
      if (pickX === undefined && pickY === undefined) return { ...context, snapshot };
      if (!game || pickX === undefined || pickY === undefined) {
        return yield* Effect.fail(
          new Error("[query] a surface pick requires a live run and both pixel coordinates"),
        );
      }
      if (options.viewportWidth !== undefined || options.viewportHeight !== undefined) {
        return yield* Effect.fail(
          new Error(
            "[query] a surface pick uses the displayed viewport and cannot override its size",
          ),
        );
      }
      const selected = pickCamera(context, options.camera);
      if (selected?.name !== "Camera3D") {
        return yield* Effect.fail(new Error("[query] a surface pick requires a Camera3D"));
      }
      const surface = yield* Effect.tryPromise({
        try: () => game.pick(selected.entity.id, pickX, pickY),
        catch: (error) => error,
      });
      return { ...context, snapshot, surface };
    }),
  );
}

function paginate<T>(
  items: readonly T[],
  limit = DEFAULT_LIMIT,
  cursor?: string,
): {
  readonly total: number;
  readonly limit: number;
  readonly nextCursor: string | null;
  readonly items: readonly T[];
} {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new Error(`[query] limit must be an integer between 1 and ${MAX_LIMIT}, got ${limit}`);
  }
  let offset = 0;
  if (cursor !== undefined) {
    if (!/^\d+$/.test(cursor)) {
      throw new Error(`[query] invalid cursor "${cursor}"`);
    }
    offset = Number(cursor);
  }
  const sliced = items.slice(offset, offset + limit);
  const nextOffset = offset + sliced.length;
  return {
    total: items.length,
    limit,
    nextCursor: nextOffset < items.length ? String(nextOffset) : null,
    items: sliced,
  };
}

const FORBIDDEN_FIELD_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function validateFieldPath(path: string): readonly string[] {
  const parts = path.split(".");
  for (const part of parts) {
    if (part === "" || FORBIDDEN_FIELD_SEGMENTS.has(part)) {
      throw new Error(`[query] invalid field projection path "${path}"`);
    }
  }
  return parts;
}

function getAtPath(obj: unknown, parts: readonly string[]): unknown {
  let at = obj;
  for (const part of parts) {
    if (at === null || typeof at !== "object" || !Object.hasOwn(at, part)) return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

function cloneSafeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(cloneSafeValue);
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_FIELD_SEGMENTS.has(key)) continue;
    Object.defineProperty(copy, key, {
      value: cloneSafeValue((value as Record<string, unknown>)[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

function setAtPath(obj: Record<string, unknown>, parts: readonly string[], value: unknown): void {
  let at = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    const existing = Object.hasOwn(at, key) ? at[key] : undefined;
    if (existing === null || typeof existing !== "object" || Array.isArray(existing)) {
      Object.defineProperty(at, key, {
        value: Object.create(null) as Record<string, unknown>,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    at = at[key] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1]!;
  Object.defineProperty(at, leaf, {
    value: cloneSafeValue(value),
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function projectFields<T extends object>(
  rows: readonly T[],
  fields?: readonly string[],
): readonly Record<string, unknown>[] {
  if (!fields || fields.length === 0) {
    return rows as readonly Record<string, unknown>[];
  }
  const clean = fields.map((f) => f.trim()).filter((f) => f.length > 0);
  if (clean.length === 0) return rows as readonly Record<string, unknown>[];
  const parsedPaths = clean.map((path) => validateFieldPath(path));
  return rows.map((row) => {
    const out = Object.create(null) as Record<string, unknown>;
    for (const parts of parsedPaths) {
      const val = getAtPath(row, parts);
      if (val !== undefined) setAtPath(out, parts, val);
    }
    return out;
  });
}

function flattenRow(
  row: Record<string, unknown>,
  prefix = "",
  out: Record<string, string> = {},
): Record<string, string> {
  for (const key of Object.keys(row)) {
    const value = row[key];
    const fullKey = prefix === "" ? key : `${prefix}.${key}`;
    if (value === undefined) continue;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      flattenRow(value as Record<string, unknown>, fullKey, out);
    } else if (Array.isArray(value)) {
      out[fullKey] = JSON.stringify(value);
    } else {
      out[fullKey] = value === null ? "" : String(value);
    }
  }
  return out;
}

function csvCell(value: string): string {
  if (!/[",\n\r]/.test(value)) return value;
  return `"${value.replaceAll('"', '""')}"`;
}

export function formatRowsCsv(rows: readonly Record<string, unknown>[]): string {
  const flat = rows.map((row) => flattenRow(row));
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const row of flat) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }
  if (columns.length === 0) return "";
  const lines = [columns.map(csvCell).join(",")];
  for (const row of flat) {
    lines.push(columns.map((col) => csvCell(row[col] ?? "")).join(","));
  }
  return `${lines.join("\n")}\n`;
}

function rectsOverlap(
  a: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number },
  b: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number },
): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function unionRects(rects: readonly WorldRect[]): WorldRect | null {
  if (rects.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    if (r.minX < minX) minX = r.minX;
    if (r.minY < minY) minY = r.minY;
    if (r.maxX > maxX) maxX = r.maxX;
    if (r.maxY > maxY) maxY = r.maxY;
  }
  return displayRect(worldRect(minX, minY, maxX, maxY));
}

function assertValidRect(
  rect: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  },
  label: string,
): void {
  if (
    !Number.isFinite(rect.minX) ||
    !Number.isFinite(rect.minY) ||
    !Number.isFinite(rect.maxX) ||
    !Number.isFinite(rect.maxY) ||
    rect.minX > rect.maxX ||
    rect.minY > rect.maxY
  ) {
    throw new Error(
      `[query] invalid ${label} rect: coordinates must be finite with minX <= maxX and minY <= maxY`,
    );
  }
}

export function querySceneBounds(ctx: SpatialContext, query: SceneBoundsQuery) {
  if (query.within) assertValidRect(query.within, "within");
  const idFilter = query.ids ? new Set(query.ids) : null;
  const matched = ctx.entities.filter((e) => {
    if (idFilter && !idFilter.has(e.id)) return false;
    if (
      query.layer !== undefined &&
      e.layer !== query.layer &&
      String(e.layerIndex) !== query.layer
    ) {
      return false;
    }
    if (query.components?.some((c) => !Object.hasOwn(e.components, c))) return false;
    if (query.within) {
      const bounds = ctx.spatial.get(e.id)?.bounds;
      if (bounds === null || !rectsOverlap(bounds ?? e.bounds, query.within)) return false;
    }
    return true;
  });

  const planar = matched.filter((e) => !ctx.spatial.has(e.id));
  const sceneBounds = unionRects(planar.map((e) => e.bounds));
  const boxes = matched.flatMap((e) => ctx.spatial.get(e.id)?.bounds ?? []);
  const rows = matched.map((e) => {
    const pose = ctx.spatial.get(e.id);
    const common = { id: e.id, parent: e.parent, layer: e.layer };
    if (pose) {
      return {
        ...common,
        ...(e.world && { world: e.world }),
        x: pose.matrix.m03,
        y: pose.matrix.m13,
        z: pose.matrix.m23,
        bounds3D: pose.bounds,
        source: pose.source,
      };
    }
    return {
      ...common,
      x: e.worldX,
      y: e.worldY,
      bounds: displayRect(e.bounds),
      source: e.boundsSource,
    };
  });
  const page = paginate(rows, query.limit, query.cursor);
  const projected = projectFields(page.items, query.fields);
  return {
    scene: ctx.scene,
    source: ctx.source,
    snapshot: ctx.snapshot,
    revision: ctx.snapshot?.revision,
    viewSize: ctx.viewSize,
    sceneBounds,
    ...(ctx.spatial.size && { sceneBounds3D: unionBounds3D(boxes) }),
    total: page.total,
    limit: page.limit,
    nextCursor: page.nextCursor,
    entities: projected,
  };
}

function pickCamera(ctx: SpatialContext, cameraId = ctx.defaultCamera) {
  const cameras = ctx.entities.flatMap((entity) => {
    const name = entity.components.Camera3D ? "Camera3D" : "Camera2D";
    const comp = own(entity.components, name);
    if (!comp) return [];
    if (cameraId !== undefined) {
      if (cameraId !== entity.id) return [];
    } else if (
      entity.components.RenderTarget2D ||
      !boolField(comp, ctx.registry, name, "active", true)
    ) {
      return [];
    }
    return [{ entity, comp, name, order: numField(comp, ctx.registry, name, "order", 0) }];
  });
  if (cameraId !== undefined && !cameras.length) {
    throw new Error(
      `[query] camera "${cameraId}" was not found or has no Camera2D or Camera3D component`,
    );
  }
  return cameras.sort((a, b) => a.order - b.order || compareKeys(a.entity.id, b.entity.id))[0];
}

function spatialVisibility(
  ctx: SpatialContext,
  camera: NormalizedEntity,
  viewport: { x: number; y: number; width: number; height: number },
  sample: NonNullable<SpatialContext["spatialCameras"]>[number]["view"] | undefined,
  includeInvisible?: boolean,
) {
  const pose = ctx.spatial.get(camera.id);
  if (!pose) throw new Error(`[query] camera "${camera.id}" needs Transform3D`);
  const cam = camera.components.Camera3D!;
  const number = (key: string, fallback: number) =>
    numField(cam, ctx.registry, "Camera3D", key, fallback);
  const near = number("near", 0.1);
  const far = number("far", 1000);
  const view = sample
    ? view3D({ ...sample, viewport, clearColor: 0 })
    : view3D({
        pose: pose.matrix,
        viewport,
        clearColor: 0,
        layerMask: resolveFlagsMask(
          cam.layerMask,
          ctx.registry,
          "Camera3D",
          "layerMask",
          0xffffffff,
        ),
        projection:
          cam.projection === "orthographic"
            ? { kind: "orthographic", height: number("height", 10), near, far }
            : { kind: "perspective", fovY: number("fovY", Math.PI / 3), near, far },
      });
  const intersects = frustumIntersects(view);
  const rows: Record<string, unknown>[] = [];
  for (const entity of ctx.entities) {
    const spatial = ctx.spatial.get(entity.id);
    if (!spatial || spatial.source === "Transform3D") continue;
    if (!includeInvisible && (!entity.visible || !showsLayer(view, entity.layerIndex))) continue;
    if (spatial.bounds && !intersects(spatial.bounds)) continue;
    const { m03: x, m13: y, m23: z } = spatial.matrix;
    rows.push({
      id: entity.id,
      ...(entity.world && { world: entity.world }),
      layer: entity.layer,
      worldX: x,
      worldY: y,
      worldZ: z,
      bounds3D: spatial.bounds,
      projection: project3D(view, { x, y, z }),
      evidence: spatial.bounds ? "frustum-candidate" : "unknown-bounds",
    });
  }
  return { rows, projection: view.projection };
}

export function queryCameraVisibleEntities(ctx: SpatialContext, query: CameraVisibleQuery) {
  if (
    query.viewportWidth !== undefined &&
    (!Number.isFinite(query.viewportWidth) || query.viewportWidth <= 0)
  ) {
    throw new Error(`[query] viewportWidth must be a positive finite number`);
  }
  if (
    query.viewportHeight !== undefined &&
    (!Number.isFinite(query.viewportHeight) || query.viewportHeight <= 0)
  ) {
    throw new Error(`[query] viewportHeight must be a positive finite number`);
  }
  const size = {
    width: query.viewportWidth ?? ctx.viewSize.width,
    height: query.viewportHeight ?? ctx.viewSize.height,
  };
  const selected = pickCamera(ctx, query.camera);
  const camEntity = selected?.entity;
  const cam = selected?.comp;
  const target = camEntity?.components.RenderTarget2D;
  const width = target
    ? numField(target, ctx.registry, "RenderTarget2D", "width", 256)
    : size.width;
  const height = target
    ? numField(target, ctx.registry, "RenderTarget2D", "height", 256)
    : size.height;
  const fraction = (key: string, fallback: number) =>
    selected ? numField(cam, ctx.registry, selected.name, key, fallback) : fallback;
  const vpX = fraction("viewportX", 0) * width;
  const vpY = fraction("viewportY", 0) * height;
  const vpW = fraction("viewportWidth", 1) * width;
  const vpH = fraction("viewportHeight", 1) * height;
  const displayed = ctx.spatialCameras?.find((entry) => entry.id === camEntity?.id)?.view;
  const viewport =
    displayed &&
    (target || (query.viewportWidth === undefined && query.viewportHeight === undefined))
      ? displayed.viewport
      : { x: vpX, y: vpY, width: vpW, height: vpH };
  const result = (rows: Record<string, unknown>[]) => {
    const page = paginate(rows, query.limit, query.cursor);
    return {
      scene: ctx.scene,
      source: ctx.source,
      snapshot: ctx.snapshot,
      revision: ctx.snapshot?.revision,
      camera: camEntity?.id ?? null,
      defaultView: !camEntity,
      viewport,
      total: page.total,
      limit: page.limit,
      nextCursor: page.nextCursor,
      entities: projectFields(page.items, query.fields),
    };
  };
  if (selected?.name === "Camera3D") {
    const { rows, projection } = spatialVisibility(
      ctx,
      selected.entity,
      viewport,
      displayed,
      query.includeInvisible,
    );
    return {
      ...result(rows),
      projection,
      ...(selected.entity.world && { cameraWorld: selected.entity.world }),
      ...(ctx.surface && { surface: ctx.surface }),
    };
  }
  const zoom = cam ? numField(cam, ctx.registry, "Camera2D", "zoom", 1) : 1;
  const viewHeight = cam ? numField(cam, ctx.registry, "Camera2D", "viewHeight", 0) : 0;
  const rotation = cam ? numField(cam, ctx.registry, "Camera2D", "rotation", 0) : 0;
  const ppu = zoom * (viewHeight > 0 ? viewport.height / viewHeight : 1);
  if (
    !Number.isFinite(vpW) ||
    !Number.isFinite(vpH) ||
    vpW <= 0 ||
    vpH <= 0 ||
    !Number.isFinite(ppu) ||
    ppu <= 0
  ) {
    throw new Error(
      `[query] camera viewport dimensions (${vpW}x${vpH}) and effective zoom (${ppu}) must be positive finite numbers`,
    );
  }
  const offsetX = cam ? numField(cam, ctx.registry, "Camera2D", "offsetX", 0) : 0;
  const offsetY = cam ? numField(cam, ctx.registry, "Camera2D", "offsetY", 0) : 0;
  let camX = (camEntity?.worldX ?? 0) + offsetX;
  let camY = (camEntity?.worldY ?? 0) + offsetY;
  if (cam && boolField(cam, ctx.registry, "Camera2D", "bounded", false)) {
    const cos = Math.abs(Math.cos(rotation));
    const sin = Math.abs(Math.sin(rotation));
    const halfW = (viewport.width * cos + viewport.height * sin) / (2 * ppu);
    const halfH = (viewport.width * sin + viewport.height * cos) / (2 * ppu);
    const minX = numField(cam, ctx.registry, "Camera2D", "minX", 0);
    const maxX = numField(cam, ctx.registry, "Camera2D", "maxX", 0);
    const minY = numField(cam, ctx.registry, "Camera2D", "minY", 0);
    const maxY = numField(cam, ctx.registry, "Camera2D", "maxY", 0);
    camX =
      maxX - minX <= 2 * halfW
        ? (minX + maxX) / 2
        : Math.min(Math.max(camX, minX + halfW), maxX - halfW);
    camY =
      maxY - minY <= 2 * halfH
        ? (minY + maxY) / 2
        : Math.min(Math.max(camY, minY + halfH), maxY - halfH);
  }
  const layerMask = cam
    ? resolveFlagsMask(cam.layerMask, ctx.registry, "Camera2D", "layerMask", 0xffffffff)
    : 0xffffffff;
  const view = view2D({
    x: camX,
    y: camY,
    zoom: ppu,
    rotation,
    viewport,
    clearColor: 0,
    layerMask,
  });

  const visibleRows: Record<string, unknown>[] = [];
  for (const ent of ctx.entities) {
    if (ctx.spatial.has(ent.id)) continue;
    const hasVisual = Object.keys(ent.components).some((c) => VISUAL_COMPONENTS.has(c));
    if (own(ent.components, "Camera2D") && !hasVisual) continue;
    if (!query.includeInvisible) {
      if (!ent.visible) continue;
      if (ent.layer !== null && !showsLayer(view, ent.layerIndex)) continue;
    }
    const { minX, minY, maxX, maxY } = ent.bounds;
    const pts = [
      worldToScreen(view, minX, minY),
      worldToScreen(view, maxX, minY),
      worldToScreen(view, maxX, maxY),
      worldToScreen(view, minX, maxY),
    ];
    const centerScreen = worldToScreen(view, ent.worldX, ent.worldY);
    const nMinX = roundMetric(Math.min(...pts.map((p) => (p.x - vpX) / vpW)));
    const nMaxX = roundMetric(Math.max(...pts.map((p) => (p.x - vpX) / vpW)));
    const nMinY = roundMetric(Math.min(...pts.map((p) => (p.y - vpY) / vpH)));
    const nMaxY = roundMetric(Math.max(...pts.map((p) => (p.y - vpY) / vpH)));
    const inView = nMinX <= 1 && nMaxX >= 0 && nMinY <= 1 && nMaxY >= 0;
    if (!inView) continue;
    visibleRows.push({
      id: ent.id,
      layer: ent.layer,
      worldX: ent.worldX,
      worldY: ent.worldY,
      bounds: displayRect(ent.bounds),
      viewportPos: {
        x: roundMetric((centerScreen.x - vpX) / vpW),
        y: roundMetric((centerScreen.y - vpY) / vpH),
      },
      viewportBounds: { minX: nMinX, minY: nMinY, maxX: nMaxX, maxY: nMaxY },
      inView: true,
    });
  }

  return result(visibleRows);
}

function isUiEntity(ent: NormalizedEntity): boolean {
  if (ent.layer !== null && UI_LAYER_NAMES.has(ent.layer.toLowerCase())) return true;
  for (const name of Object.keys(ent.components)) {
    if (name === "NineSlice" || name.startsWith("Ui") || name.startsWith("UI")) return true;
  }
  return false;
}

function truncateUiText(value: string): string {
  return value.length <= MAX_UI_TEXT_CHARS ? value : `${value.slice(0, MAX_UI_TEXT_CHARS - 3)}...`;
}

function findRuntimeUiNode(
  node: RuntimeUiTreeNode,
  target: string,
  parentId: string | null = null,
): { readonly node: RuntimeUiTreeNode; readonly parentId: string | null } | undefined {
  const nodeId = `ui:${node.id}`;
  if (nodeId === target || String(node.id) === target || node.name === target) {
    return { node, parentId };
  }
  for (const child of node.children) {
    const found = findRuntimeUiNode(child, target, nodeId);
    if (found) return found;
  }
  return undefined;
}

function queryRuntimeUiLayoutTree(
  ctx: SpatialContext,
  tree: RuntimeUiTreeNode,
  query: UiLayoutTreeQuery,
) {
  const maxDepth =
    query.maxDepth !== undefined ? Math.max(0, Math.floor(query.maxDepth)) : undefined;
  let startNode = tree;
  let startParent: string | null = null;
  if (query.root !== undefined) {
    const match = findRuntimeUiNode(tree, query.root);
    if (!match) {
      throw new Error(`[query] root UI node "${query.root}" does not exist in ${ctx.scene}`);
    }
    startNode = match.node;
    startParent = match.parentId;
  }

  const ordered: Array<{
    readonly node: RuntimeUiTreeNode;
    readonly depth: number;
    readonly parent: string | null;
  }> = [];
  const visitRuntime = (node: RuntimeUiTreeNode, depth: number, parent: string | null) => {
    if (maxDepth !== undefined && depth > maxDepth) return;
    ordered.push({ node, depth, parent });
    if (maxDepth !== undefined && depth >= maxDepth) return;
    const myId = `ui:${node.id}`;
    for (const child of node.children) {
      visitRuntime(child, depth + 1, myId);
    }
  };
  visitRuntime(startNode, 0, startParent);

  const nodes = ordered.map(({ node, depth, parent }) => {
    const canDescend = maxDepth === undefined || depth < maxDepth;
    return {
      id: `ui:${node.id}`,
      nodeId: node.id,
      name: node.name,
      parent,
      depth,
      children: canDescend ? node.children.map((child) => `ui:${child.id}`) : [],
      rect: {
        x: roundMetric(node.rect.x),
        y: roundMetric(node.rect.y),
        width: roundMetric(node.rect.width),
        height: roundMetric(node.rect.height),
      },
      clipMode: node.clipMode,
      canvasGroup: node.canvasGroup,
      focusable: node.focusable,
      focused: node.focused,
      hit: node.hit,
      ...(node.role !== undefined ? { role: node.role } : {}),
      ...(node.label !== undefined ? { label: truncateUiText(node.label) } : {}),
      ...(node.value !== undefined ? { value: truncateUiText(node.value) } : {}),
      ...(node.disabled ? { disabled: true as const } : {}),
      ...(node.text !== undefined ? { text: truncateUiText(node.text) } : {}),
      ...(node.debugSource !== undefined ? { debugSource: node.debugSource } : {}),
    };
  });

  const page = paginate(nodes, query.limit, query.cursor);
  return {
    scene: ctx.scene,
    source: ctx.source,
    snapshot: ctx.snapshot,
    revision: ctx.snapshot?.revision,
    retainedRuntimeTreeAvailable: true,
    total: page.total,
    limit: page.limit,
    nextCursor: page.nextCursor,
    nodes: projectFields(page.items, query.fields),
  };
}

export function queryUiLayoutTree(ctx: SpatialContext, query: UiLayoutTreeQuery) {
  if (ctx.uiTree !== null && ctx.uiTree !== undefined) {
    return queryRuntimeUiLayoutTree(ctx, ctx.uiTree, query);
  }
  const maxDepth =
    query.maxDepth !== undefined ? Math.max(0, Math.floor(query.maxDepth)) : undefined;
  if (query.root !== undefined && !ctx.byId.has(query.root)) {
    throw new Error(`[query] root entity "${query.root}" does not exist in ${ctx.scene}`);
  }
  const childrenOf = new Map<string, NormalizedEntity[]>();
  for (const ent of ctx.entities) {
    if (ent.parent !== null && ctx.byId.has(ent.parent)) {
      const list = childrenOf.get(ent.parent) ?? [];
      list.push(ent);
      childrenOf.set(ent.parent, list);
    }
  }
  for (const list of childrenOf.values()) list.sort((a, b) => compareKeys(a.id, b.id));

  const matchesLayer = (ent: NormalizedEntity): boolean =>
    query.layer === undefined ||
    ent.layer === query.layer ||
    String(ent.layerIndex) === query.layer;

  const included = new Set<string>();
  const visitingSubtree = new Set<string>();
  const addSubtree = (id: string) => {
    if (visitingSubtree.has(id)) {
      throw new Error(
        `[query] cycle detected in parent hierarchy involving "${id}" in ${ctx.scene}`,
      );
    }
    if (included.has(id)) return;
    visitingSubtree.add(id);
    included.add(id);
    for (const child of childrenOf.get(id) ?? []) addSubtree(child.id);
    visitingSubtree.delete(id);
  };

  if (query.root !== undefined) {
    addSubtree(query.root);
    if (query.layer !== undefined) {
      for (const id of included) {
        const ent = ctx.byId.get(id);
        if (!ent || !matchesLayer(ent)) included.delete(id);
      }
    }
  } else {
    for (const ent of ctx.entities) {
      if (query.layer !== undefined) {
        if (matchesLayer(ent)) included.add(ent.id);
      } else if (query.includeAll || (!ctx.spatial.has(ent.id) && isUiEntity(ent))) {
        included.add(ent.id);
      }
    }
  }

  // Detect any pure parent cycle among included entities (which would otherwise yield no roots).
  for (const id of included) {
    const chain = new Set<string>();
    let cursor: string | null = id;
    while (cursor !== null && ctx.byId.has(cursor)) {
      if (chain.has(cursor)) {
        throw new Error(
          `[query] cycle detected in parent hierarchy involving "${cursor}" in ${ctx.scene}`,
        );
      }
      chain.add(cursor);
      cursor = ctx.byId.get(cursor)?.parent ?? null;
    }
  }

  const roots = ctx.entities
    .filter(
      (e) =>
        included.has(e.id) && (e.parent === null || !included.has(e.parent) || e.id === query.root),
    )
    .sort((a, b) => compareKeys(a.id, b.id));

  const ordered: Array<{ entity: NormalizedEntity; depth: number; parent: string | null }> = [];
  const visited = new Set<string>();
  const visit = (ent: NormalizedEntity, depth: number, parent: string | null) => {
    if (maxDepth !== undefined && depth > maxDepth) return;
    if (visited.has(ent.id)) {
      throw new Error(
        `[query] cycle detected in parent hierarchy involving "${ent.id}" in ${ctx.scene}`,
      );
    }
    visited.add(ent.id);
    ordered.push({ entity: ent, depth, parent });
    if (maxDepth !== undefined && depth >= maxDepth) return;
    for (const child of childrenOf.get(ent.id) ?? []) {
      if (included.has(child.id)) visit(child, depth + 1, ent.id);
    }
  };
  for (const root of roots)
    visit(root, 0, root.parent && included.has(root.parent) ? root.parent : null);

  const nodes = ordered.map(({ entity: ent, depth, parent }) => {
    const text2d = own(ent.components, "Text2D");
    const nineSlice = own(ent.components, "NineSlice");
    const childIds = (childrenOf.get(ent.id) ?? [])
      .filter((c) => included.has(c.id))
      .map((c) => c.id);
    return {
      id: ent.id,
      parent,
      depth,
      children: childIds,
      layer: ent.layer,
      rect: {
        x: roundMetric(ent.bounds.minX),
        y: roundMetric(ent.bounds.minY),
        width: roundMetric(ent.bounds.width),
        height: roundMetric(ent.bounds.height),
      },
      components: Object.keys(ent.components).sort(compareKeys),
      ...(text2d && typeof text2d.text === "string" ? { text: text2d.text } : {}),
      ...(nineSlice
        ? {
            nineSlice: {
              width: numField(nineSlice, ctx.registry, "NineSlice", "width", 64),
              height: numField(nineSlice, ctx.registry, "NineSlice", "height", 64),
            },
          }
        : {}),
    };
  });

  const page = paginate(nodes, query.limit, query.cursor);
  return {
    scene: ctx.scene,
    source: ctx.source,
    snapshot: ctx.snapshot,
    revision: ctx.snapshot?.revision,
    retainedRuntimeTreeAvailable: false,
    note: "@takten/ui mounts imperative UiNode trees at runtime via UiApi.mount; this tree inspects declarative scene entities and UI-layer layout components.",
    total: page.total,
    limit: page.limit,
    nextCursor: page.nextCursor,
    nodes: projectFields(page.items, query.fields),
  };
}

interface ColliderBody {
  readonly id: string;
  readonly shape: string;
  readonly bounds: WorldRect;
  readonly centerX: number;
  readonly centerY: number;
  readonly radius?: number;
  readonly layer: number;
  readonly mask: number;
  readonly isSensor: boolean;
}

function buildColliderBody(
  ent: NormalizedEntity,
  registry: ComponentRegistry | null,
): ColliderBody | null {
  const collider = own(ent.components, "Collider2D");
  if (!collider || !ent.colliderFrame) return null;
  const geom = colliderWorldGeometry(collider, ent.colliderFrame, registry, ent.id);
  return {
    id: ent.id,
    shape: geom.shape,
    bounds: geom.bounds,
    centerX: geom.centerX,
    centerY: geom.centerY,
    ...(geom.radius !== undefined ? { radius: geom.radius } : {}),
    layer: resolveSingleBitLayer(collider.layer, registry, "Collider2D", "layer"),
    mask: resolveFlagsMask(collider.mask, registry, "Collider2D", "mask", 0xffffffff),
    isSensor: boolField(collider, registry, "Collider2D", "isSensor", false),
  };
}

function intersectRects(
  a: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number },
  b: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number },
): WorldRect | null {
  const minX = Math.max(a.minX, b.minX);
  const minY = Math.max(a.minY, b.minY);
  const maxX = Math.min(a.maxX, b.maxX);
  const maxY = Math.min(a.maxY, b.maxY);
  if (minX > maxX || minY > maxY) return null;
  return displayRect(worldRect(minX, minY, maxX, maxY));
}

function circleOverlapsRect(
  cx: number,
  cy: number,
  radius: number,
  rect: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  },
): boolean {
  if (!Number.isFinite(radius) || radius < 0) return false;
  const closestX = Math.min(Math.max(cx, rect.minX), rect.maxX);
  const closestY = Math.min(Math.max(cy, rect.minY), rect.maxY);
  const dx = cx - closestX;
  const dy = cy - closestY;
  return dx * dx + dy * dy <= radius * radius;
}

function bodiesOverlap(a: ColliderBody, b: ColliderBody): boolean {
  if (!rectsOverlap(a.bounds, b.bounds)) return false;
  if (a.radius !== undefined && b.radius !== undefined) {
    if (a.radius < 0 || b.radius < 0) return false;
    const dx = a.centerX - b.centerX;
    const dy = a.centerY - b.centerY;
    const r = a.radius + b.radius;
    return dx * dx + dy * dy <= r * r;
  }
  if (a.radius !== undefined || b.radius !== undefined) {
    const circle = a.radius !== undefined ? a : b;
    const box = a.radius !== undefined ? b : a;
    return circleOverlapsRect(circle.centerX, circle.centerY, circle.radius!, box.bounds);
  }
  return true;
}

export function queryPhysicsOverlaps(ctx: SpatialContext, query: PhysicsOverlapsQuery) {
  if (query.region) assertValidRect(query.region, "region");
  const mode = query.mode ?? "colliders";
  const respectMasks = query.respectMasks ?? mode === "colliders";
  const includeSensors = query.includeSensors ?? true;

  if (query.entity !== undefined && !ctx.byId.has(query.entity)) {
    throw new Error(`[query] entity "${query.entity}" does not exist in ${ctx.scene}`);
  }

  const bodies: ColliderBody[] = [];
  for (const ent of ctx.entities) {
    if (mode === "colliders") {
      const body = buildColliderBody(ent, ctx.registry);
      if (!body) continue;
      if (!includeSensors && body.isSensor) continue;
      bodies.push(body);
    } else {
      if (ctx.spatial.has(ent.id)) continue;
      bodies.push({
        id: ent.id,
        shape: ent.boundsSource,
        bounds: ent.bounds,
        centerX: (ent.bounds.minX + ent.bounds.maxX) / 2,
        centerY: (ent.bounds.minY + ent.bounds.maxY) / 2,
        layer: 1 << ent.layerIndex,
        mask: 0xffffffff,
        isSensor: false,
      });
    }
  }

  if (query.region) {
    const matches = bodies
      .filter((body) => query.entity === undefined || body.id === query.entity)
      .filter(
        (body) =>
          body.radius === undefined ||
          circleOverlapsRect(body.centerX, body.centerY, body.radius, query.region!),
      )
      .map((body) => ({ body, overlap: intersectRects(body.bounds, query.region!) }))
      .filter((item): item is { body: ColliderBody; overlap: WorldRect } => item.overlap !== null)
      .map(({ body, overlap }) => ({
        id: body.id,
        shape: body.shape,
        bounds: displayRect(body.bounds),
        overlapBounds: overlap,
        sensor: body.isSensor,
      }));
    const page = paginate(matches, query.limit, query.cursor);
    return {
      scene: ctx.scene,
      source: ctx.source,
      snapshot: ctx.snapshot,
      revision: ctx.snapshot?.revision,
      mode,
      geometrySource: "components",
      total: page.total,
      limit: page.limit,
      nextCursor: page.nextCursor,
      overlaps: projectFields(page.items, query.fields),
    };
  }

  const pairs: Record<string, unknown>[] = [];
  for (let i = 0; i < bodies.length; i++) {
    const a = bodies[i]!;
    for (let j = i + 1; j < bodies.length; j++) {
      const b = bodies[j]!;
      if (query.entity !== undefined && a.id !== query.entity && b.id !== query.entity) continue;
      if (respectMasks && ((a.layer & b.mask) === 0 || (b.layer & a.mask) === 0)) continue;
      if (!bodiesOverlap(a, b)) continue;
      const overlapBounds = intersectRects(a.bounds, b.bounds);
      pairs.push({
        a: a.id,
        b: b.id,
        aShape: a.shape,
        bShape: b.shape,
        sensor: a.isSensor || b.isSensor,
        overlapBounds,
      });
    }
  }

  const page = paginate(pairs, query.limit, query.cursor);
  return {
    scene: ctx.scene,
    source: ctx.source,
    snapshot: ctx.snapshot,
    revision: ctx.snapshot?.revision,
    mode,
    geometrySource: "components",
    total: page.total,
    limit: page.limit,
    nextCursor: page.nextCursor,
    overlaps: projectFields(page.items, query.fields),
  };
}
