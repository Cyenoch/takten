import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import {
  MeshWriter,
  shaderParamSize,
  TextureWrap,
  uniformSlots,
  type MeshData,
  type QualityTier,
  type ShaderDef,
} from "@takten/render";
import { nineSliceMesh, SliceFill } from "@takten/sprite";
import {
  drawnHeight,
  drawnWidth,
  parseColor,
  toRgbNumber,
  type ImageContent,
  type Rgba,
  type UiNode,
} from "@takten/ui";
import { Texture, type BLEND_MODES, type Renderer, type UniformGroup } from "pixi.js";

import type { PixiSyncContext } from "./backend";
import { BLENDS } from "./blend";
import { globalUboOf } from "./globalUbo";
import { MeshNode, type CustomShader } from "./meshNode";
import { UI_SDF_KIND, UiSdfNode, type UiClipState } from "./uiSdfPipe";
import type { UiTextView } from "./uiTextPipe";

export const MESH_PARTS = ["image", "material", "drawing"] as const;
export type MeshPart = (typeof MESH_PARTS)[number];

/** A piece of the box, in UI units from its top-left corner. */
export interface Area {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function writeContentArea(
  node: UiNode,
  out: { x: number; y: number; width: number; height: number },
): Area {
  const { padding: p, border: b } = node.layout;
  out.x = p.left + b.left;
  out.y = p.top + b.top;
  out.width = Math.max(0, drawnWidth(node) - p.left - p.right - b.left - b.right);
  out.height = Math.max(0, drawnHeight(node) - p.top - p.bottom - b.top - b.bottom);
  return out;
}

export interface ShownImage {
  readonly texture: Texture | undefined;
  readonly width: number;
  readonly height: number;
  readonly version: number;
}

export interface MaterialCustomState {
  def: ShaderDef;
  map: Texture;
  params: Float32Array;
  time: number;
  size: [number, number];
  sourceRect: [number, number, number, number] | undefined;
  globalGroup: UniformGroup | undefined;
}

export interface UiMaterialView {
  readonly parts: Partial<Record<MeshPart, MeshNode>>;
  readonly vectorMeshes: MeshNode[];
  materialParams: Float32Array | undefined;
  materialSize: [number, number] | undefined;
  materialSourceRect: [number, number, number, number] | undefined;
  materialCustom: MaterialCustomState | undefined;
  imageBoxLocalUv: boolean;
}

export interface UiSdfView {
  readonly dropShadows: UiSdfNode[];
  readonly insetShadows: UiSdfNode[];
  box: UiSdfNode | undefined;
  outline: UiSdfNode | undefined;
  icon: UiSdfNode | undefined;
  vectorSdf: UiSdfNode | undefined;
}

export interface UiInlineSdfView {
  readonly inlineBgSdfs: UiSdfNode[];
  readonly inlineFgSdfs: UiSdfNode[];
  withinClip: UiClipState | undefined;
}

export interface UiMaterialEnv {
  readonly app: App;
  readonly textureOf: PixiSyncContext["textureOf"];
  readonly textureVersion: (handle: number) => number;
  readonly shaderOf: PixiSyncContext["shaderOf"];
  readonly rendererOf: () => Renderer | undefined;
  readonly activeMaterials: Set<UiNode>;
  readonly images: Map<UiNode, ShownImage>;
}

const IMAGE_FITS = ["fill", "contain", "cover", "none", "tile"] as const;

const areaScratch = { x: 0, y: 0, width: 0, height: 0 };
const imageKeyScratch: number[] = [];
const imageRectScratch = {
  x: 0,
  y: 0,
  w: 0,
  height: 0,
  u0: 0,
  v0: 0,
  u1: 1,
  v1: 1,
};

let resolvedBlend: BLEND_MODES = "normal";

function computeImageRect(
  image: ImageContent,
  area: Area,
  texture: Texture,
  out: typeof imageRectScratch,
): boolean {
  if (area.width <= 0 || area.height <= 0) return false;
  const { fit, imageScale, flipX, flipY } = image;
  const toAreaW = area.width / texture.width;
  const toAreaH = area.height / texture.height;
  const k =
    fit === "contain"
      ? Math.min(toAreaW, toAreaH)
      : fit === "cover"
        ? Math.max(toAreaW, toAreaH)
        : imageScale;
  const fullW = fit === "fill" ? area.width : texture.width * k;
  const fullH = fit === "fill" ? area.height : texture.height * k;
  const shownW = fit === "tile" ? area.width : Math.min(fullW, area.width);
  const partW = shownW / fullW;
  const fromW = fit === "tile" ? 0 : (1 - partW) * 0.5;
  const toW = fromW + partW;
  const atW = fit === "tile" ? 0 : (area.width - shownW) * 0.5;

  const shownH = fit === "tile" ? area.height : Math.min(fullH, area.height);
  const partH = shownH / fullH;
  const fromH = fit === "tile" ? 0 : (1 - partH) * 0.5;
  const toH = fromH + partH;
  const atH = fit === "tile" ? 0 : (area.height - shownH) * 0.5;

  const { trim, orig } = texture;
  let x = area.x + atW;
  let y = area.y + atH;
  let w = shownW;
  let height = shownH;
  let u0 = flipX ? toW : fromW;
  let u1 = flipX ? fromW : toW;
  let v0 = flipY ? toH : fromH;
  let v1 = flipY ? fromH : toH;
  if (fit !== "tile" && trim && orig.width > 0 && orig.height > 0) {
    const hSpan = toW - fromW;
    const vSpan = toH - fromH;
    if (hSpan <= 0 || vSpan <= 0) return false;
    const cx0 = Math.max(fromW, trim.x / orig.width);
    const cx1 = Math.min(toW, (trim.x + trim.width) / orig.width);
    const cy0 = Math.max(fromH, trim.y / orig.height);
    const cy1 = Math.min(toH, (trim.y + trim.height) / orig.height);
    if (cx0 >= cx1 || cy0 >= cy1) return false;
    const fx0 = (flipX ? toW - cx1 : cx0 - fromW) / hSpan;
    const fx1 = (flipX ? toW - cx0 : cx1 - fromW) / hSpan;
    const fy0 = (flipY ? toH - cy1 : cy0 - fromH) / vSpan;
    const fy1 = (flipY ? toH - cy0 : cy1 - fromH) / vSpan;
    w = shownW * (fx1 - fx0);
    height = shownH * (fy1 - fy0);
    x += shownW * fx0;
    y += shownH * fy0;
    u0 = flipX ? cx1 : cx0;
    u1 = flipX ? cx0 : cx1;
    v0 = flipY ? cy1 : cy0;
    v1 = flipY ? cy0 : cy1;
  }
  out.x = x;
  out.y = y;
  out.w = w;
  out.height = height;
  out.u0 = u0;
  out.v0 = v0;
  out.u1 = u1;
  out.v1 = v1;
  return true;
}

/** A texture fitted into an area: the rectangle it covers and the part of the texture shown there. */
export function imageMesh(
  image: ImageContent,
  area: Area,
  texture: Texture,
  boxLocalUv = false,
): MeshData | undefined {
  const { slice, imageScale } = image;
  if (slice) {
    return nineSliceMesh(
      {
        width: area.width,
        height: area.height,
        ...slice,
        scale: imageScale,
        fillX: SliceFill.Stretch,
        fillY: SliceFill.Stretch,
        drawCenter: true,
      },
      texture,
      -area.x / Math.max(1e-6, area.width),
      -area.y / Math.max(1e-6, area.height),
    );
  }
  if (!computeImageRect(image, area, texture, imageRectScratch)) return undefined;
  const { x, y, w, height, u0, v0, u1, v1 } = imageRectScratch;
  const mesh = new MeshWriter();
  if (boxLocalUv) mesh.rect(x, y, x + w, y + height, 0, 0, 1, 1);
  else mesh.rect(x, y, x + w, y + height, u0, v0, u1, v1);
  return mesh.build();
}

const cachedShaderMeta = new WeakMap<
  ShaderDef,
  { readonly size: number; readonly slots: ReturnType<typeof uniformSlots> }
>();

function materialShaderMeta(def: ShaderDef): {
  readonly size: number;
  readonly slots: ReturnType<typeof uniformSlots>;
} {
  let meta = cachedShaderMeta.get(def);
  if (!meta) {
    meta = {
      size: shaderParamSize(def),
      slots: uniformSlots(def.uniforms, def.name),
    };
    cachedShaderMeta.set(def, meta);
  }
  return meta;
}

function packMaterialParams(
  slots: ReturnType<typeof uniformSlots>,
  values: Readonly<Record<string, number | readonly number[]>> | undefined,
  out: Float32Array,
): void {
  out.fill(0);
  if (!values) return;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    const v = values[slot.name];
    if (v === undefined) continue;
    if (typeof v === "number") {
      out[slot.offset] = v;
    } else {
      const limit = Math.min(slot.size, v.length);
      for (let k = 0; k < limit; k++) out[slot.offset + k] = v[k] as number;
    }
  }
}

