import type { Mat2d } from "@takten/math";
import type { NativeHostBindings, NativeHostPtr } from "@takten/platform/native";

/**
 * Standard native batch vertex layout:
 *   @location(0) aPosition: vec2<f32>  (offset 0)
 *   @location(1) aUV: vec2<f32>        (offset 8)
 *   @location(2) aColor: vec4<f32>     (offset 16)
 *   @location(3) aTags: vec4<u32>      (offset 32, texture, snap, additive, straight 0xRRGGBBAA wash)
 * Total = 48 bytes (12 32-bit words) per vertex.
 */
export const VERTEX_STRIDE_WORDS = 12;
export const VERTEX_STRIDE_BYTES = VERTEX_STRIDE_WORDS * 4;

/** UI SDF vertex layout (`UI_SDF_WGSL`): 30 floats = 120 bytes per vertex. */
export const SDF_VERTEX_STRIDE_FLOATS = 30;
export const SDF_VERTEX_STRIDE_BYTES = SDF_VERTEX_STRIDE_FLOATS * 4;

/** GlobalUniforms WGSL std140 size: mat3x3 (48B) + mat3x3 (48B) + vec4 (16B) + vec2 (8B) + pad (8B). */
export const GLOBALS_UBO_FLOATS = 32;
export const GLOBALS_UBO_BYTES = GLOBALS_UBO_FLOATS * 4;
/** Dynamic uniform buffer offset alignment guaranteed by WebGPU / Metal / Vulkan / DX12. */
export const GLOBALS_ALIGN_BYTES = 256;
export const GLOBALS_ALIGN_FLOATS = GLOBALS_ALIGN_BYTES / 4;

/** Reserved GPU texture IDs pre-initialized by `packages/native-host`. */
export const WHITE_TEX_ID = 0;
export const GLYPH_ATLAS_TEX_ID = 1;

/** Each draw command = 6 u32 words: [kind, ...args]. */
export const CMD_STRIDE_WORDS = 6;
export const CMD_KIND_DRAW_INDEXED = 0;
export const CMD_KIND_SCISSOR = 1;
export const CMD_KIND_CLEAR_SCISSOR = 2;
export const CMD_KIND_SET_GLOBALS = 3;
export const CMD_KIND_SET_VIEWPORT = 4;
export const CMD_KIND_SET_CUSTOM = 5;
export const CMD_KIND_SET_RENDER_TARGET = 6;
export const CMD_KIND_BEGIN_SPATIAL = 7;
export const CMD_KIND_DRAW_SPATIAL = 8;
export const CMD_KIND_END_SPATIAL = 9;
export const CMD_KIND_LOCAL_SHADOWS = 10;
export const CMD_KIND_SPATIAL_PROBES = 11;
export const CMD_KIND_HOLD_SPATIAL = 12;

// DrawSpatial uses bits 0..2 for blend, 5..6 for attachment reads, 8..31 for local faces.
export const CAST_SUN = 8;
export const SHADOW_ONLY = 16;
export const STATIC_CASTER = 128;

export const SHADER_FLAG_ADDITIVE = 2;
export const SHADER_FLAG_UI_SDF = 4;
export const SHADER_FLAG_CUSTOM_GLSL = 8;
export const SHADER_FLAG_BLEND_MULTIPLY = 16;
export const SHADER_FLAG_BLEND_SCREEN = 32;

export const BUILTIN_SHADER_BATCH = 1;
export const BUILTIN_SHADER_ADDITIVE = 2;
export const BUILTIN_SHADER_UI_SDF = 3;
export const BUILTIN_SHADER_MATERIAL_NORMAL = 4;
export const BUILTIN_SHADER_MATERIAL_ADD = 5;
export const BUILTIN_SHADER_MATERIAL_MULTIPLY = 6;
export const BUILTIN_SHADER_MATERIAL_SCREEN = 7;
export const FIRST_CUSTOM_SHADER_ID = 16;

/** CustomValues UBO size: 9 header vec4s + 64 param vec4s = 1168 B, aligned to 5 * 256 B = 1280 B. */
export const CUSTOM_UBO_SLOTS = 5;
export const CUSTOM_UBO_MAX_FLOATS = 256;

/** Packs a `0xRRGGBB` color and `0..1` alpha into a `0xRRGGBBAA` uint32 (premultiplied by default). */
export function packRgbaU32(rgb: number, alpha = 1, premultiply = true): number {
  const a = Math.max(0, Math.min(1, alpha));
  const scale = premultiply ? a : 1;
  const r = Math.round(((rgb >>> 16) & 0xff) * scale) & 0xff;
  const g = Math.round(((rgb >>> 8) & 0xff) * scale) & 0xff;
  const b = Math.round((rgb & 0xff) * scale) & 0xff;
  const a8 = Math.round(a * 255) & 0xff;
  return ((r << 24) | (g << 16) | (b << 8) | a8) >>> 0;
}

