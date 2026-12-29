import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import nodeProcess from "node:process";

const hostProcess = nodeProcess as unknown as {
  readonly platform: string;
  readonly execPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
};

import type { FrameClock } from "@takten/core";
import { logger } from "@takten/log";
import { Context, Effect, Layer, SubscriptionRef } from "effect";

import { DownloadError, downloadError, statusError } from "./downloadError";
import { Emitter, type Unsubscribe } from "./emitter";
import { FontError, PlatformError, WasmError } from "./errors";
import { createFetchHttpSend } from "./fetchHttp";
import { checkFrameRate } from "./frameLimit";
import { WebGL2Error } from "./graphics";
import { setSubscriptionRefUnsafe } from "./retries";
import {
  createCapabilityTracker,
  createTextInput,
  NO_AUDIO_INTERRUPTION,
  sameViewport,
} from "./shared";
import { createSocket, createSocketSet, type SocketSink, type SocketTransport } from "./socket";
import {
  Platform,
  type DeviceTier,
  type DisplayMetrics,
  type GamepadSnapshot,
  type PlatformApi,
  type PlatformHttpSend,
  type RawInputEvent,
  type Viewport,
} from "./types";

const log = logger("platform");

/** Shared C ABI version enforced by `openNativeBindings()` via `tn_abi_version()`. */
export const TAKTEN_NATIVE_ABI_VERSION = 9;

export const NATIVE_EVENT = {
  Quit: 1,
  KeyDown: 2,
  KeyUp: 3,
  MouseMotion: 4,
  MouseButton: 5,
  MouseWheel: 6,
  Resized: 7,
  Focus: 8,
  TextInput: 9,
  GamepadAxis: 10,
  GamepadButton: 11,
  GamepadConnected: 12,
} as const;

export const NATIVE_PRESENT_MODE = {
  fifo: 0,
  immediate: 1,
  mailbox: 2,
} as const;

/** Frame command kind for switching the active wgpu render pass target (`0` = swapchain surface). */
export const CMD_SET_RENDER_TARGET = 6;

export type NativePresentMode = keyof typeof NATIVE_PRESENT_MODE;

export type NativeHostPtr = Pointer | number | bigint;

/**
 * Shared C ABI v9 bindings exported by `libtakten_native.{dylib,so,dll}`.
 * Typed-array arguments map directly to caller-owned buffers with zero per-item copying.
 */