function resolveBlendMode(blend: NonNullable<UiNode["material"]>["blend"]): BLEND_MODES {
  if (blend === undefined) return "normal";
  if (typeof blend === "string") return blend;
  return BLENDS[blend] ?? "normal";
}

function resolvedShaderDef(node: UiNode, env: UiMaterialEnv): ShaderDef | undefined {
  const mat = node.material;
  if (!mat) return undefined;
  return typeof mat.shader === "string"
    ? env.shaderOf(env.app.get(Assets).asset("shader", mat.shader))
    : mat.shader;
}

function resolveMaterial(
  node: UiNode,
  view: UiMaterialView,
  width: number,
  height: number,
  useSourceRect: boolean,
  env: UiMaterialEnv,
): CustomShader | undefined {
  const mat = node.material;
  if (!mat) return undefined;
  const def = resolvedShaderDef(node, env);
  if (!def) return undefined;
  const meta = materialShaderMeta(def);
  if (!view.materialParams || view.materialParams.length < meta.size) {
    view.materialParams = new Float32Array(Math.max(16, meta.size));
  }
  packMaterialParams(meta.slots, mat.params, view.materialParams);
  let mapTex: Texture = Texture.WHITE;
  if (mat.map !== undefined) {
    const handle = typeof mat.map === "string" ? env.app.get(Assets).texture(mat.map) : mat.map;
    mapTex = (handle !== 0 ? env.textureOf(handle) : undefined) ?? Texture.WHITE;
  }
  const renderer = env.rendererOf();
  const globalGroup =
    def.globals && renderer ? globalUboOf(renderer)?.groupFor(def.globals) : undefined;
  let size = view.materialSize;
  if (!size) {
    size = [width, height];
    view.materialSize = size;
  } else {
    size[0] = width;
    size[1] = height;
  }
  const sourceRect = useSourceRect ? view.materialSourceRect : undefined;
  let custom = view.materialCustom;
  if (!custom) {
    custom = {
      def,
      map: mapTex,
      params: view.materialParams,
      time: node.ui.time,
      size,
      sourceRect,
      globalGroup,
    };
    view.materialCustom = custom;
  } else {
    custom.def = def;
    custom.map = mapTex;
    custom.params = view.materialParams;
    custom.time = node.ui.time;
    custom.size = size;
    custom.sourceRect = sourceRect;
    custom.globalGroup = globalGroup;
  }
  resolvedBlend = resolveBlendMode(mat.blend);
  return custom;
}