/**
 * Writes `GlobalUniforms` in WGSL uniform-buffer layout into `out` starting at `offset` (floats).
 * Maps logical screen coordinates `[0..width, 0..height]` to NDC `[-1..1, 1..-1]`.
 */
export function writeGlobalUniforms(
  out: Float32Array,
  width: number,
  height: number,
  viewMatrix?: Readonly<Mat2d>,
  worldColorR = 1,
  worldColorG = 1,
  worldColorB = 1,
  worldColorA = 1,
  offset = 0,
): void {
  const safeW = width > 0 ? width : 1;
  const safeH = height > 0 ? height : 1;

  // uProjectionMatrix: mat3x3<f32> (column-major, each column padded to 4 floats)
  out[offset + 0] = 2 / safeW;
  out[offset + 1] = 0;
  out[offset + 2] = 0;
  out[offset + 3] = 0;

  out[offset + 4] = 0;
  out[offset + 5] = -2 / safeH;
  out[offset + 6] = 0;
  out[offset + 7] = 0;

  out[offset + 8] = -1;
  out[offset + 9] = 1;
  out[offset + 10] = 1;
  out[offset + 11] = 0;

  // uWorldTransformMatrix: mat3x3<f32> (column-major: col0=[a,b,0], col1=[c,d,0], col2=[tx,ty,1])
  if (viewMatrix) {
    out[offset + 12] = viewMatrix.a;
    out[offset + 13] = viewMatrix.b;
    out[offset + 14] = 0;
    out[offset + 15] = 0;

    out[offset + 16] = viewMatrix.c;
    out[offset + 17] = viewMatrix.d;
    out[offset + 18] = 0;
    out[offset + 19] = 0;

    out[offset + 20] = viewMatrix.tx;
    out[offset + 21] = viewMatrix.ty;
    out[offset + 22] = 1;
    out[offset + 23] = 0;
  } else {
    out[offset + 12] = 1;
    out[offset + 13] = 0;
    out[offset + 14] = 0;
    out[offset + 15] = 0;

    out[offset + 16] = 0;
    out[offset + 17] = 1;
    out[offset + 18] = 0;
    out[offset + 19] = 0;

    out[offset + 20] = 0;
    out[offset + 21] = 0;
    out[offset + 22] = 1;
    out[offset + 23] = 0;
  }

  // uWorldColorAlpha: vec4<f32>
  out[offset + 24] = worldColorR;
  out[offset + 25] = worldColorG;
  out[offset + 26] = worldColorB;
  out[offset + 27] = worldColorA;

  // uResolution: vec2<f32> + 2 padding floats
  out[offset + 28] = safeW;
  out[offset + 29] = safeH;
  out[offset + 30] = 0;
  out[offset + 31] = 0;
}

/**
 * Caller-owned, zero-steady-state-allocation linear batch buffer for `tn_submit_frame`.
 * Supports standard 48B textured/colored meshes, 120B SDF UI boxes, multiple 256B-aligned
 * global uniform slots (views + screen-space UI), viewports, and scissors — all submitted
 * in a single `tn_submit_frame` FFI call per frame.
 */
export class NativeBatchBuffer {
  private uboCapSlots = 8;
  uboData: Float32Array;
  uboBytes: Uint8Array;
  uboWords: Uint32Array;
  spatialIndices = 0;
  private frameFloats = 0;

  private vtxCapVerts: number;
  private vtxBuffer: ArrayBuffer;
  private vtxF32: Float32Array;
  private vtxU32: Uint32Array;
  private vtxBytes: Uint8Array;

  private sdfCapVerts: number;
  private sdfBuffer: ArrayBuffer;
  private sdfF32: Float32Array;
  private sdfBytes: Uint8Array;

  private combinedVtxBytes = new Uint8Array(0);

  private idxCap: number;
  private idxData: Uint32Array;
  private idxBytes: Uint8Array;

  private cmdCap: number;
  private cmdData: Uint32Array;

  private _vtxCount = 0;
  private _sdfVtxCount = 0;
  private _idxCount = 0;
  private _quadCount = 0;
  private _cmdCount = 0;
  private _drawCalls = 0;

  private activeCmdOffset = -1;
  private activeShaderId = -1;
  private activeTexId = -1;
  private activeIsSdf = false;
  private activeGlobalsOffset = 0;

  constructor(initialQuads = 512, initialCommands = 64) {
    this.uboData = new Float32Array(this.uboCapSlots * GLOBALS_ALIGN_FLOATS);
    this.uboBytes = new Uint8Array(this.uboData.buffer);
    this.uboWords = new Uint32Array(this.uboData.buffer);

    this.vtxCapVerts = Math.max(64, initialQuads * 4);
    this.vtxBuffer = new ArrayBuffer(this.vtxCapVerts * VERTEX_STRIDE_BYTES);
    this.vtxF32 = new Float32Array(this.vtxBuffer);
    this.vtxU32 = new Uint32Array(this.vtxBuffer);
    this.vtxBytes = new Uint8Array(this.vtxBuffer);

    this.sdfCapVerts = 256;
    this.sdfBuffer = new ArrayBuffer(this.sdfCapVerts * SDF_VERTEX_STRIDE_BYTES);
    this.sdfF32 = new Float32Array(this.sdfBuffer);
    this.sdfBytes = new Uint8Array(this.sdfBuffer);

    this.idxCap = Math.max(96, initialQuads * 6);
    this.idxData = new Uint32Array(this.idxCap);
    this.idxBytes = new Uint8Array(this.idxData.buffer);

    this.cmdCap = Math.max(8, initialCommands);
    this.cmdData = new Uint32Array(this.cmdCap * CMD_STRIDE_WORDS);
  }

