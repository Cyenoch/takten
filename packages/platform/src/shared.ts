import type { FrameClock } from "@takten/core";
import { Effect, SubscriptionRef } from "effect";

import { Emitter, type Unsubscribe } from "./emitter";
import { WasmError } from "./errors";
import { setSubscriptionRefUnsafe } from "./retries";
import type {
  ConnectedGamepad,
  GamepadSnapshot,
  InputCapabilities,
  PlatformApi,
  PlatformAudioInterruption,
  PlatformInput,
  PlatformTextInput,
  RawInputEvent,
  Rumble,
  TextInputEvent,
  TextInputOptions,
  Viewport,
} from "./types";

export function sameViewport(a: Viewport, b: Viewport): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.devicePixelRatio === b.devicePixelRatio &&
    a.safeArea.top === b.safeArea.top &&
    a.safeArea.right === b.safeArea.right &&
    a.safeArea.bottom === b.safeArea.bottom &&
    a.safeArea.left === b.safeArea.left &&
    a.occluded.length === b.occluded.length &&
    a.occluded.every((r, i) => {
      const s = b.occluded[i];
      return r.x === s?.x && r.y === s.y && r.width === s.width && r.height === s.height;
    })
  );
}

/**
 * How a target runs one text input session. It calls `end` when the host closes it, and returns a
 * function that hides its keyboard and removes its listeners.
 */
export type TextInputBackend = (
  options: TextInputOptions,
  emit: (event: Exclude<TextInputEvent, { type: "close" }>) => void,
  end: (error?: Error) => void,
) => () => void;

/** One session at a time, a single "close" per session, and nothing after it. */
export function createTextInput(
  backend: TextInputBackend,
): PlatformTextInput & { dispose(): void } {
  let closeCurrent: (() => void) | undefined;
  return {
    open(options, listener) {
      closeCurrent?.();
      let value = options.value ?? "";
      let open = true;
      let stop: (() => void) | undefined;
      const end = (error?: Error) => {
        if (!open) return;
        open = false;
        if (closeCurrent === close) closeCurrent = undefined;
        stop?.();
        listener(error ? { type: "close", value, error } : { type: "close", value });
      };
      const close = () => end();
      closeCurrent = close;
      stop = backend(
        options,
        (event) => {
          if (!open) return;
          if (event.type === "value" || event.type === "confirm") value = event.value;
          listener(event);
        },
        end,
      );
      // The backend failed while starting.
      if (!open) stop();
      return {
        get value() {
          return value;
        },
        close,
      };
    },
    dispose: () => closeCurrent?.(),
  };
}

/** For hosts that never interrupt audio. */
export const NO_AUDIO_INTERRUPTION: PlatformAudioInterruption = {
  interrupted: false,
  onBegin: () => () => {},
  onEnd: () => () => {},
};

interface GamepadLikeSlot {
  readonly index?: number | string;
  readonly id?: string;
  readonly connected?: boolean;
  readonly axes?: ArrayLike<number>;
  readonly buttons?: ArrayLike<
    { readonly pressed?: boolean; readonly value?: number } | null | undefined
  >;
  readonly vibrationActuator?: unknown;
}

function normalizeGamepadIndex(raw: unknown, fallback: number): number {
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : NaN;
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export function snapshotGamepads(pads: unknown): readonly GamepadSnapshot[] {
  if (!pads || typeof (pads as ArrayLike<unknown>).length !== "number") return [];
  const list = pads as ArrayLike<GamepadLikeSlot | null | undefined>;
  const out: GamepadSnapshot[] = [];
  for (let i = 0; i < list.length; i++) {
    const pad = list[i];
    if (!pad || typeof pad !== "object" || pad.connected === false) continue;
    const index = normalizeGamepadIndex(pad.index, i);
    const id = typeof pad.id === "string" && pad.id.length > 0 ? pad.id : undefined;
    const axes =
      pad.axes && typeof pad.axes.length === "number"
        ? Array.from(pad.axes, (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0))
        : [];
    const buttons =
      pad.buttons && typeof pad.buttons.length === "number"
        ? Array.from(pad.buttons, (b) => ({
            pressed: Boolean(b?.pressed),
            value:
              typeof b?.value === "number" && Number.isFinite(b.value)
                ? b.value
                : b?.pressed
                  ? 1
                  : 0,
          }))
        : [];
    out.push({
      index,
      ...(id !== undefined && { id }),
      axes,
      buttons,
    });
  }
  return out;
}

export function rumbleGamepad(
  pads: unknown,
  index: number,
  { strong, weak, duration }: Rumble,
): void {
  if (!pads || typeof (pads as ArrayLike<unknown>).length !== "number") return;
  const list = pads as ArrayLike<GamepadLikeSlot | null | undefined>;
  let found: GamepadLikeSlot | undefined;
  for (let i = 0; i < list.length; i++) {
    const pad = list[i];
    if (!pad || typeof pad !== "object" || pad.connected === false) continue;
    if (normalizeGamepadIndex(pad.index, i) === index) {
      found = pad;
      break;
    }
  }
  // Typed as always there, but many browsers and pads have none.
  const actuator = found?.vibrationActuator as Partial<GamepadHapticActuator> | null | undefined;
  try {
    actuator
      ?.playEffect?.("dual-rumble", {
        strongMagnitude: strong,
        weakMagnitude: weak,
        duration: duration * 1000,
      })
      // A pad without that effect, or one that was unplugged meanwhile.
      ?.catch(() => {});
  } catch {
    // Ignore synchronous actuator errors from hostile/unplugged hosts.
  }
}

function sameConnectedGamepads(
  a: readonly ConnectedGamepad[],
  b: readonly ConnectedGamepad[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.index !== b[i]?.index || a[i]?.id !== b[i]?.id) return false;
  }
  return true;
}