export interface NativeHostBindings {
  abiVersion?(): number;
  init(
    width: number,
    height: number,
    title: string,
    presentMode: number,
    errBuf: Uint8Array,
  ): NativeHostPtr | null;
  lastError(host: NativeHostPtr, outBuf: Uint8Array): number;
  windowInfo(host: NativeHostPtr, outF32: Float32Array): void;
  setTitle(host: NativeHostPtr, title: string): void;
  setFullscreen(host: NativeHostPtr, fullscreen: boolean): void;
  setPresentMode(host: NativeHostPtr, presentMode: number): void;
  pollEvents(
    host: NativeHostPtr,
    outI32: Int32Array,
    maxEvents: number,
    textBuf: Uint8Array,
  ): number;
  setRelativeMouseMode(host: NativeHostPtr, enabled: boolean): boolean;
  setTextInput(
    host: NativeHostPtr,
    active: boolean,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void;
  clipboardGet(host: NativeHostPtr, outBuf: Uint8Array): number;
  clipboardSet(host: NativeHostPtr, text: string): void;
  registerShader(host: NativeHostPtr, id: number, wgslBytes: Uint8Array, flags: number): number;
  prepareSpatial?(host: NativeHostPtr, program: number, wgsl: Uint8Array, modes: number): number;
  prepareSpatialPost?(
    host: NativeHostPtr,
    pass: number,
    source: Uint8Array,
    tables?: Uint8Array,
  ): number;
  uploadSpatialProbes?(host: NativeHostPtr, id: number, rows: Float32Array): number;
  destroySpatialProbes?(host: NativeHostPtr, id: number): void;
  /** Resident color, depth and local shadow bytes. Optional slots report image storage and the scaled canvas share of color bytes. */
  spatialTargetBytes?(host: NativeHostPtr, out: Float64Array): number;
  /** 17 shadow statistics, then optional decal preparation draws. 1 means no submitted view. */
  spatialShadowStats?(host: NativeHostPtr, cameraByteOffset: number, out: Uint32Array): number;
  /** Nine linear RGB values for the original, one light disabled, and its shadow bypassed.
   * Pass 0xffffffff for the original alone. A 14-float output adds the nearest opaque
   * world shading normal, positive view depth and flags (present, receives shadow, unlit,
   * custom). A 17-float output adds the geometric normal and replaces depth with float32. */
  readbackSpatialLighting?(
    host: NativeHostPtr,
    cameraByteOffset: number,
    lightIndex: number,
    x: number,
    y: number,
    out: Float32Array,
  ): number;
  uploadSpatialMesh?(
    host: NativeHostPtr,
    mesh: number,
    vertices: Uint8Array,
    indices: Uint32Array,
    layout: number,
  ): number;
  uploadSpatialIndices?(
    host: NativeHostPtr,
    mesh: number,
    source: number,
    indices: Uint32Array,
  ): number;
  destroySpatialMesh?(host: NativeHostPtr, mesh: number): void;
  disposeSpatial?(host: NativeHostPtr): void;
  uploadTexture(
    host: NativeHostPtr,
    texId: number,
    rgba: Uint8Array,
    width: number,
    height: number,
    linear: boolean,
    material?:
      | { readonly kind: "srgba" | "layers"; readonly layers: number }
      | { readonly kind: "model"; readonly mipLevels: number },
  ): number;
  uploadImageBytes?(
    host: NativeHostPtr,
    texId: number,
    bytes: Uint8Array,
    linear: boolean,
    premultiply: boolean,
    cropX: number,
    cropY: number,
    cropW: number,
    cropH: number,
    outWH: Uint32Array,
  ): number;
  createRenderTarget?(host: NativeHostPtr, texId: number, width: number, height: number): number;
  destroyTexture(host: NativeHostPtr, texId: number): void;
  /** 0 presented, 1 quit, 2 offscreen only (including an empty batch), negative on failure. */
  submitFrame(
    host: NativeHostPtr,
    clearR: number,
    clearG: number,
    clearB: number,
    clearA: number,
    ubo: Uint8Array,
    vtx: Uint8Array,
    idx: Uint8Array,
    cmds: Uint32Array,
    cmdCount: number,
    canvasWidth: number,
    canvasHeight: number,
  ): number;
  readbackRgba(host: NativeHostPtr, outBuf: Uint8Array, outWH: Uint32Array): number;
  readbackPng?(host: NativeHostPtr, outBuf: Uint8Array): number;
  fontLoad?(host: NativeHostPtr, alias: string, bytes: Uint8Array, outFamily: Uint8Array): number;
  textMeasure?(
    host: NativeHostPtr,
    family: string,
    weight: number,
    italic: boolean,
    sizePx: number,
    textBytes: Uint8Array,
    outF32: Float32Array,
  ): number;
  glyphRaster?(
    host: NativeHostPtr,
    family: string,
    weight: number,
    italic: boolean,
    sizePx: number,
    outlinePx: number,
    textBytes: Uint8Array,
    outF32: Float32Array,
  ): number;
  textAtlasGeneration?(host: NativeHostPtr): number;
  free(host: NativeHostPtr): void;
  audioInit(host: NativeHostPtr): number;
  audioLoadBytes(host: NativeHostPtr, soundId: number, bytes: Uint8Array): number;
  audioUnload(host: NativeHostPtr, soundId: number): void;
  audioSoundDuration?(host: NativeHostPtr, soundId: number): number;
  audioDrainFinishedVoices?(host: NativeHostPtr, outIds: Uint32Array): number;
  audioSetBusParent?(host: NativeHostPtr, busId: number, parentId: number): void;
  audioPlay(
    host: NativeHostPtr,
    voiceId: number,
    soundId: number,
    busId: number,
    volume: number,
    pan: number,
    pitch: number,
    loop: boolean,
    fadeSec: number,
    fromSec: number,
    loopStartSec: number,
    endSec: number,
  ): number;
  audioSetVoice(
    host: NativeHostPtr,
    voiceId: number,
    volume: number,
    pan: number,
    pitch: number,
    seconds: number,
  ): void;
  audioStopVoice(host: NativeHostPtr, voiceId: number, fadeSec: number, delaySec?: number): void;
  audioSeekVoice(host: NativeHostPtr, voiceId: number, seconds: number): void;
  audioVoicePos(host: NativeHostPtr, voiceId: number): number;
  audioSetBusGain(host: NativeHostPtr, busId: number, gain: number, seconds: number): void;
  audioSetBusEffects(
    host: NativeHostPtr,
    busId: number,
    effects: Float32Array,
    seconds: number,
  ): number;
  audioSetSuspended(host: NativeHostPtr, suspended: boolean): void;
}

export interface NativeWindowInfo {
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly refreshHz: number;
}

export interface NativeHostHandle {
  readonly bindings: NativeHostBindings;
  readonly ptr: NativeHostPtr;
  readonly quitRequested: boolean;
  windowInfo(): NativeWindowInfo;
  pollEvents(): void;
  setTitle(title: string): void;
  setFullscreen(fullscreen: boolean): void;
  setPresentMode(mode: NativePresentMode): void;
  onQuit(listener: () => void): Unsubscribe;
  lastError(): string;
  /** Measures shaped text advance, ascent, and descent in pixels via Rust `cosmic-text`. */
  measureText(
    family: string,
    weight: number,
    italic: boolean,
    sizePx: number,
    text: string,
  ): { readonly advance: number; readonly ascent: number; readonly descent: number } | undefined;
  /** Rasterizes a grapheme into the GPU glyph atlas (`tex_id = 1`) and returns UV/placement metrics. */
  rasterGlyph(
    family: string,
    weight: number,
    italic: boolean,
    sizePx: number,
    outlinePx: number,
    text: string,
    outF32: Float32Array,
  ): boolean;
  /** Monotonic generation of the GPU glyph atlas (increments if repacked). */
  atlasGeneration(): number;
  /** Allocates or resizes an offscreen GPU render-target texture (`texId >= 2`). */
  createRenderTarget(texId: number, width: number, height: number): boolean;
}

export class NativeHost extends Context.Service<NativeHost, NativeHostHandle>()(
  "@takten/platform/NativeHost",
) {}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function cstringBytes(text: string): Uint8Array {
  const encoded = textEncoder.encode(text);
  const out = new Uint8Array(encoded.length + 1);
  out.set(encoded);
  return out;
}

function readUtf8(buf: Uint8Array, len: number): string {
  const clamped = Math.max(0, Math.min(buf.byteLength, len));
  return clamped === 0 ? "" : textDecoder.decode(buf.subarray(0, clamped));
}

function ptrOrNull(bytes: Uint8Array): Pointer | null {
  return bytes.byteLength > 0 ? ptr(bytes) : null;
}

function nativeLibFilename(): string {
  switch (hostProcess.platform) {
    case "darwin":
      return "libtakten_native.dylib";
    case "win32":
      return "takten_native.dll";
    default:
      return "libtakten_native.so";
  }
}

export function resolveNativeLibraryPath(override?: string): string {
  if (override) return override;
  const fromEnv = hostProcess.env["TAKTEN_NATIVE_LIB"];
  if (fromEnv) return fromEnv;
  const libName = nativeLibFilename();
  return join(dirname(hostProcess.execPath), libName);
}

function checkNativeVersion(version: number, source: string) {
  if (version !== TAKTEN_NATIVE_ABI_VERSION)
    throw new Error(
      `[platform/native] ABI version mismatch for "${source}": expected ${TAKTEN_NATIVE_ABI_VERSION}, got ${version}`,
    );
}

/**
 * Opens `libtakten_native.{dylib,so,dll}` via `bun:ffi` using Shared C ABI v9.
 * Verifies `tn_abi_version()` on open so ABI mismatches fail explicitly.
 * Calling this is the sole place `bun:ffi` is invoked for the native host.
 */
export function openNativeBindings(libPath?: string): NativeHostBindings & Disposable {
  const resolved = resolveNativeLibraryPath(libPath);
  // Resolve the version first. An older library can lack newer symbols altogether.
  const guard = dlopen(resolved, { tn_abi_version: { args: [], returns: FFIType.u32 } });
  try {
    const version = guard.symbols.tn_abi_version();
    checkNativeVersion(version, resolved);
    return bindNativeLibrary(resolved, version);
  } finally {
    guard.close();
  }
}

function bindNativeLibrary(resolved: string, version: number): NativeHostBindings & Disposable {
  const ffiUsize = (FFIType as unknown as { readonly usize: typeof FFIType.u64 }).usize;
  const lib = dlopen(resolved, {
    tn_init: {
      args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, ffiUsize],
      returns: FFIType.ptr,
    },
    tn_last_error: {
      args: [FFIType.ptr, FFIType.ptr, ffiUsize],
      returns: ffiUsize,
    },
    tn_window_info: {
      args: [FFIType.ptr, FFIType.ptr],
      returns: FFIType.void,
    },
    tn_set_title: {
      args: [FFIType.ptr, FFIType.ptr],
      returns: FFIType.void,
    },
    tn_set_fullscreen: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.void,
    },
    tn_set_present_mode: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.void,
    },
    tn_poll_events: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, ffiUsize],
      returns: FFIType.u32,
    },
    tn_set_relative_mouse_mode: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.u32,
    },
    tn_set_text_input: {
      args: [FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i32],
      returns: FFIType.void,
    },
    tn_clipboard_get: {
      args: [FFIType.ptr, FFIType.ptr, ffiUsize],
      returns: ffiUsize,
    },
    tn_clipboard_set: {
      args: [FFIType.ptr, FFIType.ptr],
      returns: FFIType.void,
    },
    tn_register_shader: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, ffiUsize, FFIType.u32],
      returns: FFIType.i32,
    },
    tn_prepare_spatial: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, ffiUsize, FFIType.u32],
      returns: FFIType.i32,
    },
    tn_prepare_spatial_post: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, ffiUsize, FFIType.ptr, ffiUsize],
      returns: FFIType.i32,
    },
    tn_upload_spatial_probes: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, ffiUsize],
      returns: FFIType.i32,
    },
    tn_destroy_spatial_probes: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.void,
    },
    tn_spatial_target_bytes: {
      args: [FFIType.ptr, FFIType.ptr, ffiUsize],
      returns: FFIType.i32,
    },
    tn_spatial_shadow_stats: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, ffiUsize],
      returns: FFIType.i32,
    },
    tn_readback_spatial_sample: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
        ffiUsize,
      ],
      returns: FFIType.i32,
    },
    tn_upload_spatial_mesh: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, ffiUsize, FFIType.ptr, ffiUsize, FFIType.u32],
      returns: FFIType.i32,
    },
    tn_upload_spatial_indices: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, ffiUsize],
      returns: FFIType.i32,
    },
    tn_destroy_spatial_mesh: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.void,
    },
    tn_dispose_spatial: { args: [FFIType.ptr], returns: FFIType.void },
    tn_upload_texture: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.ptr,
        ffiUsize,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
      ],
      returns: FFIType.i32,
    },
    tn_create_render_target: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u32],
      returns: FFIType.i32,
    },
    tn_destroy_texture: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.void,
    },
    tn_submit_frame: {
      args: [
        FFIType.ptr,
        FFIType.f32,
        FFIType.f32,
        FFIType.f32,
        FFIType.f32,
        FFIType.ptr,
        ffiUsize,
        FFIType.ptr,
        ffiUsize,
        FFIType.ptr,
        ffiUsize,
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
      ],
      returns: FFIType.i32,
    },
    tn_readback_rgba: {
      args: [FFIType.ptr, FFIType.ptr, ffiUsize, FFIType.ptr],
      returns: FFIType.i32,
    },
    tn_free: {
      args: [FFIType.ptr],
      returns: FFIType.void,
    },
    tn_audio_init: {
      args: [FFIType.ptr],
      returns: FFIType.i32,
    },
    tn_audio_load_bytes: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, ffiUsize],
      returns: FFIType.i32,
    },
    tn_audio_unload: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.void,
    },
    tn_audio_sound_duration: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.f32,
    },
    tn_audio_drain_finished_voices: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.u32],
      returns: FFIType.u32,
    },
    tn_audio_set_bus_parent: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u32],
      returns: FFIType.void,
    },
    tn_audio_play: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.f32,
        FFIType.f32,
        FFIType.f32,
        FFIType.u32,
        FFIType.f32,
        FFIType.f32,
        FFIType.f32,
        FFIType.f32,
      ],
      returns: FFIType.i32,
    },
    tn_audio_set_voice: {
      args: [FFIType.ptr, FFIType.u32, FFIType.f32, FFIType.f32, FFIType.f32, FFIType.f32],
      returns: FFIType.void,
    },
    tn_audio_stop_voice: {
      args: [FFIType.ptr, FFIType.u32, FFIType.f32, FFIType.f32],
      returns: FFIType.void,
    },
    tn_audio_seek_voice: {
      args: [FFIType.ptr, FFIType.u32, FFIType.f32],
      returns: FFIType.void,
    },
    tn_audio_voice_pos: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.f32,
    },
    tn_audio_set_bus_gain: {
      args: [FFIType.ptr, FFIType.u32, FFIType.f32, FFIType.f32],
      returns: FFIType.void,
    },
    tn_audio_set_bus_effects: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, ffiUsize, FFIType.f32],
      returns: FFIType.i32,
    },
    tn_audio_set_suspended: {
      args: [FFIType.ptr, FFIType.u32],
      returns: FFIType.void,
    },
    tn_upload_image_bytes: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.ptr,
        ffiUsize,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
      ],
      returns: FFIType.i32,
    },
    tn_readback_png: {
      args: [FFIType.ptr, FFIType.ptr, ffiUsize],
      returns: FFIType.i32,
    },
    tn_font_load: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, ffiUsize, FFIType.ptr, ffiUsize],
      returns: FFIType.i32,
    },
    tn_text_measure: {
      args: [
        FFIType.ptr,
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.f32,
        FFIType.ptr,
        ffiUsize,
        FFIType.ptr,
      ],
      returns: FFIType.i32,
    },
    tn_glyph_raster: {
      args: [
        FFIType.ptr,
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.f32,
        FFIType.f32,
        FFIType.ptr,
        ffiUsize,
        FFIType.ptr,
      ],
      returns: FFIType.i32,
    },
    tn_text_atlas_generation: {
      args: [FFIType.ptr],
      returns: FFIType.u32,
    },
  });
  const s = lib.symbols;

  return {
    [Symbol.dispose]: () => lib.close(),
    abiVersion: () => version,
    init(width, height, title, presentMode, errBuf) {
      const titleBytes = cstringBytes(title);
      const handle = s.tn_init(
        width >>> 0,
        height >>> 0,
        ptr(titleBytes),
        presentMode >>> 0,
        ptr(errBuf),
        errBuf.byteLength,
      );
      return handle === null || handle === 0 || handle === 0n ? null : handle;
    },
    lastError: (host, outBuf) =>
      Number(s.tn_last_error(host as Pointer, ptr(outBuf), outBuf.byteLength)),
    windowInfo: (host, outF32) => {
      s.tn_window_info(host as Pointer, ptr(outF32));
    },
    setTitle: (host, title) => {
      const titleBytes = cstringBytes(title);
      s.tn_set_title(host as Pointer, ptr(titleBytes));
    },
    setFullscreen: (host, fullscreen) => {
      s.tn_set_fullscreen(host as Pointer, fullscreen ? 1 : 0);
    },
    setPresentMode: (host, presentMode) => {
      s.tn_set_present_mode(host as Pointer, presentMode >>> 0);
    },
    pollEvents: (host, outI32, maxEvents, textBuf) =>
      s.tn_poll_events(
        host as Pointer,
        ptr(outI32),
        maxEvents >>> 0,
        ptr(textBuf),
        textBuf.byteLength,
      ),
    setRelativeMouseMode: (host, enabled) =>
      s.tn_set_relative_mouse_mode(host as Pointer, enabled ? 1 : 0) !== 0,
    setTextInput: (host, active, x, y, w, h) => {
      s.tn_set_text_input(host as Pointer, active ? 1 : 0, x | 0, y | 0, w | 0, h | 0);
    },
    clipboardGet: (host, outBuf) =>
      Number(s.tn_clipboard_get(host as Pointer, ptr(outBuf), outBuf.byteLength)),
    clipboardSet: (host, text) => {
      const textBytes = cstringBytes(text);
      s.tn_clipboard_set(host as Pointer, ptr(textBytes));
    },
    registerShader: (host, id, wgslBytes, flags) =>
      s.tn_register_shader(
        host as Pointer,
        id >>> 0,
        ptrOrNull(wgslBytes),
        wgslBytes.byteLength,
        flags >>> 0,
      ),
    prepareSpatial: (host, program, wgsl, modes) =>
      s.tn_prepare_spatial(host as Pointer, program, ptrOrNull(wgsl), wgsl.byteLength, modes),
    prepareSpatialPost: (host, pass, source, tables) =>
      s.tn_prepare_spatial_post(
        host as Pointer,
        pass,
        ptrOrNull(source),
        source.byteLength,
        tables ? ptrOrNull(tables) : null,
        tables?.byteLength ?? 0,
      ),
    uploadSpatialProbes: (host, id, rows) =>
      s.tn_upload_spatial_probes(
        host as Pointer,
        id,
        rows.length ? ptr(rows) : null,
        rows.byteLength,
      ),
    destroySpatialProbes: (host, id) => s.tn_destroy_spatial_probes(host as Pointer, id),
    spatialTargetBytes: (host, out) =>
      s.tn_spatial_target_bytes(host as Pointer, out.length ? ptr(out) : null, out.length),
    spatialShadowStats: (host, offset, out) =>
      s.tn_spatial_shadow_stats(host as Pointer, offset, out.length ? ptr(out) : null, out.length),
    readbackSpatialLighting(host, offset, light, x, y, out) {
      if (out.length < 9) throw new RangeError("Spatial lighting requires nine RGB values");
      const bytes = new Uint8Array(out.length >= 17 ? 42 : out.length >= 14 ? 33 : 24);
      const status = s.tn_readback_spatial_sample(
        host as Pointer,
        offset,
        light,
        x,
        y,
        ptr(bytes),
        bytes.byteLength,
      );
      if (status !== 0) return status;
      // Each RGBA16Float texel occupies eight bytes, followed by an optional R8Unorm flag.
      const pixels = new DataView(bytes.buffer) as DataView & {
        getFloat16(byteOffset: number, littleEndian: boolean): number;
      };
      for (let i = 0; i < 3; i++) {
        for (let c = 0; c < 3; c++) out[i * 3 + c] = pixels.getFloat16(i * 8 + c * 2, true);
      }
      if (out.length >= 14) {
        for (let i = 0; i < 4; i++) out[9 + i] = pixels.getFloat16(24 + i * 2, true);
        out[13] = pixels.getUint8(32);
      }
      if (out.length >= 17) {
        if (!(pixels.getUint8(32) & 1)) {
          out.fill(0, 14, 17);
          return 0;
        }
        // Unfold the signed octahedral coordinates of the geometric normal.
        let x = pixels.getFloat16(33, true);
        let y = pixels.getFloat16(35, true);
        const z = 1 - Math.abs(x) - Math.abs(y);
        if (z < 0) {
          x += x < 0 ? -z : z;
          y += y < 0 ? -z : z;
        }
        const scale = 1 / Math.sqrt(x * x + y * y + z * z);
        out[14] = x * scale;
        out[15] = y * scale;
        out[16] = z * scale;
        // The exponent and two exact integer halves of the significand
        // preserve positive float32 depths beyond the range of float16.
        const high = pixels.getFloat16(37, true);
        const low = pixels.getFloat16(39, true) + 2048;
        pixels.setUint32(0, (pixels.getUint8(41) << 23) | (high << 12) | low, true);
        out[12] = pixels.getFloat32(0, true);
      }
      return 0;
    },
    uploadSpatialMesh: (host, mesh, vertices, indices, layout) =>
      s.tn_upload_spatial_mesh(
        host as Pointer,
        mesh,
        ptrOrNull(vertices),
        vertices.byteLength,
        indices.length ? ptr(indices) : null,
        indices.byteLength,
        layout,
      ),
    uploadSpatialIndices: (host, mesh, source, indices) =>
      s.tn_upload_spatial_indices(
        host as Pointer,
        mesh,
        source,
        indices.length ? ptr(indices) : null,
        indices.byteLength,
      ),
    destroySpatialMesh: (host, mesh) => s.tn_destroy_spatial_mesh(host as Pointer, mesh),
    disposeSpatial: (host) => s.tn_dispose_spatial(host as Pointer),
    uploadTexture: (host, texId, rgba, width, height, linear, material) =>
      s.tn_upload_texture(
        host as Pointer,
        texId >>> 0,
        ptrOrNull(rgba),
        rgba.byteLength,
        width >>> 0,
        height >>> 0,
        linear ? 1 : 0,
        material?.kind === "layers" ? material.layers : 0,
        material?.kind === "model" ? material.mipLevels : material && linear ? 0 : 1,
      ),
    createRenderTarget: (host, texId, width, height) =>
      s.tn_create_render_target(host as Pointer, texId >>> 0, width >>> 0, height >>> 0),
    destroyTexture: (host, texId) => {
      s.tn_destroy_texture(host as Pointer, texId >>> 0);
    },
    submitFrame: (
      host,
      clearR,
      clearG,
      clearB,
      clearA,
      ubo,
      vtx,
      idx,
      cmds,
      cmdCount,
      canvasWidth,
      canvasHeight,
    ) =>
      s.tn_submit_frame(
        host as Pointer,
        clearR,
        clearG,
        clearB,
        clearA,
        ptrOrNull(ubo),
        ubo.byteLength,
        ptrOrNull(vtx),
        vtx.byteLength,
        ptrOrNull(idx),
        idx.byteLength,
        cmdCount > 0 ? ptr(cmds) : null,
        cmdCount >>> 0,
        canvasWidth,
        canvasHeight,
      ),
    readbackRgba: (host, outBuf, outWH) =>
      s.tn_readback_rgba(host as Pointer, ptrOrNull(outBuf), outBuf.byteLength, ptr(outWH)),
    free: (host) => {
      s.tn_free(host as Pointer);
    },
    audioInit: (host) => s.tn_audio_init(host as Pointer),
    audioLoadBytes: (host, soundId, bytes) =>
      s.tn_audio_load_bytes(host as Pointer, soundId >>> 0, ptrOrNull(bytes), bytes.byteLength),
    audioUnload: (host, soundId) => {
      s.tn_audio_unload(host as Pointer, soundId >>> 0);
    },
    audioSoundDuration: (host, soundId) =>
      s.tn_audio_sound_duration(host as Pointer, soundId >>> 0),
    audioDrainFinishedVoices: (host, outIds) =>
      outIds.length > 0
        ? s.tn_audio_drain_finished_voices(host as Pointer, ptr(outIds), outIds.length >>> 0)
        : 0,
    audioSetBusParent: (host, busId, parentId) => {
      s.tn_audio_set_bus_parent(host as Pointer, busId >>> 0, parentId >>> 0);
    },
    audioPlay: (
      host,
      voiceId,
      soundId,
      busId,
      volume,
      pan,
      pitch,
      loop,
      fadeSec,
      fromSec,
      loopStartSec,
      endSec,
    ) =>
      s.tn_audio_play(
        host as Pointer,
        voiceId >>> 0,
        soundId >>> 0,
        busId >>> 0,
        volume,
        pan,
        pitch,
        loop ? 1 : 0,
        fadeSec,
        fromSec,
        loopStartSec,
        endSec,
      ),
    audioSetVoice: (host, voiceId, volume, pan, pitch, seconds) => {
      s.tn_audio_set_voice(host as Pointer, voiceId >>> 0, volume, pan, pitch, seconds);
    },
    audioStopVoice: (host, voiceId, fadeSec, delaySec = 0) => {
      s.tn_audio_stop_voice(host as Pointer, voiceId >>> 0, fadeSec, delaySec);
    },
    audioSeekVoice: (host, voiceId, seconds) => {
      s.tn_audio_seek_voice(host as Pointer, voiceId >>> 0, seconds);
    },
    audioVoicePos: (host, voiceId) => s.tn_audio_voice_pos(host as Pointer, voiceId >>> 0),
    audioSetBusGain: (host, busId, gain, seconds) => {
      s.tn_audio_set_bus_gain(host as Pointer, busId >>> 0, gain, seconds);
    },
    audioSetBusEffects: (host, busId, effects, seconds) =>
      s.tn_audio_set_bus_effects(
        host as Pointer,
        busId >>> 0,
        effects.length ? ptr(effects) : null,
        effects.length,
        seconds,
      ),
    audioSetSuspended: (host, suspended) => {
      s.tn_audio_set_suspended(host as Pointer, suspended ? 1 : 0);
    },
    uploadImageBytes: (
      host,
      texId,
      bytes,
      linear,
      premultiply,
      cropX,
      cropY,
      cropW,
      cropH,
      outWH,
    ) =>
      s.tn_upload_image_bytes(
        host as Pointer,
        texId >>> 0,
        ptrOrNull(bytes),
        bytes.byteLength,
        linear ? 1 : 0,
        premultiply ? 1 : 0,
        cropX >>> 0,
        cropY >>> 0,
        cropW >>> 0,
        cropH >>> 0,
        ptr(outWH),
      ),
    readbackPng: (host, outBuf) =>
      s.tn_readback_png(host as Pointer, ptrOrNull(outBuf), outBuf.byteLength),
    fontLoad: (host, alias, bytes, outFamily) => {
      const aliasBytes = cstringBytes(alias);
      return s.tn_font_load(
        host as Pointer,
        ptr(aliasBytes),
        ptrOrNull(bytes),
        bytes.byteLength,
        ptr(outFamily),
        outFamily.byteLength,
      );
    },
    textMeasure: (host, family, weight, italic, sizePx, textBytes, outF32) => {
      const famBytes = cstringBytes(family);
      return s.tn_text_measure(
        host as Pointer,
        ptr(famBytes),
        weight >>> 0,
        italic ? 1 : 0,
        sizePx,
        ptrOrNull(textBytes),
        textBytes.byteLength,
        ptr(outF32),
      );
    },
    glyphRaster: (host, family, weight, italic, sizePx, outlinePx, textBytes, outF32) => {
      const famBytes = cstringBytes(family);
      return s.tn_glyph_raster(
        host as Pointer,
        ptr(famBytes),
        weight >>> 0,
        italic ? 1 : 0,
        sizePx,
        outlinePx,
        ptrOrNull(textBytes),
        textBytes.byteLength,
        ptr(outF32),
      );
    },
    textAtlasGeneration: (host) => s.tn_text_atlas_generation(host as Pointer),
  };
}