  get quadCount(): number {
    return this._quadCount;
  }

  get vertexCount(): number {
    return this._vtxCount + this._sdfVtxCount;
  }

  get indexCount(): number {
    return this._idxCount;
  }

  get commandCount(): number {
    return this._cmdCount;
  }

  /** Restore this projection after an offscreen UI pass. */
  get globalsOffset(): number {
    return this.activeGlobalsOffset;
  }

  get drawCalls(): number {
    return this._drawCalls;
  }

  get vertexBytes(): number {
    return this._vtxCount * VERTEX_STRIDE_BYTES + this._sdfVtxCount * SDF_VERTEX_STRIDE_BYTES;
  }

  get indexBytes(): number {
    return this._idxCount * 4;
  }

  get activeUboBytes(): number {
    const slots = Math.max(1, Math.ceil(this.frameFloats / GLOBALS_ALIGN_FLOATS));
    return slots * GLOBALS_ALIGN_BYTES;
  }

  get verticesF32(): Float32Array {
    return this.vtxF32;
  }

  get verticesU32(): Uint32Array {
    return this.vtxU32;
  }

  get indicesU32(): Uint32Array {
    return this.idxData;
  }

  get commandsU32(): Uint32Array {
    return this.cmdData;
  }

  reset(): void {
    this.frameFloats = 0;
    this.spatialIndices = 0;
    this._vtxCount = 0;
    this._sdfVtxCount = 0;
    this._idxCount = 0;
    this._quadCount = 0;
    this._cmdCount = 0;
    this._drawCalls = 0;
    this.activeCmdOffset = -1;
    this.activeShaderId = -1;
    this.activeTexId = -1;
    this.activeIsSdf = false;
    this.activeGlobalsOffset = 0;
  }

  private breakBatch(): void {
    this.activeCmdOffset = -1;
    this.activeShaderId = -1;
    this.activeTexId = -1;
    this.activeIsSdf = false;
  }

  private ensureUboSlots(slots: number): void {
    if (slots <= this.uboCapSlots) return;
    let nextCap = this.uboCapSlots;
    while (nextCap < slots) nextCap *= 2;
    const next = new Float32Array(nextCap * GLOBALS_ALIGN_FLOATS);
    next.set(this.uboData.subarray(0, this.frameFloats));
    this.uboCapSlots = nextCap;
    this.uboData = next;
    this.uboBytes = new Uint8Array(next.buffer);
    this.uboWords = new Uint32Array(next.buffer);
  }

  private ensureVtxCap(needed: number): void {
    if (needed <= this.vtxCapVerts) return;
    let nextCap = this.vtxCapVerts;
    while (nextCap < needed) nextCap *= 2;
    const nextBuf = new ArrayBuffer(nextCap * VERTEX_STRIDE_BYTES);
    const nextF32 = new Float32Array(nextBuf);
    nextF32.set(this.vtxF32.subarray(0, this._vtxCount * VERTEX_STRIDE_WORDS));
    this.vtxCapVerts = nextCap;
    this.vtxBuffer = nextBuf;
    this.vtxF32 = nextF32;
    this.vtxU32 = new Uint32Array(nextBuf);
    this.vtxBytes = new Uint8Array(nextBuf);
  }

  private ensureSdfCap(needed: number): void {
    if (needed <= this.sdfCapVerts) return;
    let nextCap = this.sdfCapVerts;
    while (nextCap < needed) nextCap *= 2;
    const nextBuf = new ArrayBuffer(nextCap * SDF_VERTEX_STRIDE_BYTES);
    const nextF32 = new Float32Array(nextBuf);
    nextF32.set(this.sdfF32.subarray(0, this._sdfVtxCount * SDF_VERTEX_STRIDE_FLOATS));
    this.sdfCapVerts = nextCap;
    this.sdfBuffer = nextBuf;
    this.sdfF32 = nextF32;
    this.sdfBytes = new Uint8Array(nextBuf);
  }

  private ensureIdxCap(needed: number): void {
    if (needed <= this.idxCap) return;
    let nextCap = this.idxCap;
    while (nextCap < needed) nextCap *= 2;
    const nextIdx = new Uint32Array(nextCap);
    nextIdx.set(this.idxData.subarray(0, this._idxCount));
    this.idxCap = nextCap;
    this.idxData = nextIdx;
    this.idxBytes = new Uint8Array(nextIdx.buffer);
  }