function sameInputCapabilities(a: InputCapabilities, b: InputCapabilities): boolean {
  return (
    a.hasKeyboard === b.hasKeyboard &&
    a.hasTouch === b.hasTouch &&
    a.gamepadApiSupported === b.gamepadApiSupported &&
    sameConnectedGamepads(a.connectedGamepads, b.connectedGamepads)
  );
}

export function connectedFromSnapshots(
  pads: readonly GamepadSnapshot[],
): readonly ConnectedGamepad[] {
  return pads.map((pad) => ({ index: pad.index, id: pad.id ?? "" }));
}

export function cloneCapabilities(caps: InputCapabilities): InputCapabilities {
  return {
    hasKeyboard: caps.hasKeyboard,
    hasTouch: caps.hasTouch,
    gamepadApiSupported: caps.gamepadApiSupported,
    connectedGamepads: caps.connectedGamepads.map((pad) => ({
      index: pad.index,
      id: pad.id,
    })),
  };
}

export interface InputCapabilityTracker {
  readonly ref: SubscriptionRef.SubscriptionRef<InputCapabilities>;
  get(): InputCapabilities;
  set(change: Partial<InputCapabilities>): void;
  observeEvent(event: RawInputEvent): void;
  syncGamepads(pads: readonly GamepadSnapshot[], supported?: boolean): void;
  onChange(listener: (capabilities: InputCapabilities) => void): Unsubscribe;
  dispose(): void;
}

export function createCapabilityTracker(
  initial: InputCapabilities,
): Effect.Effect<InputCapabilityTracker> {
  return Effect.gen(function* () {
    let current = cloneCapabilities(initial);
    const ref = yield* SubscriptionRef.make(cloneCapabilities(current));
    const changed = new Emitter<InputCapabilities>();
    const commit = (next: InputCapabilities) => {
      const snapshot = cloneCapabilities(next);
      if (sameInputCapabilities(current, snapshot)) return;
      current = snapshot;
      setSubscriptionRefUnsafe(ref, cloneCapabilities(snapshot));
      changed.emit(cloneCapabilities(snapshot));
    };
    return {
      ref,
      get: () => cloneCapabilities(current),
      set(change) {
        commit({ ...current, ...change });
      },
      observeEvent(event) {
        if (event.type === "keydown" && !current.hasKeyboard) {
          commit({ ...current, hasKeyboard: true });
        } else if (
          (event.type === "pointerdown" || event.type === "pointermove") &&
          event.pointerType === "touch" &&
          !current.hasTouch
        ) {
          commit({ ...current, hasTouch: true });
        }
      },
      syncGamepads(pads, supported) {
        commit({
          ...current,
          ...(supported !== undefined && { gamepadApiSupported: supported }),
          connectedGamepads: connectedFromSnapshots(pads),
        });
      },
      onChange: (listener) => changed.on(listener),
      dispose: () => changed.clear(),
    };
  });
}