function writeImageSourceRect(
  image: ImageContent,
  area: Area,
  texture: Texture,
  view: UiMaterialView,
): boolean {
  if (image.slice || !computeImageRect(image, area, texture, imageRectScratch)) return false;
  let sr = view.materialSourceRect;
  if (!sr) {
    sr = [0, 0, 1, 1];
    view.materialSourceRect = sr;
  }
  sr[0] = imageRectScratch.u0;
  sr[1] = imageRectScratch.v0;
  sr[2] = imageRectScratch.u1 - imageRectScratch.u0;
  sr[3] = imageRectScratch.v1 - imageRectScratch.v0;
  return true;
}

export function paintMaterial(
  node: UiNode,
  view: UiMaterialView,
  env: UiMaterialEnv,
  width = drawnWidth(node),
  height = drawnHeight(node),
): void {
  const existing = view.parts.material;
  if (!node.material || node.image) {
    if (existing) existing.mesh.visible = false;
    if (!node.material) env.activeMaterials.delete(node);
    return;
  }
  env.activeMaterials.add(node);
  const custom = resolveMaterial(node, view, width, height, false, env);
  if (!custom) {
    if (existing) existing.mesh.visible = false;
    return;
  }
  const part = (view.parts.material ??= new MeshNode());
  part.mesh.visible = part.update([0, 0, width, height], () => {
    if (width <= 0 || height <= 0) return undefined;
    const writer = new MeshWriter();
    writer.rect(0, 0, width, height, 0, 0, 1, 1);
    return writer.build();
  });
  if (!part.mesh.visible) return;
  const { resolved: s } = node;
  const tintColor =
    s.background !== undefined
      ? node.paint.background
      : s.color !== undefined
        ? node.paint.color
        : undefined;
  const tint = tintColor ? toRgbNumber(tintColor) : 0xffffff;
  const alpha = tintColor ? tintColor[3] : 1;
  part.draw(Texture.WHITE, TextureWrap.Clamp, TextureWrap.Clamp, tint, alpha, custom);
  part.mesh.blendMode = resolvedBlend;
}