  private ensureCmdCap(needed: number): void {
    if (needed <= this.cmdCap) return;
    let nextCap = this.cmdCap;
    while (nextCap < needed) nextCap *= 2;
    const nextCmd = new Uint32Array(nextCap * CMD_STRIDE_WORDS);
    nextCmd.set(this.cmdData.subarray(0, this._cmdCount * CMD_STRIDE_WORDS));
    this.cmdCap = nextCap;
    this.cmdData = nextCmd;
  }

  /** Dynamic uniforms start at 256-byte offsets. Storage rows and instances can
   * occupy the gap before the next slot. All sizes and offsets here count floats. */
  reserveFrameData(floats: number, alignment = GLOBALS_ALIGN_FLOATS): number {
    const offset = Math.ceil(this.frameFloats / alignment) * alignment;
    const end = offset + floats;
    if (end > this.uboData.length) this.ensureUboSlots(Math.ceil(end / GLOBALS_ALIGN_FLOATS));
    this.frameFloats = end;
    return offset;
  }

  spatialCommand(kind: number, a = 0, b = 0, c = 0, d = 0, e = 0): number {
    this.breakBatch();
    this.ensureCmdCap(this._cmdCount + 1);
    const offset = this._cmdCount++ * CMD_STRIDE_WORDS;
    this.cmdData[offset] = kind;
    this.cmdData[offset + 1] = a;
    this.cmdData[offset + 2] = b;
    this.cmdData[offset + 3] = c;
    this.cmdData[offset + 4] = d;
    this.cmdData[offset + 5] = e;
    return offset;
  }

  countSpatial(draws: number, indices: number): void {
    this._drawCalls += draws;
    this.spatialIndices += indices;
  }

  /** Allocates a 256-byte-aligned `GlobalUniforms` slot and returns its byte offset. */
  pushGlobals(
    width: number,
    height: number,
    viewMatrix?: Readonly<Mat2d>,
    worldColorR = 1,
    worldColorG = 1,
    worldColorB = 1,
    worldColorA = 1,
  ): number {
    const offset = this.reserveFrameData(GLOBALS_UBO_FLOATS);
    writeGlobalUniforms(
      this.uboData,
      width,
      height,
      viewMatrix,
      worldColorR,
      worldColorG,
      worldColorB,
      worldColorA,
      offset,
    );
    return offset * 4;
  }

  /** Switches active `GlobalUniforms` dynamic UBO byte offset (256-byte aligned). */
  setGlobals(byteOffset: number): void {
    if (byteOffset === this.activeGlobalsOffset && this._cmdCount > 0) return;
    this.ensureCmdCap(this._cmdCount + 1);
    const off = this._cmdCount * CMD_STRIDE_WORDS;
    const c = this.cmdData;
    c[off] = CMD_KIND_SET_GLOBALS;
    c[off + 1] = byteOffset >>> 0;
    c[off + 2] = 0;
    c[off + 3] = 0;
    c[off + 4] = 0;
    c[off + 5] = 0;
    this._cmdCount += 1;
    this.activeGlobalsOffset = byteOffset;
    this.breakBatch();
  }

  /** Sets hardware render viewport in physical pixels. */
  setViewport(x: number, y: number, w: number, h: number): void {
    this.ensureCmdCap(this._cmdCount + 1);
    const off = this._cmdCount * CMD_STRIDE_WORDS;
    const c = this.cmdData;
    c[off] = CMD_KIND_SET_VIEWPORT;
    c[off + 1] = Math.max(0, Math.floor(x)) >>> 0;
    c[off + 2] = Math.max(0, Math.floor(y)) >>> 0;
    c[off + 3] = Math.max(1, Math.floor(w)) >>> 0;
    c[off + 4] = Math.max(1, Math.floor(h)) >>> 0;
    c[off + 5] = 0;
    this._cmdCount += 1;
    this.breakBatch();
  }