/** Reads `InputCapabilities` from a `PlatformInput`, falling back cleanly for minimal mocks. */
export function readInputCapabilities(input: PlatformInput): InputCapabilities {
  if (typeof input.getCapabilities === "function") return input.getCapabilities();
  let connectedGamepads: readonly ConnectedGamepad[] = [];
  let gamepadApiSupported = false;
  try {
    if (typeof input.getGamepads === "function") {
      gamepadApiSupported = true;
      connectedGamepads = connectedFromSnapshots(input.getGamepads());
    }
  } catch {
    gamepadApiSupported = false;
    connectedGamepads = [];
  }
  return {
    hasKeyboard: true,
    hasTouch: false,
    gamepadApiSupported,
    connectedGamepads,
  };
}

export interface ContextWatcher {
  readonly watch: NonNullable<PlatformApi["watchContext"]>;
  /** Ends every watch. */
  dispose(): void;
}

/** Asks the context once per display frame: mini games do not document `webglcontextlost` events. */
export function createContextWatcher(clock: FrameClock): ContextWatcher {
  const stops = new Set<Unsubscribe>();
  return {
    watch(gl, listener) {
      let lost = false;
      let handle = 0;
      const check = () => {
        // Requested first, so that a listener that stops the watch cancels it.
        handle = clock.requestFrame(check);
        const now = gl.isContextLost();
        if (now === lost) return;
        lost = now;
        listener(lost ? "lost" : "restored");
      };
      handle = clock.requestFrame(check);
      const stop = () => {
        stops.delete(stop);
        clock.cancelFrame(handle);
      };
      stops.add(stop);
      return stop;
    },
    dispose() {
      for (const stop of stops) stop();
    },
  };
}

/** A clock that only moves when told to. */
export interface ManualClock extends FrameClock {
  /**
   * Moves time forward by `ms`, then runs the frames that were already requested: one display frame.
   * Frames requested while it runs wait for the next call.
   */
  advance(ms: number): void;
}

export function createManualClock(tag = "[platform/headless]"): ManualClock {
  let time = 0;
  let nextHandle = 1;
  const pending = new Map<number, () => void>();
  return {
    now: () => time,
    requestFrame(cb) {
      const handle = nextHandle++;
      pending.set(handle, cb);
      return handle;
    },
    cancelFrame(handle) {
      pending.delete(handle);
    },
    advance(ms) {
      if (!(ms >= 0)) throw new Error(`${tag} clock.advance needs ms >= 0, got ${ms}`);
      time += ms;
      const firstNew = nextHandle;
      for (const [handle, cb] of pending) {
        if (handle >= firstNew) break;
        pending.delete(handle);
        cb();
      }
    },
  };
}

function normalizeWasmPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^(?:\.\/|\/)+/, "");
}

function wasmBasename(normalizedPath: string): string {
  const slash = normalizedPath.lastIndexOf("/");
  return slash >= 0 ? normalizedPath.slice(slash + 1) : normalizedPath;
}

/**
 * Resolves a precompiled `WebAssembly.Module` from a registry keyed by logical path
 * (e.g. `"wasm/box2d.wasm"`) or basename (e.g. `"box2d.wasm"`). Falls back to an unambiguous
 * basename match when callers pass full paths or different prefixes.
 */
export function resolvePrecompiledWasm(
  modules: Readonly<Record<string, WebAssembly.Module>> | undefined,
  path: string,
): WebAssembly.Module | undefined {
  if (!modules) return undefined;
  const exact = modules[path];
  if (exact !== undefined) return exact;
  const normalized = normalizeWasmPath(path);
  const byNormalized = modules[normalized];
  if (byNormalized !== undefined) return byNormalized;
  const base = wasmBasename(normalized);
  const byBase = modules[base];
  if (byBase !== undefined) return byBase;
  let candidate: WebAssembly.Module | undefined;
  let matchCount = 0;
  for (const [key, mod] of Object.entries(modules)) {
    const keyNorm = normalizeWasmPath(key);
    if (keyNorm === normalized) return mod;
    if (wasmBasename(keyNorm) === base) {
      candidate = mod;
      matchCount += 1;
    }
  }
  return matchCount === 1 ? candidate : undefined;
}

/** Instantiates a precompiled `WebAssembly.Module` without dynamic byte compilation. */
export function instantiateWasmModule(
  tag: string,
  label: string,
  module: WebAssembly.Module,
  imports?: WebAssembly.Imports,
): Effect.Effect<WebAssembly.Instance, WasmError> {
  return Effect.tryPromise({
    try: () =>
      imports === undefined
        ? WebAssembly.instantiate(module)
        : WebAssembly.instantiate(module, imports),
    catch: (cause) =>
      new WasmError({
        path: label,
        detail: `${tag} cannot instantiate "${label}": ${String(cause)}`,
        cause,
      }),
  });
}