export function refreshBoxMaterial(
  node: UiNode,
  view: UiMaterialView,
  env: UiMaterialEnv,
): boolean {
  const width = drawnWidth(node);
  const height = drawnHeight(node);
  const existing = view.parts.material;
  const wasCreated = existing === undefined;
  const wasVisible = existing?.mesh.visible ?? false;
  paintMaterial(node, view, env, width, height);
  const part = view.parts.material;
  const nowVisible = part?.mesh.visible ?? false;
  return (wasCreated && part !== undefined) || nowVisible !== wasVisible;
}

export function paintImage(node: UiNode, view: UiMaterialView, env: UiMaterialEnv): void {
  const { image, paint } = node;
  if (!image) return;
  if (node.material) env.activeMaterials.add(node);
  else env.activeMaterials.delete(node);
  const texture = image.texture === 0 ? undefined : env.textureOf(image.texture);
  if (image.texture !== 0) {
    env.images.set(node, {
      texture,
      width: texture?.width ?? 0,
      height: texture?.height ?? 0,
      version: env.textureVersion(image.texture),
    });
  }
  const existing = view.parts.image;
  if (!texture) {
    if (existing) existing.mesh.visible = false;
    return;
  }
  const part = (view.parts.image ??= new MeshNode());
  const area = writeContentArea(node, areaScratch);
  const { slice } = image;
  const shaderResolved = resolvedShaderDef(node, env) !== undefined;
  const boxLocalUv = shaderResolved && !slice;
  view.imageBoxLocalUv = boxLocalUv;
  const key = imageKeyScratch;
  key.length = 0;
  key.push(
    area.x,
    area.y,
    area.width,
    area.height,
    texture.width,
    texture.height,
    texture.trim?.x ?? 0,
    texture.trim?.y ?? 0,
    texture.trim?.width ?? texture.width,
    texture.trim?.height ?? texture.height,
    image.imageScale,
    IMAGE_FITS.indexOf(image.fit),
    Number(image.flipX),
    Number(image.flipY),
    Number(boxLocalUv),
  );
  if (slice) key.push(slice.top, slice.right, slice.bottom, slice.left);
  const drawable = part.update(key, () => imageMesh(image, area, texture, boxLocalUv));
  part.mesh.visible = drawable;
  const wrap = image.fit === "tile" ? TextureWrap.Repeat : TextureWrap.Clamp;
  if (!drawable) return;
  const hasSourceRect = boxLocalUv && writeImageSourceRect(image, area, texture, view);
  const custom = resolveMaterial(node, view, area.width, area.height, hasSourceRect, env);
  part.draw(texture, wrap, wrap, toRgbNumber(paint.color), paint.color[3], custom);
  part.mesh.blendMode = custom ? resolvedBlend : "normal";
}

export function refreshImageMaterial(
  node: UiNode,
  view: UiMaterialView,
  env: UiMaterialEnv,
): boolean {
  const { image, paint } = node;
  if (!image) return false;
  const texture = image.texture === 0 ? undefined : env.textureOf(image.texture);
  const part = view.parts.image;
  if (!texture || !part || !part.mesh.visible) return false;
  const shaderResolved = resolvedShaderDef(node, env) !== undefined;
  const wantBoxLocal = shaderResolved && !image.slice;
  if (wantBoxLocal !== view.imageBoxLocalUv) {
    paintImage(node, view, env);
    return true;
  }
  const area = writeContentArea(node, areaScratch);
  const hasSourceRect = shaderResolved && writeImageSourceRect(image, area, texture, view);
  const custom = resolveMaterial(node, view, area.width, area.height, hasSourceRect, env);
  const wrap = image.fit === "tile" ? TextureWrap.Repeat : TextureWrap.Clamp;
  const prevBlend = part.mesh.blendMode;
  part.draw(texture, wrap, wrap, toRgbNumber(paint.color), paint.color[3], custom);
  part.mesh.blendMode = custom ? resolvedBlend : "normal";
  return part.mesh.blendMode !== prevBlend;
}