  /**
   * Allocates a 1280-byte (5 × 256B aligned) `CustomValues` uniform block inside the shared
   * UBO buffer and returns its byte offset.
   */
  pushCustomUniforms(
    texU0: number,
    texV0: number,
    texU1: number,
    texV1: number,
    texClampU0: number,
    texClampV0: number,
    texClampU1: number,
    texClampV1: number,
    mapU0: number,
    mapV0: number,
    mapU1: number,
    mapV1: number,
    mapClampU0: number,
    mapClampV0: number,
    mapClampU1: number,
    mapClampV1: number,
    trimU0: number,
    trimV0: number,
    trimU1: number,
    trimV1: number,
    flashR: number,
    flashG: number,
    flashB: number,
    flashA: number,
    sizeW: number,
    sizeH: number,
    time: number,
    wrapX: number,
    wrapY: number,
    params?: Float32Array,
    paramCount = 0,
    clampEdge = false,
  ): number {
    const base = this.reserveFrameData(CUSTOM_UBO_SLOTS * GLOBALS_ALIGN_FLOATS);
    const out = this.uboData;

    out[base + 0] = texU0;
    out[base + 1] = texV0;
    out[base + 2] = texU1 - texU0;
    out[base + 3] = texV1 - texV0;

    out[base + 4] = texClampU0;
    out[base + 5] = texClampV0;
    out[base + 6] = texClampU1;
    out[base + 7] = texClampV1;

    out[base + 8] = mapU0;
    out[base + 9] = mapV0;
    out[base + 10] = mapU1 - mapU0;
    out[base + 11] = mapV1 - mapV0;

    out[base + 12] = mapClampU0;
    out[base + 13] = mapClampV0;
    out[base + 14] = mapClampU1;
    out[base + 15] = mapClampV1;

    out[base + 16] = trimU0;
    out[base + 17] = trimV0;
    out[base + 18] = trimU1;
    out[base + 19] = trimV1;

    out[base + 20] = 0;
    out[base + 21] = 0;
    out[base + 22] = 1;
    out[base + 23] = 1;

    out[base + 24] = flashR;
    out[base + 25] = flashG;
    out[base + 26] = flashB;
    out[base + 27] = flashA;

    out[base + 28] = sizeW;
    out[base + 29] = sizeH;
    out[base + 30] = time;
    out[base + 31] = 0;

    out[base + 32] = wrapX;
    out[base + 33] = wrapY;
    out[base + 34] = clampEdge ? 1 : 0;
    out[base + 35] = 0;

    const count = params ? Math.min(paramCount, params.length, CUSTOM_UBO_MAX_FLOATS) : 0;
    for (let i = 0; i < count; i++) {
      out[base + 36 + i] = params![i]!;
    }
    if (count < CUSTOM_UBO_MAX_FLOATS) {
      out.fill(0, base + 36 + count, base + 36 + CUSTOM_UBO_MAX_FLOATS);
    }
    return base * 4;
  }

  /** Binds the custom material uniform slot and secondary `uMap` texture for subsequent custom draws. */
  setCustom(byteOffset: number, mapTexId: number = WHITE_TEX_ID): void {
    this.ensureCmdCap(this._cmdCount + 1);
    const off = this._cmdCount * CMD_STRIDE_WORDS;
    const c = this.cmdData;
    c[off] = CMD_KIND_SET_CUSTOM;
    c[off + 1] = byteOffset >>> 0;
    c[off + 2] = mapTexId >>> 0;
    c[off + 3] = 0;
    c[off + 4] = 0;
    c[off + 5] = 0;
    this._cmdCount += 1;
    this.breakBatch();
  }

  /**
   * Switches the active `wgpu::RenderPass` color attachment (`0` = main swapchain surface,
   * non-zero = offscreen `RenderTarget` texture ID). Breaks batch coalescing.
   */
  setRenderTarget(targetTexId: number, clearRgba = 0, shouldClear = true): void {
    this.ensureCmdCap(this._cmdCount + 1);
    const off = this._cmdCount * CMD_STRIDE_WORDS;
    const c = this.cmdData;
    c[off] = CMD_KIND_SET_RENDER_TARGET;
    c[off + 1] = targetTexId >>> 0;
    c[off + 2] = clearRgba >>> 0;
    c[off + 3] = shouldClear ? 1 : 0;
    c[off + 4] = 0;
    c[off + 5] = 0;
    this._cmdCount += 1;
    this.breakBatch();
  }

  /** Emits a hardware scissor rectangle in physical pixels. Breaks batch coalescing. */
  pushScissor(x: number, y: number, w: number, h: number): void {
    this.ensureCmdCap(this._cmdCount + 1);
    const off = this._cmdCount * CMD_STRIDE_WORDS;
    const c = this.cmdData;
    c[off] = CMD_KIND_SCISSOR;
    c[off + 1] = Math.max(0, Math.floor(x)) >>> 0;
    c[off + 2] = Math.max(0, Math.floor(y)) >>> 0;
    c[off + 3] = Math.max(0, Math.floor(w)) >>> 0;
    c[off + 4] = Math.max(0, Math.floor(h)) >>> 0;
    c[off + 5] = 0;
    this._cmdCount += 1;
    this.breakBatch();
  }

  /** Resets hardware scissor to the full render target. Breaks batch coalescing. */
  clearScissor(): void {
    this.ensureCmdCap(this._cmdCount + 1);
    const off = this._cmdCount * CMD_STRIDE_WORDS;
    const c = this.cmdData;
    c[off] = CMD_KIND_CLEAR_SCISSOR;
    c[off + 1] = 0;
    c[off + 2] = 0;
    c[off + 3] = 0;
    c[off + 4] = 0;
    c[off + 5] = 0;
    this._cmdCount += 1;
    this.breakBatch();
  }