/**
 * SDL3 (USB HID usage page 0x07) scancode to W3C `KeyboardEvent.code`.
 */
const SDL_SCANCODE_TO_CODE: Readonly<Record<number, string>> = {
  4: "KeyA",
  5: "KeyB",
  6: "KeyC",
  7: "KeyD",
  8: "KeyE",
  9: "KeyF",
  10: "KeyG",
  11: "KeyH",
  12: "KeyI",
  13: "KeyJ",
  14: "KeyK",
  15: "KeyL",
  16: "KeyM",
  17: "KeyN",
  18: "KeyO",
  19: "KeyP",
  20: "KeyQ",
  21: "KeyR",
  22: "KeyS",
  23: "KeyT",
  24: "KeyU",
  25: "KeyV",
  26: "KeyW",
  27: "KeyX",
  28: "KeyY",
  29: "KeyZ",
  30: "Digit1",
  31: "Digit2",
  32: "Digit3",
  33: "Digit4",
  34: "Digit5",
  35: "Digit6",
  36: "Digit7",
  37: "Digit8",
  38: "Digit9",
  39: "Digit0",
  40: "Enter",
  41: "Escape",
  42: "Backspace",
  43: "Tab",
  44: "Space",
  45: "Minus",
  46: "Equal",
  47: "BracketLeft",
  48: "BracketRight",
  49: "Backslash",
  51: "Semicolon",
  52: "Quote",
  53: "Backquote",
  54: "Comma",
  55: "Period",
  56: "Slash",
  57: "CapsLock",
  58: "F1",
  59: "F2",
  60: "F3",
  61: "F4",
  62: "F5",
  63: "F6",
  64: "F7",
  65: "F8",
  66: "F9",
  67: "F10",
  68: "F11",
  69: "F12",
  70: "PrintScreen",
  71: "ScrollLock",
  72: "Pause",
  73: "Insert",
  74: "Home",
  75: "PageUp",
  76: "Delete",
  77: "End",
  78: "PageDown",
  79: "ArrowRight",
  80: "ArrowLeft",
  81: "ArrowDown",
  82: "ArrowUp",
  83: "NumLock",
  84: "NumpadDivide",
  85: "NumpadMultiply",
  86: "NumpadSubtract",
  87: "NumpadAdd",
  88: "NumpadEnter",
  89: "Numpad1",
  90: "Numpad2",
  91: "Numpad3",
  92: "Numpad4",
  93: "Numpad5",
  94: "Numpad6",
  95: "Numpad7",
  96: "Numpad8",
  97: "Numpad9",
  98: "Numpad0",
  99: "NumpadDecimal",
  100: "IntlBackslash",
  101: "ContextMenu",
  103: "NumpadEqual",
  224: "ControlLeft",
  225: "ShiftLeft",
  226: "AltLeft",
  227: "MetaLeft",
  228: "ControlRight",
  229: "ShiftRight",
  230: "AltRight",
  231: "MetaRight",
};