export function paintDrawing(
  { drawing, paint }: UiNode,
  view: UiMaterialView,
  density: number,
): void {
  if (!drawing) return;
  const part = (view.parts.drawing ??= new MeshNode());
  part.mesh.visible = part.update([drawing.version], () => drawing.mesh);
  if (!part.mesh.visible) return;
  part.smooth(density, density);
  const { Clamp } = TextureWrap;
  part.draw(undefined, Clamp, Clamp, toRgbNumber(paint.color), paint.color[3]);
}

export function paintVector(
  { vector }: UiNode,
  view: UiMaterialView & UiSdfView,
  density: number,
): boolean {
  if (!vector) {
    if (view.vectorSdf) view.vectorSdf.visible = false;
    let changed = false;
    for (let i = 0; i < view.vectorMeshes.length; i++) {
      if (view.vectorMeshes[i]!.mesh.visible) {
        view.vectorMeshes[i]!.mesh.visible = false;
        changed = true;
      }
    }
    return changed;
  }

  if (vector.kind === "arc" || vector.kind === "sector") {
    let changed = false;
    for (let i = 0; i < view.vectorMeshes.length; i++) {
      if (view.vectorMeshes[i]!.mesh.visible) {
        view.vectorMeshes[i]!.mesh.visible = false;
        changed = true;
      }
    }
    const mid = (vector.inner + vector.outer) * 0.5;
    const effOuter = vector.strokeWidth > 0 ? mid + vector.strokeWidth * 0.5 : vector.outer;
    const effInner =
      vector.strokeWidth > 0 ? Math.max(0, mid - vector.strokeWidth * 0.5) : vector.inner;
    const show = Math.abs(vector.sweep) > 1e-6 && effOuter > 0 && vector.alpha > 0;
    if (show) {
      const wasMissing = view.vectorSdf === undefined;
      const sdf = (view.vectorSdf ??= new UiSdfNode("vectorArc"));
      const wasVisible = sdf.visible;
      const pad = effOuter + 2;
      sdf.kind = UI_SDF_KIND.arc;
      if (sdf.setQuadBounds(vector.cx - pad, vector.cy - pad, pad * 2, pad * 2)) changed = true;
      sdf.boxW = vector.cx;
      sdf.boxH = vector.cy;
      sdf.rTL = effInner;
      sdf.rTR = effOuter;
      sdf.rBR = vector.start;
      sdf.rBL = vector.sweep;
      sdf.bTop = vector.dash ? vector.dash[0] : 0;
      sdf.bRight = vector.dash ? vector.dash[1] : 0;
      sdf.bBottom = vector.dashOffset;
      sdf.bLeft = 0;
      sdf.fillColor = [
        (vector.rgb >>> 16) & 0xff,
        (vector.rgb >>> 8) & 0xff,
        vector.rgb & 0xff,
        vector.alpha,
      ];
      sdf.visible = true;
      if (wasMissing || !wasVisible) changed = true;
    } else if (view.vectorSdf?.visible) {
      view.vectorSdf.visible = false;
      changed = true;
    }
    return changed;
  }

  let changed = false;
  if (view.vectorSdf?.visible) {
    view.vectorSdf.visible = false;
    changed = true;
  }
  const { chunks, geometryRevision, rgb, alpha } = vector;
  const { Clamp } = TextureWrap;
  for (let i = 0; i < chunks.length; i++) {
    let part = view.vectorMeshes[i];
    if (!part) {
      part = new MeshNode();
      view.vectorMeshes.push(part);
      changed = true;
    }
    const prevVisible = part.mesh.visible;
    const chunk = chunks[i]!;
    part.mesh.visible = part.update([geometryRevision, i], () => chunk);
    if (part.mesh.visible) {
      part.smooth(density, density);
      part.draw(undefined, Clamp, Clamp, rgb, alpha);
    }
    if (part.mesh.visible !== prevVisible) changed = true;
  }
  for (let i = chunks.length; i < view.vectorMeshes.length; i++) {
    if (view.vectorMeshes[i]!.mesh.visible) {
      view.vectorMeshes[i]!.mesh.visible = false;
      changed = true;
    }
  }
  return changed;
}