  private recordDraw(
    shaderId: number,
    texId: number,
    firstIdx: number,
    indexCount: number,
    isSdf: boolean,
  ): void {
    if (
      this.activeCmdOffset >= 0 &&
      this.activeShaderId === shaderId &&
      this.activeTexId === texId &&
      this.activeIsSdf === isSdf
    ) {
      this.cmdData[this.activeCmdOffset + 4] =
        (this.cmdData[this.activeCmdOffset + 4]! + indexCount) >>> 0;
    } else {
      this.ensureCmdCap(this._cmdCount + 1);
      const cmdOff = this._cmdCount * CMD_STRIDE_WORDS;
      const c = this.cmdData;
      c[cmdOff] = CMD_KIND_DRAW_INDEXED;
      c[cmdOff + 1] = shaderId >>> 0;
      c[cmdOff + 2] = texId >>> 0;
      c[cmdOff + 3] = firstIdx >>> 0;
      c[cmdOff + 4] = indexCount >>> 0;
      // For SDF commands, word[5] is patched in submitTo to the SDF section byte offset.
      c[cmdOff + 5] = 0;
      this._cmdCount += 1;
      this._drawCalls += 1;
      this.activeCmdOffset = cmdOff;
      this.activeShaderId = shaderId;
      this.activeTexId = texId;
      this.activeIsSdf = isSdf;
    }
  }

  /** Appends one textured/colored quad (4 vertices, 6 indices) and coalesces matching draw calls. */
  pushQuad(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    x3: number,
    y3: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    u2: number,
    v2: number,
    u3: number,
    v3: number,
    r: number,
    g: number,
    b: number,
    a: number,
    shaderId: number,
    texId: number,
    pixelSnap = 0,
    additiveTag = 0,
    wash = 0,
  ): void {
    this.pushColoredQuad(
      x0,
      y0,
      x1,
      y1,
      x2,
      y2,
      x3,
      y3,
      u0,
      v0,
      u1,
      v1,
      u2,
      v2,
      u3,
      v3,
      r,
      g,
      b,
      a,
      r,
      g,
      b,
      a,
      r,
      g,
      b,
      a,
      r,
      g,
      b,
      a,
      shaderId,
      texId,
      pixelSnap,
      additiveTag,
      wash,
    );
  }

  /** Appends one quad with per-corner straight RGBA colors (used for text gradients and shaded quads). */
  pushColoredQuad(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    x3: number,
    y3: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    u2: number,
    v2: number,
    u3: number,
    v3: number,
    r0: number,
    g0: number,
    b0: number,
    a0: number,
    r1: number,
    g1: number,
    b1: number,
    a1: number,
    r2: number,
    g2: number,
    b2: number,
    a2: number,
    r3: number,
    g3: number,
    b3: number,
    a3: number,
    shaderId: number,
    texId: number,
    pixelSnap = 0,
    additiveTag = 0,
    wash = 0,
  ): void {
    const baseVtx = this._vtxCount;
    const firstIdx = this._idxCount;
    this.ensureVtxCap(baseVtx + 4);
    this.ensureIdxCap(firstIdx + 6);

    const f = this.vtxF32;
    const u = this.vtxU32;
    const snap = pixelSnap ? 1 : 0;
    const add = additiveTag ? 1 : 0;

    let o = baseVtx * VERTEX_STRIDE_WORDS;
    // v0
    f[o] = x0;
    f[o + 1] = y0;
    f[o + 2] = u0;
    f[o + 3] = v0;
    f[o + 4] = r0;
    f[o + 5] = g0;
    f[o + 6] = b0;
    f[o + 7] = a0;
    u[o + 8] = 0;
    u[o + 9] = snap;
    u[o + 10] = add;
    u[o + 11] = wash;
    o += VERTEX_STRIDE_WORDS;
    // v1
    f[o] = x1;
    f[o + 1] = y1;
    f[o + 2] = u1;
    f[o + 3] = v1;
    f[o + 4] = r1;
    f[o + 5] = g1;
    f[o + 6] = b1;
    f[o + 7] = a1;
    u[o + 8] = 0;
    u[o + 9] = snap;
    u[o + 10] = add;
    u[o + 11] = wash;
    o += VERTEX_STRIDE_WORDS;
    // v2
    f[o] = x2;
    f[o + 1] = y2;
    f[o + 2] = u2;
    f[o + 3] = v2;
    f[o + 4] = r2;
    f[o + 5] = g2;
    f[o + 6] = b2;
    f[o + 7] = a2;
    u[o + 8] = 0;
    u[o + 9] = snap;
    u[o + 10] = add;
    u[o + 11] = wash;
    o += VERTEX_STRIDE_WORDS;
    // v3
    f[o] = x3;
    f[o + 1] = y3;
    f[o + 2] = u3;
    f[o + 3] = v3;
    f[o + 4] = r3;
    f[o + 5] = g3;
    f[o + 6] = b3;
    f[o + 7] = a3;
    u[o + 8] = 0;
    u[o + 9] = snap;
    u[o + 10] = add;
    u[o + 11] = wash;

    const idx = this.idxData;
    idx[firstIdx] = baseVtx;
    idx[firstIdx + 1] = baseVtx + 1;
    idx[firstIdx + 2] = baseVtx + 2;
    idx[firstIdx + 3] = baseVtx;
    idx[firstIdx + 4] = baseVtx + 2;
    idx[firstIdx + 5] = baseVtx + 3;

    this._vtxCount = baseVtx + 4;
    this._idxCount = firstIdx + 6;
    this._quadCount += 1;

    this.recordDraw(shaderId, texId, firstIdx, 6, false);
  }