export function sdlScancodeToCode(scancode: number): string | undefined {
  return SDL_SCANCODE_TO_CODE[scancode];
}

function sdlMouseButtonMask(button: number): number {
  switch (button) {
    case 1:
      return 1; // primary / left
    case 2:
      return 4; // middle
    case 3:
      return 2; // secondary / right
    case 4:
      return 8; // back
    case 5:
      return 16; // forward
    default:
      return 0;
  }
}

export interface MutableGamepadState {
  readonly index: number;
  readonly id: string;
  readonly axes: number[];
  readonly buttons: { pressed: boolean; value: number }[];
}

export interface NativeInputDecodeState {
  captured: boolean;
  mouseX: number;
  mouseY: number;
  hasMousePos: boolean;
  buttons: number;
  readonly gamepads: Map<number, MutableGamepadState>;
}

export function createNativeInputDecodeState(): NativeInputDecodeState {
  return {
    captured: false,
    mouseX: 0,
    mouseY: 0,
    hasMousePos: false,
    buttons: 0,
    gamepads: new Map(),
  };
}

export interface NativeEventHandlers {
  onQuit(): void;
  onResize(pixelWidth: number, pixelHeight: number): void;
  onFocus(focused: boolean): void;
  onTextInput(text: string): void;
  onGamepadsChanged(): void;
}