export function writeNodeBorders(node: UiNode, out: [number, number, number, number]): void {
  const { paint, targets } = node;
  const delta =
    paint.borderTopWidth === targets.borderTopWidth && paint.borderWidth !== targets.borderWidth
      ? paint.borderWidth - targets.borderWidth
      : 0;
  out[0] = Math.max(0, paint.borderTopWidth + delta);
  out[1] = Math.max(0, paint.borderRightWidth + delta);
  out[2] = Math.max(0, paint.borderBottomWidth + delta);
  out[3] = Math.max(0, paint.borderLeftWidth + delta);
}

export const hasBoxBorder = (node: UiNode): boolean =>
  (node.paint.borderTopWidth > 0 ||
    node.paint.borderRightWidth > 0 ||
    node.paint.borderBottomWidth > 0 ||
    node.paint.borderLeftWidth > 0 ||
    node.paint.borderWidth > 0) &&
  node.paint.borderColor[3] > 0;

/** As the batcher wants it. */
export const toAbgr = ([r, g, b, a]: Rgba): number =>
  ((Math.round(Math.min(1, a) * 255) << 24) |
    (Math.round(b) << 16) |
    (Math.round(g) << 8) |
    Math.round(r)) >>>
  0;

export function paintShadows(
  node: UiNode,
  view: UiSdfView,
  width: number,
  height: number,
  rTL: number,
  rTR: number,
  rBR: number,
  rBL: number,
  bTop: number,
  bRight: number,
  bBottom: number,
  bLeft: number,
): void {
  const shadows = node.shadows;
  let dropCount = 0;
  let insetCount = 0;
  if (shadows) {
    for (let i = 0; i < shadows.length; i++) {
      const sh = shadows[i]!;
      if (sh.color[3] <= 0) continue;
      if (!sh.inset) {
        let sdf = view.dropShadows[dropCount];
        if (!sdf) {
          sdf = new UiSdfNode("shadow");
          view.dropShadows.push(sdf);
        }
        const pad = Math.ceil(sh.blur * 1.5) + Math.max(0, sh.spread) + 2;
        sdf.kind = UI_SDF_KIND.dropShadow;
        sdf.quadX = Math.min(0, sh.x - pad);
        sdf.quadY = Math.min(0, sh.y - pad);
        sdf.quadW = Math.max(width, width + sh.x + pad) - sdf.quadX;
        sdf.quadH = Math.max(height, height + sh.y + pad) - sdf.quadY;
        sdf.boxW = width;
        sdf.boxH = height;
        sdf.rTL = rTL;
        sdf.rTR = rTR;
        sdf.rBR = rBR;
        sdf.rBL = rBL;
        sdf.borderColor = sh.color;
        sdf.param1 = sh.blur;
        sdf.param2 = sh.spread;
        sdf.extra0 = sh.x;
        sdf.extra1 = sh.y;
        sdf.visible = width > 0 && height > 0;
        dropCount++;
      } else {
        let sdf = view.insetShadows[insetCount];
        if (!sdf) {
          sdf = new UiSdfNode("insetShadow");
          view.insetShadows.push(sdf);
        }
        sdf.kind = UI_SDF_KIND.insetShadow;
        sdf.quadX = 0;
        sdf.quadY = 0;
        sdf.quadW = width;
        sdf.quadH = height;
        sdf.boxW = width;
        sdf.boxH = height;
        sdf.rTL = rTL;
        sdf.rTR = rTR;
        sdf.rBR = rBR;
        sdf.rBL = rBL;
        sdf.bTop = bTop;
        sdf.bRight = bRight;
        sdf.bBottom = bBottom;
        sdf.bLeft = bLeft;
        sdf.borderColor = sh.color;
        sdf.param1 = sh.blur;
        sdf.param2 = sh.spread;
        sdf.extra0 = sh.x;
        sdf.extra1 = sh.y;
        sdf.visible = width > 0 && height > 0;
        insetCount++;
      }
    }
  }
  for (let i = dropCount; i < view.dropShadows.length; i++) view.dropShadows[i]!.visible = false;
  for (let i = insetCount; i < view.insetShadows.length; i++) view.insetShadows[i]!.visible = false;
}