  /**
   * Appends an arbitrary indexed triangle mesh (e.g. `@takten/shapes`, `NineSlice`, `UiNode.drawing`,
   * vector `Icon`), transforming each vertex by affine matrix `(mA, mB, mC, mD, mTx, mTy)` and
   * optionally multiplying per-vertex packed `0xRRGGBBAA` colors.
   */
  pushMesh(
    positions: ArrayLike<number>,
    uvs: ArrayLike<number> | undefined,
    indices: ArrayLike<number>,
    mA: number,
    mB: number,
    mC: number,
    mD: number,
    mTx: number,
    mTy: number,
    r: number,
    g: number,
    b: number,
    a: number,
    shaderId: number,
    texId: number,
    colors?: ArrayLike<number>,
    additiveTag = 0,
    wash = 0,
  ): void {
    const vCount = (positions.length / 2) | 0;
    const iCount = indices.length;
    if (vCount === 0 || iCount === 0) return;

    const baseVtx = this._vtxCount;
    const firstIdx = this._idxCount;
    this.ensureVtxCap(baseVtx + vCount);
    this.ensureIdxCap(firstIdx + iCount);

    const f = this.vtxF32;
    const u = this.vtxU32;
    const add = additiveTag ? 1 : 0;

    let o = baseVtx * VERTEX_STRIDE_WORDS;
    for (let i = 0; i < vCount; i++) {
      const lx = positions[i * 2]!;
      const ly = positions[i * 2 + 1]!;
      f[o] = mA * lx + mC * ly + mTx;
      f[o + 1] = mB * lx + mD * ly + mTy;
      f[o + 2] = uvs ? uvs[i * 2]! : 0.5;
      f[o + 3] = uvs ? uvs[i * 2 + 1]! : 0.5;
      if (colors && i < colors.length) {
        const packed = colors[i]! >>> 0;
        // MeshData vertex colors are packed 0xAABBGGRR or 0xRRGGBBAA? Check MeshWriter: 0xRRGGBBAA!
        const cr = ((packed >>> 24) & 0xff) / 255;
        const cg = ((packed >>> 16) & 0xff) / 255;
        const cb = ((packed >>> 8) & 0xff) / 255;
        const ca = (packed & 0xff) / 255;
        f[o + 4] = r * cr;
        f[o + 5] = g * cg;
        f[o + 6] = b * cb;
        f[o + 7] = a * ca;
      } else {
        f[o + 4] = r;
        f[o + 5] = g;
        f[o + 6] = b;
        f[o + 7] = a;
      }
      u[o + 8] = 0;
      u[o + 9] = 0;
      u[o + 10] = add;
      u[o + 11] = wash;
      o += VERTEX_STRIDE_WORDS;
    }

    const idx = this.idxData;
    for (let i = 0; i < iCount; i++) {
      idx[firstIdx + i] = (baseVtx + indices[i]!) >>> 0;
    }

    this._vtxCount = baseVtx + vCount;
    this._idxCount = firstIdx + iCount;
    this.recordDraw(shaderId, texId, firstIdx, iCount, false);
  }