const DEFAULT_GAMEPAD_AXES = 4;
const DEFAULT_GAMEPAD_BUTTONS = 17;
const ANALOG_TRIGGER_PRESSED_THRESHOLD = 0.1;

function ensureGamepad(state: NativeInputDecodeState, padId: number): MutableGamepadState {
  let pad = state.gamepads.get(padId);
  if (!pad) {
    pad = {
      index: padId,
      id: `SDL Gamepad ${padId}`,
      axes: Array.from({ length: DEFAULT_GAMEPAD_AXES }, () => 0),
      buttons: Array.from({ length: DEFAULT_GAMEPAD_BUTTONS }, () => ({
        pressed: false,
        value: 0,
      })),
    };
    state.gamepads.set(padId, pad);
  }
  return pad;
}

/**
 * Decodes a batch of `[kind, a, b, c]` event quadruples written by `tn_poll_events`.
 */
export function decodeNativeEvents(
  buf: Int32Array,
  count: number,
  textBuf: Uint8Array,
  state: NativeInputDecodeState,
  emit: (event: RawInputEvent) => void,
  handlers: NativeEventHandlers,
): void {
  const maxReadable = Math.min(count, Math.floor(buf.length / 4));
  let gamepadsDirty = false;
  for (let i = 0; i < maxReadable; i++) {
    const base = i * 4;
    const kind = buf[base]!;
    const a = buf[base + 1]!;
    const b = buf[base + 2]!;
    const c = buf[base + 3]!;
    switch (kind) {
      case NATIVE_EVENT.Quit:
        handlers.onQuit();
        break;
      case NATIVE_EVENT.KeyDown: {
        // Auto-repeat is never reported per KeyEvent contract.
        if (b !== 0) break;
        const code = sdlScancodeToCode(a);
        if (code !== undefined) emit({ type: "keydown", code });
        break;
      }
      case NATIVE_EVENT.KeyUp: {
        const code = sdlScancodeToCode(a);
        if (code !== undefined) emit({ type: "keyup", code });
        break;
      }
      case NATIVE_EVENT.MouseMotion: {
        // A click or Esc earlier in this batch may have changed how SDL reports motion.
        const relative = c !== 0;
        if (relative !== state.captured) break;
        const x = relative ? state.mouseX : a / 100;
        const y = relative ? state.mouseY : b / 100;
        const dx = relative ? a / 100 : state.hasMousePos ? x - state.mouseX : 0;
        const dy = relative ? b / 100 : state.hasMousePos ? y - state.mouseY : 0;
        state.mouseX = x;
        state.mouseY = y;
        state.hasMousePos = true;
        emit({
          type: "pointermove",
          id: 0,
          pointerType: "mouse",
          x,
          y,
          buttons: state.buttons,
          dx,
          dy,
        });
        break;
      }
      case NATIVE_EVENT.MouseButton: {
        const mask = sdlMouseButtonMask(Math.abs(a));
        if (mask === 0) break;
        if (!state.captured) {
          state.mouseX = b / 100;
          state.mouseY = c / 100;
          state.hasMousePos = true;
        }
        const before = state.buttons;
        state.buttons = a > 0 ? before | mask : before & ~mask;
        if (before === state.buttons) break;
        const type =
          before === 0 ? "pointerdown" : state.buttons === 0 ? "pointerup" : "pointermove";
        emit({
          type,
          id: 0,
          pointerType: "mouse",
          x: state.mouseX,
          y: state.mouseY,
          buttons: state.buttons,
          ...(type === "pointermove" && { dx: 0, dy: 0 }),
        });
        break;
      }
      case NATIVE_EVENT.MouseWheel: {
        emit({
          type: "wheel",
          x: state.mouseX,
          y: state.mouseY,
          dx: a / 100,
          dy: b / 100,
        });
        break;
      }
      case NATIVE_EVENT.Resized:
        handlers.onResize(a, b);
        break;
      case NATIVE_EVENT.Focus:
        handlers.onFocus(a !== 0);
        break;
      case NATIVE_EVENT.TextInput: {
        if (a >= 0 && b > 0 && a + b <= textBuf.byteLength) {
          handlers.onTextInput(textDecoder.decode(textBuf.subarray(a, a + b)));
        }
        break;
      }
      case NATIVE_EVENT.GamepadAxis: {
        if (b < 0 || b >= 16) break;
        const pad = ensureGamepad(state, a);
        if (b === 4 || b === 5) {
          // SDL3 TriggerLeft (4) / TriggerRight (5) -> W3C Standard Gamepad analog buttons 6 / 7.
          const btnIndex = b === 4 ? 6 : 7;
          const value = Math.max(0, Math.min(1, c / 32767));
          pad.buttons[btnIndex] = {
            pressed: value > ANALOG_TRIGGER_PRESSED_THRESHOLD,
            value,
          };
          break;
        }
        while (pad.axes.length <= b) pad.axes.push(0);
        const normalized = Math.max(-1, Math.min(1, c / 32767));
        pad.axes[b] = normalized;
        break;
      }
      case NATIVE_EVENT.GamepadButton: {
        if (b < 0 || b >= 32) break;
        const pad = ensureGamepad(state, a);
        while (pad.buttons.length <= b) pad.buttons.push({ pressed: false, value: 0 });
        const pressed = c !== 0;
        pad.buttons[b] = { pressed, value: pressed ? 1 : 0 };
        break;
      }
      case NATIVE_EVENT.GamepadConnected: {
        if (b !== 0) {
          if (!state.gamepads.has(a)) {
            ensureGamepad(state, a);
            gamepadsDirty = true;
          }
        } else if (state.gamepads.delete(a)) {
          gamepadsDirty = true;
        }
        break;
      }
    }
  }
  if (gamepadsDirty) handlers.onGamepadsChanged();
}