export function paintBox(
  node: UiNode,
  view: UiSdfView,
  width: number,
  height: number,
  rTL: number,
  rTR: number,
  rBR: number,
  rBL: number,
  bTop: number,
  bRight: number,
  bBottom: number,
  bLeft: number,
  tier: QualityTier,
): void {
  const { paint } = node;
  const useFallbackFill =
    node.backdropBlur > 0 && tier === "low" && node.backdropFallback !== undefined;
  const fill = useFallbackFill ? (node.backdropFallback as Rgba) : paint.background;
  const grad = useFallbackFill ? undefined : node.gradient;
  const hasBorder =
    (bTop > 0 || bRight > 0 || bBottom > 0 || bLeft > 0) && paint.borderColor[3] > 0;
  const hasCustomBoxMaterial = Boolean(node.material && !node.image);
  const showBox = !hasCustomBoxMaterial && (fill[3] > 0 || Boolean(grad) || hasBorder);
  if (showBox && width > 0 && height > 0) {
    const box = (view.box ??= new UiSdfNode("box"));
    box.kind = UI_SDF_KIND.box;
    box.quadX = 0;
    box.quadY = 0;
    box.quadW = width;
    box.quadH = height;
    box.boxW = width;
    box.boxH = height;
    box.rTL = rTL;
    box.rTR = rTR;
    box.rBR = rBR;
    box.rBL = rBL;
    box.bTop = bTop;
    box.bRight = bRight;
    box.bBottom = bBottom;
    box.bLeft = bLeft;
    box.fillColor = fill;
    box.borderColor = hasBorder ? paint.borderColor : [0, 0, 0, 0];
    box.gradient = grad;
    box.visible = true;
  } else if (view.box) {
    view.box.visible = false;
  }
}

export function paintOutline(
  node: UiNode,
  view: UiSdfView,
  width: number,
  height: number,
  rTL: number,
  rTR: number,
  rBR: number,
  rBL: number,
): void {
  const { paint } = node;
  if (paint.outlineWidth > 0 && paint.outlineColor[3] > 0 && width > 0 && height > 0) {
    const outline = (view.outline ??= new UiSdfNode("outline"));
    const expand = paint.outlineOffset + paint.outlineWidth + 1;
    outline.kind = UI_SDF_KIND.outline;
    outline.quadX = -expand;
    outline.quadY = -expand;
    outline.quadW = width + 2 * expand;
    outline.quadH = height + 2 * expand;
    outline.boxW = width;
    outline.boxH = height;
    outline.rTL = rTL;
    outline.rTR = rTR;
    outline.rBR = rBR;
    outline.rBL = rBL;
    outline.borderColor = paint.outlineColor;
    outline.param1 = paint.outlineWidth;
    outline.param2 = paint.outlineOffset;
    outline.visible = true;
  } else if (view.outline) {
    view.outline.visible = false;
  }
}

export function paintIcon(
  node: UiNode,
  view: UiSdfView,
  width: number,
  height: number,
  snap: (v: number) => number,
): void {
  const { paint } = node;
  if (node.icon && paint.color[3] > 0) {
    const area = writeContentArea(node, areaScratch);
    const size = Math.min(area.width, area.height);
    if (size > 0) {
      const iconNode = (view.icon ??= new UiSdfNode("icon"));
      const ix = snap(area.x + (area.width - size) / 2);
      const iy = snap(area.y + (area.height - size) / 2);
      const pad = (node.icon.width * size) / 24 + 2;
      iconNode.kind = UI_SDF_KIND.icon;
      iconNode.quadX = ix - pad;
      iconNode.quadY = iy - pad;
      iconNode.quadW = size + 2 * pad;
      iconNode.quadH = size + 2 * pad;
      iconNode.boxW = width;
      iconNode.boxH = height;
      iconNode.borderColor = paint.color;
      iconNode.icon = node.icon;
      iconNode.extra0 = ix;
      iconNode.extra1 = iy;
      iconNode.extra2 = size;
      iconNode.visible = true;
    } else if (view.icon) {
      view.icon.visible = false;
    }
  } else if (view.icon) {
    view.icon.visible = false;
  }
}

export interface InlineSdfSyncResult {
  arrangeNeeded: boolean;
  inlineChanged: boolean;
}

const inlineSdfSyncScratch: InlineSdfSyncResult = {
  arrangeNeeded: false,
  inlineChanged: false,
};