  /** Appends one analytical SDF UI quad (rounded box, border, gradient, soft drop shadow or arc). */
  pushSdfQuad(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    x3: number,
    y3: number,
    lx0: number,
    ly0: number,
    lx1: number,
    ly1: number,
    lx2: number,
    ly2: number,
    lx3: number,
    ly3: number,
    halfW: number,
    halfH: number,
    rTL: number,
    rTR: number,
    rBR: number,
    rBL: number,
    bT: number,
    bR: number,
    bB: number,
    bL: number,
    fillR: number,
    fillG: number,
    fillB: number,
    fillA: number,
    fill2R: number,
    fill2G: number,
    fill2B: number,
    fill2A: number,
    borderR: number,
    borderG: number,
    borderB: number,
    borderA: number,
    gradCos: number,
    gradSin: number,
    shadowBlur: number,
    mode: number,
  ): void {
    const baseSdf = this._sdfVtxCount;
    const firstIdx = this._idxCount;
    this.ensureSdfCap(baseSdf + 4);
    this.ensureIdxCap(firstIdx + 6);

    const f = this.sdfF32;
    let o = baseSdf * SDF_VERTEX_STRIDE_FLOATS;
    f[o] = x0;
    f[o + 1] = y0;
    f[o + 2] = lx0;
    f[o + 3] = ly0;
    f[o + SDF_VERTEX_STRIDE_FLOATS] = x1;
    f[o + SDF_VERTEX_STRIDE_FLOATS + 1] = y1;
    f[o + SDF_VERTEX_STRIDE_FLOATS + 2] = lx1;
    f[o + SDF_VERTEX_STRIDE_FLOATS + 3] = ly1;
    f[o + 2 * SDF_VERTEX_STRIDE_FLOATS] = x2;
    f[o + 2 * SDF_VERTEX_STRIDE_FLOATS + 1] = y2;
    f[o + 2 * SDF_VERTEX_STRIDE_FLOATS + 2] = lx2;
    f[o + 2 * SDF_VERTEX_STRIDE_FLOATS + 3] = ly2;
    f[o + 3 * SDF_VERTEX_STRIDE_FLOATS] = x3;
    f[o + 3 * SDF_VERTEX_STRIDE_FLOATS + 1] = y3;
    f[o + 3 * SDF_VERTEX_STRIDE_FLOATS + 2] = lx3;
    f[o + 3 * SDF_VERTEX_STRIDE_FLOATS + 3] = ly3;
    for (let k = 0; k < 4; k++) {
      f[o + 4] = halfW;
      f[o + 5] = halfH;
      f[o + 6] = rTL;
      f[o + 7] = rTR;
      f[o + 8] = rBR;
      f[o + 9] = rBL;
      f[o + 10] = bT;
      f[o + 11] = bR;
      f[o + 12] = bB;
      f[o + 13] = bL;
      f[o + 14] = fillR;
      f[o + 15] = fillG;
      f[o + 16] = fillB;
      f[o + 17] = fillA;
      f[o + 18] = fill2R;
      f[o + 19] = fill2G;
      f[o + 20] = fill2B;
      f[o + 21] = fill2A;
      f[o + 22] = borderR;
      f[o + 23] = borderG;
      f[o + 24] = borderB;
      f[o + 25] = borderA;
      f[o + 26] = gradCos;
      f[o + 27] = gradSin;
      f[o + 28] = shadowBlur;
      f[o + 29] = mode;
      o += SDF_VERTEX_STRIDE_FLOATS;
    }

    const idx = this.idxData;
    idx[firstIdx] = baseSdf;
    idx[firstIdx + 1] = baseSdf + 1;
    idx[firstIdx + 2] = baseSdf + 2;
    idx[firstIdx + 3] = baseSdf;
    idx[firstIdx + 4] = baseSdf + 2;
    idx[firstIdx + 5] = baseSdf + 3;

    this._sdfVtxCount = baseSdf + 4;
    this._idxCount = firstIdx + 6;
    this._quadCount += 1;
    this.recordDraw(BUILTIN_SHADER_UI_SDF, 0, firstIdx, 6, true);
  }

  /** Submits the complete accumulated frame to `libtakten_native` in one FFI call. */
  submitTo(
    bindings: NativeHostBindings,
    hostPtr: NativeHostPtr,
    clearR: number,
    clearG: number,
    clearB: number,
    clearA: number,
    canvasWidth: number,
    canvasHeight: number,
  ): number {
    const stdBytesLen = this._vtxCount * VERTEX_STRIDE_BYTES;
    const sdfBytesLen = this._sdfVtxCount * SDF_VERTEX_STRIDE_BYTES;

    let vtxSlice: Uint8Array;
    if (sdfBytesLen === 0) {
      vtxSlice = this.vtxBytes.subarray(0, stdBytesLen);
    } else {
      // Align SDF section to 8 bytes (stdBytesLen is already a multiple of 48).
      const sdfOffset = stdBytesLen;
      const total = sdfOffset + sdfBytesLen;
      if (this.combinedVtxBytes.byteLength < total) {
        this.combinedVtxBytes = new Uint8Array(
          Math.max(total, this.combinedVtxBytes.byteLength * 2),
        );
      }
      if (stdBytesLen > 0) {
        this.combinedVtxBytes.set(this.vtxBytes.subarray(0, stdBytesLen), 0);
      }
      this.combinedVtxBytes.set(this.sdfBytes.subarray(0, sdfBytesLen), sdfOffset);
      // Patch SDF draw commands' word[5] to the SDF vertex section byte offset.
      const c = this.cmdData;
      for (let i = 0; i < this._cmdCount; i++) {
        const off = i * CMD_STRIDE_WORDS;
        if (c[off] === CMD_KIND_DRAW_INDEXED && c[off + 1] === BUILTIN_SHADER_UI_SDF) {
          c[off + 5] = sdfOffset >>> 0;
        }
      }
      vtxSlice = this.combinedVtxBytes.subarray(0, total);
    }

    const uboSlice = this.uboBytes.subarray(0, this.activeUboBytes);
    const idxSlice = this.idxBytes.subarray(0, this._idxCount * 4);
    return bindings.submitFrame(
      hostPtr,
      clearR,
      clearG,
      clearB,
      clearA,
      uboSlice,
      vtxSlice,
      idxSlice,
      this.cmdData,
      this._cmdCount,
      canvasWidth,
      canvasHeight,
    );
  }
}