export function snapshotNativeGamepads(
  gamepads: ReadonlyMap<number, MutableGamepadState>,
): readonly GamepadSnapshot[] {
  if (gamepads.size === 0) return [];
  const out: GamepadSnapshot[] = [];
  for (const pad of gamepads.values()) {
    out.push({
      index: pad.index,
      id: pad.id,
      axes: pad.axes.slice(),
      buttons: pad.buttons.map((btn) => ({ pressed: btn.pressed, value: btn.value })),
    });
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

function defaultStorageDir(appId: string): string {
  const safeId = appId.replace(/[^a-zA-Z0-9._-]/g, "_") || "takten-game";
  switch (hostProcess.platform) {
    case "darwin":
      return join(homedir(), "Library", "Application Support", safeId);
    case "win32":
      return join(hostProcess.env["APPDATA"] ?? join(homedir(), "AppData", "Roaming"), safeId);
    default:
      return join(hostProcess.env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share"), safeId);
  }
}

function sanitizeStorageKey(key: string): string {
  return encodeURIComponent(key).replace(/%/g, "_");
}

function defaultAssetRoot(): string {
  const exeDir = dirname(hostProcess.execPath);
  if (
    hostProcess.platform === "darwin" &&
    exeDir.replaceAll("\\", "/").endsWith("/Contents/MacOS")
  ) {
    const resources = resolve(exeDir, "../Resources");
    if (existsSync(resources)) return resources;
  }
  return exeDir;
}

function isEmbeddedBunfsPath(url: string): boolean {
  return url.startsWith("/$bunfs/") || url.startsWith("B:/~BUN/");
}

function resolveAssetPath(assetRoot: string, url: string): string | null {
  const cleanUrl = url.split(/[?#]/, 1)[0] ?? url;
  const root = resolve(assetRoot);
  const candidate = isAbsolute(cleanUrl) ? resolve(cleanUrl) : resolve(root, cleanUrl);
  if (
    candidate !== root &&
    !candidate.startsWith(root + "/") &&
    !candidate.startsWith(root + "\\")
  ) {
    return null;
  }
  return candidate;
}

function detectSystemLanguages(): readonly string[] {
  const env = hostProcess.env["LC_ALL"] ?? hostProcess.env["LANG"];
  if (env) {
    const tag = env.split(".")[0]?.replace(/_/g, "-");
    if (tag && tag !== "C" && tag !== "POSIX") return [tag];
  }
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    return locale ? [locale] : [];
  } catch {
    return [];
  }
}

interface UncappedClock extends FrameClock {
  setFrameRate(fps: number): void;
  dispose(): void;
}

/**
 * Uncapped display-driven frame clock.
 * Follows the native host's `Fifo` / `Immediate` / `Mailbox` presentation directly with no 60 Hz cap
 * until `setFrameRate(fps)` is explicitly called.
 */
function createNativeClock(beforeFrame: () => void): UncappedClock {
  let minIntervalMs = 0;
  let nextAllowedMs = 0;
  let nextHandle = 1;
  let disposed = false;
  const pending = new Map<number, () => void>();
  let scheduled: ReturnType<typeof setTimeout> | undefined;

  const scheduleTick = () => {
    if (disposed || scheduled !== undefined || pending.size === 0) return;
    const now = performance.now();
    const delay = minIntervalMs > 0 ? Math.max(0, Math.floor(nextAllowedMs - now)) : 0;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      if (disposed || pending.size === 0) return;
      const tickTime = performance.now();
      if (minIntervalMs > 0 && tickTime < nextAllowedMs - 1) {
        scheduleTick();
        return;
      }
      if (minIntervalMs > 0) {
        nextAllowedMs =
          (tickTime - nextAllowedMs > minIntervalMs ? tickTime : nextAllowedMs) + minIntervalMs;
      }
      beforeFrame();
      const firstNew = nextHandle;
      for (const [handle, cb] of pending) {
        if (handle >= firstNew) break;
        pending.delete(handle);
        cb();
      }
      scheduleTick();
    }, delay);
  };

  return {
    now: () => performance.now(),
    requestFrame(cb) {
      const handle = nextHandle++;
      pending.set(handle, cb);
      scheduleTick();
      return handle;
    },
    cancelFrame(handle) {
      pending.delete(handle);
    },
    setFrameRate(fps) {
      checkFrameRate(fps);
      minIntervalMs = 1000 / fps;
      nextAllowedMs = 0;
    },
    dispose() {
      disposed = true;
      if (scheduled !== undefined) {
        clearTimeout(scheduled);
        scheduled = undefined;
      }
      pending.clear();
    },
  };
}

function browserStyleSocket(
  url: string,
  protocols: readonly string[],
): (sink: SocketSink) => SocketTransport {
  return (sink) => {
    const socket = new WebSocket(url, [...protocols]);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => sink.opened(socket.protocol);
    socket.onmessage = ({ data }: MessageEvent<ArrayBuffer | string>) => sink.message(data);
    socket.onerror = () => sink.failed("");
    socket.onclose = ({ code, reason }) => sink.closed(code, reason);
    return {
      get bufferedAmount() {
        return socket.bufferedAmount;
      },
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
    };
  };
}

export interface NativePlatformOptions {
  /** Compiled modules and their readable Bun files, keyed by logical package path. */
  readonly wasm?: ReadonlyMap<
    string,
    { readonly module: WebAssembly.Module; readonly file: string }
  >;
  readonly width?: number;
  readonly height?: number;
  readonly title?: string;
  readonly presentMode?: NativePresentMode;
  readonly libPath?: string;
  readonly bindings?: NativeHostBindings;
  readonly storageDir?: string;
  readonly appId?: string;
  readonly assetRoot?: string;
  readonly languages?: readonly string[];
  readonly deviceTier?: DeviceTier;
  readonly httpSend?: PlatformHttpSend;
}

const EVENT_BUFFER_CAPACITY = 256;
const TEXT_BUFFER_BYTES = 4096;
const ERROR_BUFFER_BYTES = 1024;
const CLIPBOARD_BUFFER_BYTES = 64 * 1024;

/**
 * Pure-Rust native desktop `Platform` + `NativeHost` Layer backed by `libtakten_native.{dylib,so,dll}`.
 */
export function nativePlatform(
  options: NativePlatformOptions = {},
): Layer.Layer<Platform | NativeHost, PlatformError> {
  return Layer.effectContext(
    Effect.gen(function* () {
      yield* Effect.annotateLogsScoped({ category: "platform" });

      const width = options.width ?? 1280;
      const height = options.height ?? 720;
      const title = options.title ?? "Takten";
      const presentMode = options.presentMode ?? "fifo";
      const appId = options.appId ?? "takten-game";
      const storageDir = options.storageDir ?? defaultStorageDir(appId);
      const assetRoot = options.assetRoot ?? defaultAssetRoot();

      const loadError = (cause: unknown) =>
        new PlatformError({
          detail: `[platform/native] failed to load native host library: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        });
      // Injected bindings belong to the caller. A library opened here outlives
      // every host resource, including the call to tn_free on scope close.
      const injected = options.bindings;
      const bindings = injected
        ? yield* Effect.try({
            try: () => {
              if (injected.abiVersion) checkNativeVersion(injected.abiVersion(), "injected host");
              return injected;
            },
            catch: loadError,
          })
        : yield* Effect.acquireRelease(
            Effect.try({ try: () => openNativeBindings(options.libPath), catch: loadError }),
            (library) => Effect.sync(() => library[Symbol.dispose]()),
          );

      const errBuf = new Uint8Array(ERROR_BUFFER_BYTES);
      const hostPtr = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            const created = bindings.init(
              width,
              height,
              title,
              NATIVE_PRESENT_MODE[presentMode],
              errBuf,
            );
            if (created === null) {
              const nullIdx = errBuf.indexOf(0);
              const detail = readUtf8(errBuf, nullIdx >= 0 ? nullIdx : errBuf.byteLength).trim();
              throw new Error(detail || "tn_init returned null without a diagnostic message");
            }
            return created;
          },
          catch: (cause) =>
            new PlatformError({
              detail: `[platform/native] tn_init failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
        }),
        (ptrToFree) => Effect.sync(() => bindings.free(ptrToFree)),
      );

      const winInfoBuf = new Float32Array(5);
      const readWindowInfo = (): NativeWindowInfo => {
        bindings.windowInfo(hostPtr, winInfoBuf);
        const pixelWidth = winInfoBuf[0] ?? 0;
        const pixelHeight = winInfoBuf[1] ?? 0;
        const logicalWidth = winInfoBuf[2] ?? width;
        const logicalHeight = winInfoBuf[3] ?? height;
        const refreshHz = winInfoBuf[4] ?? 60;
        return { pixelWidth, pixelHeight, logicalWidth, logicalHeight, refreshHz };
      };

      const computeViewport = (info: NativeWindowInfo): Viewport => {
        const lw = info.logicalWidth > 0 ? info.logicalWidth : width;
        const lh = info.logicalHeight > 0 ? info.logicalHeight : height;
        const dpr = info.pixelWidth > 0 && lw > 0 ? info.pixelWidth / lw : 1;
        return {
          width: lw,
          height: lh,
          devicePixelRatio: dpr,
          safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
          occluded: [],
        };
      };

      let viewport = computeViewport(readWindowInfo());
      let hidden = false;
      let quitRequested = false;

      const hiddenRef = yield* SubscriptionRef.make(false);
      const onlineRef = yield* SubscriptionRef.make(true);
      const events = new Emitter<RawInputEvent>();
      const resized = new Emitter<Viewport>();
      const hides = new Emitter<void>();
      const shows = new Emitter<void>();
      const onlines = new Emitter<void>();
      const pressures = new Emitter<"low" | "critical">();
      const quits = new Emitter<void>();
      const sockets = createSocketSet();
      const capabilities = yield* createCapabilityTracker({
        hasKeyboard: true,
        hasTouch: false,
        gamepadApiSupported: true,
        connectedGamepads: [],
      });

      const eventBuf = new Int32Array(EVENT_BUFFER_CAPACITY * 4);
      const textBuf = new Uint8Array(TEXT_BUFFER_BYTES);
      const clipboardBuf = new Uint8Array(CLIPBOARD_BUFFER_BYTES);
      const decodeState = createNativeInputDecodeState();

      let textValue = "";
      let emitTextEvent:
        ((event: { type: "value" | "confirm"; value: string }) => void) | undefined;
      const text = createTextInput((textOptions, emitText) => {
        textValue = textOptions.value ?? "";
        emitTextEvent = emitText;
        const r = textOptions.rect;
        bindings.setTextInput(
          hostPtr,
          true,
          r ? Math.round(r.x) : 0,
          r ? Math.round(r.y) : 0,
          r ? Math.round(r.width) : 0,
          r ? Math.round(r.height) : 0,
        );
        return () => {
          emitTextEvent = undefined;
          bindings.setTextInput(hostPtr, false, 0, 0, 0, 0);
        };
      });

      const emitInput = (event: RawInputEvent) => {
        if (event.type === "keydown" && event.code === "Escape") releasePointer();
        capabilities.observeEvent(event);
        events.emit(event);
      };

      const setCapture = (captured: boolean): boolean => {
        if (captured === decodeState.captured) return true;
        if (!bindings.setRelativeMouseMode(hostPtr, captured)) {
          log.warn("SDL refused relative mouse mode", { captured, error: hostHandle.lastError() });
          return false;
        }
        decodeState.captured = captured;
        if (!captured) decodeState.hasMousePos = false;
        emitInput({ type: "capture", captured });
        return true;
      };
      const releasePointer = () => {
        setCapture(false);
      };

      const syncViewport = () => {
        const next = computeViewport(readWindowInfo());
        if (sameViewport(viewport, next)) return;
        viewport = next;
        resized.emit(viewport);
      };

      const handlers: NativeEventHandlers = {
        onQuit() {
          if (quitRequested) return;
          quitRequested = true;
          quits.emit();
        },
        onResize() {
          syncViewport();
        },
        onFocus(focused) {
          if (!focused) {
            const wasHidden = hidden;
            hidden = true;
            releasePointer();
            decodeState.buttons = 0;
            decodeState.hasMousePos = false;
            emitInput({ type: "blur" });
            if (!wasHidden) {
              setSubscriptionRefUnsafe(hiddenRef, true);
              hides.emit();
            }
          } else if (hidden) {
            hidden = false;
            setSubscriptionRefUnsafe(hiddenRef, false);
            shows.emit();
          }
        },
        onTextInput(chunk) {
          if (!emitTextEvent) return;
          textValue += chunk;
          emitTextEvent({ type: "value", value: textValue });
        },
        onGamepadsChanged() {
          capabilities.syncGamepads(snapshotNativeGamepads(decodeState.gamepads), true);
        },
      };
      const pollEvents = () => {
        let count;
        do {
          count = bindings.pollEvents(hostPtr, eventBuf, EVENT_BUFFER_CAPACITY, textBuf);
          if (count > 0)
            decodeNativeEvents(eventBuf, count, textBuf, decodeState, emitInput, handlers);
        } while (count === EVENT_BUFFER_CAPACITY);
      };

      const clock = createNativeClock(pollEvents);

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          clock.dispose();
          releasePointer();
          text.dispose();
          sockets.dispose();
          capabilities.dispose();
          for (const emitter of [events, resized, hides, shows, onlines, pressures, quits]) {
            emitter.clear();
          }
        }),
      );

      const fetchBytes = Effect.fn("Platform.fetchBytes")(function* (url: string) {
        if (url.startsWith("http://") || url.startsWith("https://")) {
          return yield* Effect.tryPromise({
            try: async (signal) => {
              const res = await fetch(url, { signal });
              if (!res.ok) {
                const error = statusError(`[platform/native] GET "${url}"`, res.status);
                try {
                  await res.body?.cancel();
                } catch (cause) {
                  // Keep the status and its retry policy if the body already failed to decode.
                  throw new DownloadError({ ...error, cause });
                }
                throw error;
              }
              return new Uint8Array(await res.arrayBuffer()) as Uint8Array<ArrayBuffer>;
            },
            catch: (cause) =>
              cause instanceof DownloadError
                ? cause
                : downloadError("network", `[platform/native] fetch failed for "${url}"`, {
                    cause,
                  }),
          });
        }
        const resolvedPath =
          options.wasm?.get(url)?.file ??
          (isEmbeddedBunfsPath(url) ? url : resolveAssetPath(assetRoot, url));
        if (!resolvedPath) {
          return yield* new PlatformError({
            detail: `[platform/native] refused asset path outside assetRoot: "${url}"`,
          });
        }
        return yield* Effect.tryPromise({
          try: () => Bun.file(resolvedPath).bytes(),
          catch: (cause) =>
            new PlatformError({
              detail: `[platform/native] cannot read "${url}" (${resolvedPath}): ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
        });
      });

      const measureOut = new Float32Array(3);
      const fontFamilyOut = new Uint8Array(256);

      const hostHandle: NativeHostHandle = {
        bindings,
        ptr: hostPtr,
        get quitRequested() {
          return quitRequested;
        },
        windowInfo: readWindowInfo,
        pollEvents,
        setTitle: (nextTitle) => bindings.setTitle(hostPtr, nextTitle),
        setFullscreen: (fullscreen) => bindings.setFullscreen(hostPtr, fullscreen),
        setPresentMode: (mode) => bindings.setPresentMode(hostPtr, NATIVE_PRESENT_MODE[mode]),
        onQuit: (listener) => quits.on(listener),
        lastError: () => {
          const len = bindings.lastError(hostPtr, errBuf);
          return readUtf8(errBuf, len);
        },
        measureText: (family, weight, italic, sizePx, content) => {
          if (!bindings.textMeasure) return undefined;
          const bytes = textEncoder.encode(content);
          const rc = bindings.textMeasure(
            hostPtr,
            family,
            weight,
            italic,
            sizePx,
            bytes,
            measureOut,
          );
          if (rc < 0) return undefined;
          return {
            advance: measureOut[0]!,
            ascent: measureOut[1]!,
            descent: measureOut[2]!,
          };
        },
        rasterGlyph: (family, weight, italic, sizePx, outlinePx, content, outF32) => {
          if (!bindings.glyphRaster) return false;
          const bytes = textEncoder.encode(content);
          return (
            bindings.glyphRaster(
              hostPtr,
              family,
              weight,
              italic,
              sizePx,
              outlinePx,
              bytes,
              outF32,
            ) === 0
          );
        },
        atlasGeneration: () => bindings.textAtlasGeneration?.(hostPtr) ?? 1,
        createRenderTarget: (texId, width, height) =>
          bindings.createRenderTarget !== undefined &&
          bindings.createRenderTarget(hostPtr, texId, width, height) === 0,
      };

      const platform: PlatformApi = {
        name: "native",
        clock,
        hidden: hiddenRef,
        online: onlineRef,
        input: {
          onEvent: (listener) => events.on(listener),
          touchPrimary: false,
          capabilities: capabilities.ref,
          getCapabilities: capabilities.get,
          onCapabilitiesChange: capabilities.onChange,
          getGamepads: () => snapshotNativeGamepads(decodeState.gamepads),
          getViewport: () => viewport,
          rumble() {
            // Native host does not yet expose haptic rumble.
          },
          getKeyNames: Effect.fn("Platform.input.getKeyNames")(() => Effect.succeed(new Map())),
          capturePointer: Effect.fn("Platform.input.capturePointer")(() =>
            Effect.sync(() =>
              !hidden && setCapture(true) ? ("granted" as const) : ("denied" as const),
            ),
          ),
          releasePointer,
          startMotion: Effect.fn("Platform.input.startMotion")(() =>
            Effect.succeed("unsupported" as const),
          ),
          stopMotion() {},
        },
        storage: {
          get: Effect.fn("Platform.storage.get")(function* (key: string) {
            const filePath = join(storageDir, `${sanitizeStorageKey(key)}.txt`);
            return yield* Effect.tryPromise({
              try: async () => {
                try {
                  return await readFile(filePath, "utf8");
                } catch (err) {
                  if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
                  throw err;
                }
              },
              catch: (cause) =>
                new PlatformError({
                  detail: `[platform/native] storage.get("${key}") failed`,
                  cause,
                }),
            });
          }),
          set: Effect.fn("Platform.storage.set")(function* (key: string, value: string) {
            const filePath = join(storageDir, `${sanitizeStorageKey(key)}.txt`);
            yield* Effect.tryPromise({
              try: async () => {
                await mkdir(storageDir, { recursive: true });
                await writeFile(filePath, value, "utf8");
              },
              catch: (cause) =>
                new PlatformError({
                  detail: `[platform/native] storage.set("${key}") failed`,
                  cause,
                }),
            });
          }),
          remove: Effect.fn("Platform.storage.remove")(function* (key: string) {
            const filePath = join(storageDir, `${sanitizeStorageKey(key)}.txt`);
            yield* Effect.tryPromise({
              try: async () => {
                await rm(filePath, { force: true });
              },
              catch: (cause) =>
                new PlatformError({
                  detail: `[platform/native] storage.remove("${key}") failed`,
                  cause,
                }),
            });
          }),
        },
        clipboard: {
          readText: Effect.fn("Platform.clipboard.readText")(() =>
            Effect.sync(() => {
              const len = bindings.clipboardGet(hostPtr, clipboardBuf);
              return readUtf8(clipboardBuf, len);
            }),
          ),
          writeText: Effect.fn("Platform.clipboard.writeText")((value: string) =>
            Effect.sync(() => bindings.clipboardSet(hostPtr, value)),
          ),
        },
        textInput: {
          open: text.open,
        },
        audioInterruption: NO_AUDIO_INTERRUPTION,
        getAudioContext: () => undefined,
        createAudioStream() {
          throw new Error(
            "[platform/native] createAudioStream is not supported; use @takten/audio-native",
          );
        },
        lifecycle: {
          get hidden() {
            return hidden;
          },
          onHide: (listener) => hides.on(listener),
          onShow: (listener) => shows.on(listener),
          preventUnload: () => () => {},
          onMemoryPressure: (listener) => pressures.on(listener),
        },
        getCanvas() {
          throw new Error(
            "[platform/native] no HTMLCanvasElement in native mode; use @takten/render-native",
          );
        },
        createWebGL2() {
          throw new WebGL2Error({ platform: "native", problem: "device" });
        },
        languages: options.languages ?? detectSystemLanguages(),
        getDeviceTier: Effect.fn("Platform.getDeviceTier")(() =>
          Effect.succeed(options.deviceTier ?? "high"),
        ),
        setFrameRate(fps) {
          clock.setFrameRate(fps);
        },
        connectSocket: (url, { protocols = [] } = {}) =>
          Effect.acquireRelease(
            Effect.sync(() => sockets.add(createSocket(url, browserStyleSocket(url, protocols)))),
            (socket) => Effect.sync(() => socket.shutdown()),
          ),
        getViewport: () => viewport,
        getDisplay(): DisplayMetrics {
          return {
            width: viewport.width,
            height: viewport.height,
            devicePixelRatio: viewport.devicePixelRatio,
            deviceClass: "desktop",
          };
        },
        onResize: (listener) => resized.on(listener),
        onOnline: (listener) => onlines.on(listener),
        createCanvas(w, h) {
          throw new Error(
            `[platform/native] cannot create ${w}x${h} offscreen canvas: no Canvas2D in native mode`,
          );
        },
        loadFont: Effect.fn("Platform.loadFont")(function* (path, family) {
          if (!bindings.fontLoad) {
            return yield* new FontError({
              path,
              detail: `[platform/native] native host library does not export tn_font_load`,
            });
          }
          const bytes = yield* fetchBytes(path).pipe(
            Effect.mapError((cause) =>
              cause instanceof DownloadError
                ? cause
                : new FontError({ path, detail: cause.message, cause }),
            ),
          );
          const rc = bindings.fontLoad(hostPtr, family, bytes, fontFamilyOut);
          if (rc < 0) {
            return yield* new FontError({
              path,
              detail: `[platform/native] loadFont("${path}") failed: ${hostHandle.lastError() || `code ${rc}`}`,
            });
          }
          return family;
        }),
        loadImage: Effect.fn("Platform.loadImage")(function* (url: string) {
          const bytes = yield* fetchBytes(url);
          return {
            width: 0,
            height: 0,
            source: bytes as unknown as TexImageSource,
          };
        }),
        fetchBytes,
        fetchText: Effect.fn("Platform.fetchText")(function* (url) {
          const bytes = yield* fetchBytes(url);
          return textDecoder.decode(bytes);
        }),
        httpSend: options.httpSend ?? createFetchHttpSend("[platform/native]"),
        loadWasm: Effect.fn("Platform.loadWasm")(function* (path, imports) {
          const module = options.wasm?.get(path)?.module;
          const source =
            module ??
            (yield* fetchBytes(path).pipe(
              Effect.mapError((cause) =>
                cause instanceof DownloadError
                  ? cause
                  : new WasmError({ path, detail: cause.message, cause }),
              ),
            ));
          return yield* Effect.tryPromise({
            try: async () => {
              if (source instanceof WebAssembly.Module)
                return WebAssembly.instantiate(source, imports);
              const { instance } = await WebAssembly.instantiate(source, imports);
              return instance;
            },
            catch: (cause) =>
              new WasmError({
                path,
                detail: `[platform/native] cannot instantiate "${path}": ${String(cause)}`,
                cause,
              }),
          });
        }),
        loadSubpackage: Effect.fn("Platform.loadSubpackage")(() => Effect.void),
      };

      log.info("native host initialized", {
        width: viewport.width,
        height: viewport.height,
        pixelRatio: viewport.devicePixelRatio,
        presentMode,
      });

      return Context.make(Platform, platform).pipe(Context.add(NativeHost, hostHandle));
    }),
  );
}