export function syncInlineSdfs(
  node: UiNode,
  view: UiInlineSdfView,
  text: UiTextView,
  padX: number,
  padY: number,
): InlineSdfSyncResult {
  const items = text.inlineItems;
  const count = text.inlineCount;
  let prevBg = 0;
  for (let i = 0; i < view.inlineBgSdfs.length; i++) {
    if (view.inlineBgSdfs[i]!.visible) prevBg++;
  }
  let prevFg = 0;
  for (let i = 0; i < view.inlineFgSdfs.length; i++) {
    if (view.inlineFgSdfs[i]!.visible) prevFg++;
  }

  let bgCount = 0;
  let fgCount = 0;
  const nodeAlpha = node.paint.color[3];
  let badgeFill: Rgba | undefined;
  let badgeBorder: Rgba | undefined;

  for (let i = 0; i < count; i++) {
    const item = items[i]!;
    if (item.kind === "keyBadge") {
      let sdf = view.inlineBgSdfs[bgCount];
      if (!sdf) {
        sdf = new UiSdfNode("keyBadge");
        view.inlineBgSdfs.push(sdf);
      }
      if (!badgeFill || !badgeBorder) {
        const colors = node.theme.current().colors;
        badgeFill = parseColor(colors.neutral);
        badgeBorder = parseColor(colors.borderStrong);
      }
      const a = item.alpha * nodeAlpha;
      const rx = padX + item.x - 2;
      const ry = padY + item.y + 1;
      const rw = Math.max(1, item.width + 4);
      const rh = Math.max(1, item.height - 2);
      const rad = Math.min(4, rh * 0.25);
      sdf.kind = UI_SDF_KIND.box;
      sdf.quadX = rx;
      sdf.quadY = ry;
      sdf.quadW = rw;
      sdf.quadH = rh;
      sdf.boxW = rw;
      sdf.boxH = rh;
      sdf.rTL = rad;
      sdf.rTR = rad;
      sdf.rBR = rad;
      sdf.rBL = rad;
      sdf.bTop = 1;
      sdf.bRight = 1;
      sdf.bBottom = 1;
      sdf.bLeft = 1;
      sdf.fillColor = [badgeFill[0], badgeFill[1], badgeFill[2], badgeFill[3] * a];
      sdf.borderColor = [badgeBorder[0], badgeBorder[1], badgeBorder[2], badgeBorder[3] * a];
      sdf.gradient = undefined;
      sdf.activeClip = view.withinClip;
      sdf.flash = text.flash;
      sdf.visible = rw > 0 && rh > 0 && a > 0;
      bgCount++;
    } else {
      if (!(item.size > 0) || item.alpha <= 0) continue;
      let sdf = view.inlineFgSdfs[fgCount];
      if (!sdf) {
        sdf = new UiSdfNode("inlineIcon");
        view.inlineFgSdfs.push(sdf);
      }
      const ix = padX + item.x;
      const iy = padY + item.y;
      const pad = (item.shape.width * item.size) / 24 + 2;
      sdf.kind = UI_SDF_KIND.icon;
      sdf.quadX = ix - pad;
      sdf.quadY = iy - pad;
      sdf.quadW = item.size + 2 * pad;
      sdf.quadH = item.size + 2 * pad;
      sdf.boxW = item.size;
      sdf.boxH = item.size;
      sdf.icon = item.shape;
      sdf.borderColor = [
        (item.color >>> 16) & 0xff,
        (item.color >>> 8) & 0xff,
        item.color & 0xff,
        item.alpha * nodeAlpha,
      ];
      sdf.extra0 = ix;
      sdf.extra1 = iy;
      sdf.extra2 = item.size;
      sdf.activeClip = view.withinClip;
      sdf.flash = text.flash;
      sdf.visible = true;
      fgCount++;
    }
  }
  for (let i = bgCount; i < view.inlineBgSdfs.length; i++) {
    view.inlineBgSdfs[i]!.visible = false;
  }
  for (let i = fgCount; i < view.inlineFgSdfs.length; i++) {
    view.inlineFgSdfs[i]!.visible = false;
  }
  let curBg = 0;
  for (let i = 0; i < bgCount; i++) if (view.inlineBgSdfs[i]!.visible) curBg++;
  let curFg = 0;
  for (let i = 0; i < fgCount; i++) if (view.inlineFgSdfs[i]!.visible) curFg++;
  inlineSdfSyncScratch.arrangeNeeded = curBg !== prevBg || curFg !== prevFg;
  inlineSdfSyncScratch.inlineChanged = curBg > 0 || curFg > 0 || prevBg > 0 || prevFg > 0;
  return inlineSdfSyncScratch;
}
