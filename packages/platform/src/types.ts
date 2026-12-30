import type { FrameClock } from "@takten/core";
import type { Rect } from "@takten/math";
import { Context, type Effect, type Scope, type SubscriptionRef } from "effect";

import type { DownloadError } from "./downloadError";
import type { PlatformHttpSend } from "./http";
import type { Unsubscribe } from "./emitter";
import type { FontError, PlatformError, WasmError } from "./errors";

export type {
  PlatformHttpMethod,
  PlatformHttpRequest,
  PlatformHttpRequestBase,
  PlatformHttpResponse,
  PlatformHttpSend,
} from "./http";

/** Insets in CSS px from each canvas edge that notches or system bars may cover. */
export interface SafeArea {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface Viewport {
  /** Canvas size in CSS px. */
  readonly width: number;
  readonly height: number;
  readonly devicePixelRatio: number;
  readonly safeArea: SafeArea;
  /**
   * Host controls drawn over the canvas, in CSS px: the menu button in the top-right corner of a mini game.
   * The safe area leaves them out, so a HUD can use the rest of that edge. Empty on the web.
   */
  readonly occluded: readonly Rect[];
}

export type DisplayClass = "phone" | "tablet" | "desktop" | "tv";

export interface DisplayMetrics {
  /** Full display size in CSS px. */
  readonly width: number;
  readonly height: number;
  readonly devicePixelRatio: number;
  /** Device pixels per physical inch, when the host reports it. */
  readonly physicalDpi?: number;
  readonly deviceClass: DisplayClass;
  readonly reducedMotion?: boolean;
}

export interface KeyEvent {
  readonly type: "keydown" | "keyup";
  /** Physical key, `KeyboardEvent.code` ("KeyW", "Space"). Auto-repeat is never reported. */
  readonly code: string;
  /**
   * On keydown: `KeyboardEvent.key`, what the key gives in the player's layout ("z" for "KeyY" on a German keyboard,
   * "Enter", "Dead"). Missing where the host does not tell.
   */
  readonly key?: string;
}

export interface PointerInputEvent {
  readonly type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel";
  /** Stable from down to up; every simultaneous touch has its own. */
  readonly id: number;
  readonly pointerType: "mouse" | "touch" | "pen";
  /** CSS px from the canvas top-left corner. Can lie outside the canvas while a button is held. */
  readonly x: number;
  readonly y: number;
  /**
   * Buttons held after this event: 1 primary (or touching), 2 secondary, 4 middle, 8 back, 16 forward.
   * Mini games report the first three only.
   * A second mouse button pressed or released while another is held arrives as a `pointermove`.
   */
  readonly buttons: number;
  /**
   * On moves of a mouse: CSS px since the last one, also when it is not captured. While it is captured `x` and `y` stand
   * still and only these change.
   */
  readonly dx?: number;
  readonly dy?: number;
}

/** A mouse wheel or a two-finger slide on a trackpad. */
export interface WheelInputEvent {
  readonly type: "wheel";
  /** CSS px from the canvas top-left corner. */
  readonly x: number;
  readonly y: number;
  /**
   * CSS px to scroll by, positive right and down. Fractions and small steps are passed on as they come, and how much
   * one notch of a wheel gives depends on browser, system and mouse: add them up.
   */
  readonly dx: number;
  readonly dy: number;
}

/** Two fingers pinching a trackpad. A pinch on a touch screen arrives as two pointers. */
export interface ZoomEvent {
  readonly type: "zoom";
  /** CSS px from the canvas top-left corner: the point that should stay in place. */
  readonly x: number;
  readonly y: number;
  /** Factor since the last event, above 1 when the fingers spread. Multiply them up. */
  readonly scale: number;
}

/** The mouse was captured, or got free: by `releasePointer`, by the player with Esc, or by leaving the game. */
export interface CaptureEvent {
  readonly type: "capture";
  readonly captured: boolean;
}

export interface Vector3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * How the device is held and turned. The axes are those of the picture, whichever way the phone is held: x to the right,
 * y down, z into the screen.
 */
export interface MotionEvent {
  readonly type: "motion";
  /**
   * Where things fall, in g: `(0, 1, 0)` held upright, `(0, 0, 1)` lying on a table. On mini games it also has the
   * player's shaking in it.
   */
  readonly gravity: Vector3;
  /**
   * Radians turned about each axis since the last event, right-handed: about z it is clockwise for the player. Missing on
   * devices without a gyroscope.
   */
  readonly rotation?: Vector3;
}

/** Focus was lost: no key-up or pointer-up will arrive for whatever was held, so treat all of it as released. */
export interface BlurEvent {
  readonly type: "blur";
}

export type RawInputEvent =
  | KeyEvent
  | PointerInputEvent
  | WheelInputEvent
  | ZoomEvent
  | CaptureEvent
  | MotionEvent
  | BlurEvent;

/** "denied": the player, the browser or the host refused. "unsupported": there is no such thing here. */
export type Access = "granted" | "denied" | "unsupported";

export interface MotionOptions {
  /**
   * Mini games only: asks for the player's consent to the privacy policy, and gives false when it is refused. Browsers
   * ask by themselves.
   */
  readonly consent?: () => Effect.Effect<boolean>;
}

/** Plain copy of a connected gamepad in the W3C standard mapping. */
export interface GamepadSnapshot {
  readonly index: number;
  /**
   * The host's description, e.g. "DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)".
   * Missing where the host gives none.
   */
  readonly id?: string;
  /** -1..1, no dead zone applied: 0/1 left stick, 2/3 right stick; y points down. */
  readonly axes: readonly number[];
  readonly buttons: readonly { readonly pressed: boolean; readonly value: number }[];
}

export interface ConnectedGamepad {
  readonly index: number;
  readonly id: string;
}

/** Live host input capabilities. Games should react to changes rather than hardcoding device assumptions. */
export interface InputCapabilities {
  /** Physical keyboard available (desktop/web, or dynamically observed key events on touch devices). */
  readonly hasKeyboard: boolean;
  /** Touch input available (touch event observation or `maxTouchPoints > 0`). */
  readonly hasTouch: boolean;
  /** Whether the host exposes a usable gamepad polling API (regardless of whether any pad is plugged in). */
  readonly gamepadApiSupported: boolean;
  /** Currently connected gamepads. */
  readonly connectedGamepads: readonly ConnectedGamepad[];
}

export interface Rumble {
  /** 0 to 1: the heavy, low motor. */
  readonly strong: number;
  /** 0 to 1: the light, high motor. */
  readonly weak: number;
  /** Seconds. */
  readonly duration: number;
}

export interface PlatformInput {
  /** Whether this view owns local devices. Other views keep stepping with neutral input. */
  readonly isEnabled?: () => boolean;
  onEvent(listener: (event: RawInputEvent) => void): Unsubscribe;
  /** Whether touch is the primary pointing input. Used to choose UI defaults before the first input. */
  readonly touchPrimary?: boolean;
  /** Reactive input capabilities snapshot. */
  readonly capabilities?: SubscriptionRef.SubscriptionRef<InputCapabilities>;
  /** Synchronous read of current input capabilities. */
  getCapabilities?(): InputCapabilities;
  /** Subscribes to input capability changes (hot-plugged gamepads, observed keyboard/touch). */
  onCapabilitiesChange?(listener: (capabilities: InputCapabilities) => void): Unsubscribe;
  /** Polls the connected gamepads. Empty when there are none or the host has no gamepad support. */
  getGamepads(): readonly GamepadSnapshot[];
  /** The same object as `Platform.getViewport()`. Pointer coordinates live in its width and height. */
  getViewport(): Viewport;
  /**
   * Shakes the gamepad with that `GamepadSnapshot.index`, instead of what it was doing. Does nothing where the pad,
   * the browser or the host cannot.
   */
  rumble(index: number, effect: Rumble): void;
  /**
   * What is printed on the keys, by `KeyEvent.code`: "KeyY" is "z" on a German keyboard. Only keys that write a
   * character. Empty where the host does not tell; `KeyEvent.key` gives the name of a key once it is pressed.
   */
  getKeyNames(): Effect.Effect<ReadonlyMap<string, string>>;
  /**
   * Hides the mouse and keeps it in the game, for looking around. Call it from a listener when a button or key goes down:
   * browsers refuse it otherwise, and for about a second after the player pressed Esc.
   */
  capturePointer(): Effect.Effect<Access>;
  releasePointer(): void;
  /**
   * Starts `MotionEvent`s. Call it from a listener when a touch ends (`pointerup`): iOS asks the player only then.
   * The answer takes up to a second on a device that has no sensor. The sensors rest while the game is hidden.
   */
  startMotion(options?: MotionOptions): Effect.Effect<Access, PlatformError>;
  stopMotion(): void;
}

/** Both mini-game hosts document a 1 MB value limit. Smaller writes can still fail at the host. */
export const MINI_GAME_MAX_ITEM_BYTES = 1024 * 1024;

export interface PlatformStorage {
  /** Exclusive access across independent handles to this storage. Abort cancels a queued request. */
  withLock?(name: string, task: () => Promise<void>, signal: AbortSignal): Promise<void>;
  /** Upper bound for one UTF-8 value, when known. */
  readonly maxItemBytes?: number;
  /** A snapshot of logical keys, in host order. */
  listKeys?(): Effect.Effect<readonly string[], PlatformError>;
  get(key: string): Effect.Effect<string | null, PlatformError>;
  set(key: string, value: string): Effect.Effect<void, PlatformError>;
  remove(key: string): Effect.Effect<void, PlatformError>;
}

export interface PlatformClipboard {
  readText(): Effect.Effect<string, PlatformError>;
  writeText(text: string): Effect.Effect<void, PlatformError>;
}

/** "critical": the host may end the game soon. Free what can be loaded again. */
export type MemoryPressure = "low" | "critical";

export interface PlatformLifecycle {
  /** Covered, in the background or, on a PC, minimized. */
  readonly hidden: boolean;
  onHide(listener: () => void): Unsubscribe;
  onShow(listener: () => void): Unsubscribe;
  /** Request browser confirmation before leaving until released. Other hosts ignore this. */
  preventUnload(): Unsubscribe;
  /** Mini games only: browsers do not tell. */
  onMemoryPressure(listener: (level: MemoryPressure) => void): Unsubscribe;
}

export interface LoadedImage {
  readonly width: number;
  readonly height: number;
  /** Decoded and ready for `texImage2D`. Mini games return their own image object here. */
  readonly source: TexImageSource;
}

export type ContextState = "lost" | "restored";

/** Label of the confirm key on a phone keyboard. */
export type ConfirmType = "done" | "next" | "search" | "go" | "send";

export interface TextInputOptions {
  /** Default "". */
  readonly value?: string;
  /** Default false. Enter adds a line; on the web Ctrl+Enter or Cmd+Enter confirms. */
  readonly multiline?: boolean;
  readonly maxLength?: number;
  /** Default "done". */
  readonly confirmType?: ConfirmType;
  /**
   * Where the field is drawn, in canvas CSS px. The web places its hidden field there so that the IME
   * candidate window opens next to it. Mini games show their own text box above the keyboard instead.
   */
  readonly rect?: Rect;
}

export type TextInputEvent =
  | { readonly type: "value"; readonly value: string }
  /** Caret or selected range as UTF-16 offsets. Web only: mini-game keyboards edit their own text box. */
  | { readonly type: "selection"; readonly start: number; readonly end: number }
  /** Text the IME is still composing, already part of `value`; "" when it is done. Web only. */
  | { readonly type: "composition"; readonly text: string }
  | { readonly type: "confirm"; readonly value: string }
  /** The session ended, from either side; always the last event. `error` when the keyboard could not open. */
  | { readonly type: "close"; readonly value: string; readonly error?: Error };

export interface TextInputSession {
  readonly value: string;
  /** Hides the keyboard. The listener still gets "close". */
  close(): void;
}

export interface PlatformTextInput {
  /**
   * Shows the keyboard. Only one session is open at a time; opening another closes this one. Events
   * describe changes from `options.value` with the caret at its end. On the web, call it from a raw input
   * listener: iOS shows the keyboard only while a touch is being handled.
   */
  open(options: TextInputOptions, listener: (event: TextInputEvent) => void): TextInputSession;
}

/** Calls, alarms or ads holding the audio device. Between begin and end no sound can start. */
export interface PlatformAudioInterruption {
  readonly interrupted: boolean;
  onBegin(listener: () => void): Unsubscribe;
  onEnd(listener: () => void): Unsubscribe;
}

/**
 * The part of Web Audio that sound effects need. The web hands out its AudioContext. WeChat's context has
 * no StereoPanner; Douyin's is only used when it has every required member at run time.
 */
export interface PlatformAudioContext {
  /** Seconds. */
  readonly currentTime: number;
  /** "running" while sound can be heard. */
  readonly state: string;
  readonly destination: AudioNode;
  createGain(): GainNode;
  createBufferSource(): AudioBufferSourceNode;
  createStereoPanner?(): StereoPannerNode;
  createDynamicsCompressor?(): DynamicsCompressorNode;
  createBiquadFilter?(): BiquadFilterNode;
  createDelay?(maxSeconds: number): DelayNode;
  createChannelSplitter?(outputs: number): ChannelSplitterNode;
  createChannelMerger?(inputs: number): ChannelMergerNode;
  decodeAudioData(data: ArrayBuffer): Promise<AudioBuffer>;
  suspend(): Promise<void>;
  resume(): Promise<void>;
}

export type AudioStreamEvent =
  | { readonly type: "canplay" }
  | { readonly type: "ended" }
  | { readonly type: "error"; readonly message: string };

/** Plays a file while the host decodes it, so it is never held as PCM. Mini games: InnerAudioContext. */
export interface PlatformAudioStream {
  src: string;
  /** 0..1 */
  volume: number;
  loop: boolean;
  /** Seconds. */
  readonly currentTime: number;
  /** Seconds; 0 until known. */
  readonly duration: number;
  play(): void;
  pause(): void;
  /** Pauses and goes back to the start. */
  stop(): void;
  seek(seconds: number): void;
  onEvent(listener: (event: AudioStreamEvent) => void): Unsubscribe;
  destroy(): void;
}

export interface PlatformWebGPU {
  /** For the adapter and the device. That it exists does not mean that there is an adapter. */
  readonly gpu: GPU;
  /**
   * The WebGPU context of the main canvas. From then on this canvas cannot give WebGL2, so get and test a device first.
   * Throws if the canvas already has another kind of context.
   */
  createContext(): GPUCanvasContext;
  /**
   * Puts a new main canvas without a context in the place of the old one, for a renderer that goes back to WebGL2.
   * It has the same attributes and gets the input from then on. Keys and pointers that are held count as released, with a
   * "blur" event, and a captured mouse is free again.
   */
  replaceCanvas(): HTMLCanvasElement;
}

export interface FontDescriptors {
  /** CSS font-variation-settings, e.g. `'"wght" 650, "wdth" 80'`. */
  readonly variationSettings?: string;
  /** CSS font-feature-settings, e.g. `'"tnum" 1'`. */
  readonly featureSettings?: string;
  /**
   * What the file itself contains. The browser adds a fake bold or slant on top of a file that is not declared as
   * such. Mini games read it from the file and ignore both.
   */
  readonly weight?: "bold";
  readonly style?: "italic";
}

export interface SubpackageProgress {
  /** Bytes. */
  readonly loaded: number;
  readonly total: number;
  /** Why it stands still: an attempt failed, and another one follows by itself. */
  readonly problem?: DownloadError;
}

/** Files that stay on the device between starts. Not a place for saves: the host may clear it, and so does the engine. */
export interface PlatformFileStore {
  /** Name to bytes. */
  list(): Effect.Effect<ReadonlyMap<string, number>, DownloadError>;
  /**
   * Downloads to a temporary file. Resolves for every answer, whatever its status; rejects when there was none. At most
   * 5 run at once, and the others wait.
   */
  download(
    url: string,
    onProgress?: (bytes: number) => void,
  ): Effect.Effect<{ readonly path: string; readonly status: number }, DownloadError>;
  /** Moves a temporary file into the store. */
  keep(path: string, name: string): Effect.Effect<void, DownloadError>;
  remove(name: string): Effect.Effect<void, DownloadError>;
  /** What `loadImage` and the others get, also before the file is there. */
  path(name: string): string;
}

export type SocketState = "connecting" | "open" | "closed";

export type SocketEvent =
  | { readonly type: "open"; readonly protocol: string }
  /** `data` is a view that is only valid during the call; copy what you keep. A string is a text frame. */
  | { readonly type: "message"; readonly data: Uint8Array | string }
  /**
   * Always the last event, exactly once: after the far end closed, after `close`, when the scope closed
   * (1001), and when the connection broke or never opened (1006, with `error`). Errors name only the origin of the URL.
   */
  | {
      readonly type: "close";
      readonly code: number;
      readonly reason: string;
      readonly error?: Error;
    };

export interface SocketOptions {
  readonly protocols?: readonly string[];
}

/** A WebSocket. No event fires before `connectSocket` returns. */
export interface PlatformSocket {
  /** A local client may publish its installed state on the connection that supplied it. */
  readonly onClientPhase?: (phase: "loading" | "ready" | "playing", seat: number) => void;
  readonly state: SocketState;
  readonly protocol: string | undefined;
  /** Bytes queued but not yet sent; undefined where the host does not tell (mini games). */
  readonly bufferedAmount: number | undefined;
  /** Throws unless `open`. Done with the bytes when it returns: the buffer may be reused. */
  send(data: Uint8Array | string): void;
  /** `code` is 1000 (default) or 3000–4999; `reason` at most 123 bytes of UTF-8. The close event follows. */
  close(code?: number, reason?: string): void;
  onEvent(listener: (event: SocketEvent) => void): Unsubscribe;
}

/** "unknown": the host does not say. Start like "mid" and watch the first seconds. */
export type DeviceTier = "low" | "mid" | "high" | "unknown";

/**
 * Everything the engine needs from its host. No member assumes a DOM: mini-game targets map these to
 * `wx.createCanvas`, `wx.onTouchStart`, `wx.getWindowInfo`, `WXWebAssembly.instantiate` and so on.
 */
export interface PlatformApi {
  /** Public loopback listener supplied only by the Web development host. */
  readonly developmentOrigin?: string;
  /** Available to the two game views in a paired Web playtest. */
  readonly roomPlaytest?: {
    /** After the server releases a pending reservation, close its session and await this before requeuing. */
    cancelled(roomIncarnation: string): Effect.Effect<void, PlatformError>;
    /** Confirm this player's authoritative result, even if the room socket has already closed. */
    settled(roomIncarnation: string): void;
    /** Pass a pool key (1–256 characters). Different keys return mismatch to both views.
     * Matching keys wait for both old sockets to close. Interrupt to withdraw. */
    nextRound(pool: string): Effect.Effect<"ready" | "mismatch", PlatformError>;
  };
  readonly name: string;
  readonly clock: FrameClock;
  readonly input: PlatformInput;
  readonly storage: PlatformStorage;
  readonly lifecycle: PlatformLifecycle;
  /** Reactive foreground/background state (`true` while hidden). */
  readonly hidden: SubscriptionRef.SubscriptionRef<boolean>;
  /** Reactive connectivity signal (`true` when online or reconnected). */
  readonly online: SubscriptionRef.SubscriptionRef<boolean>;
  readonly textInput: PlatformTextInput;
  /** Never fires on the web, where a hidden page and the first gesture already cover it. */
  readonly audioInterruption: PlatformAudioInterruption;
  /**
   * The one Web Audio context, created on the first call; undefined where the host has no usable one. The
   * platform layer owns it and closes it on release. Where a context stays silent after the background (WeChat on
   * iOS 17.5+), it is replaced before `onShow` fires, so call this again then.
   */
  getAudioContext(): PlatformAudioContext | undefined;
  /** A new streaming player. Destroy it when done: mini games limit how many exist at once. */
  createAudioStream(): PlatformAudioStream;
  /**
   * The main canvas, the same object until `webGPU.replaceCanvas`. Mini games return their host canvas, which supports
   * `getContext` and `width` / `height` but is not a DOM node. The renderer sets the backing size.
   */
  getCanvas(): HTMLCanvasElement;
  /**
   * The WebGL2 context of the main canvas. The first context a canvas gives decides its kind and its attributes, so get
   * it here before anything else asks the canvas. Name every attribute that matters: what is left out has the default of
   * the browser, so `antialias` and `depth` are on and `stencil` is off. Throws a `WebGL2Error` that says what the player
   * can do.
   */
  createWebGL2(attributes?: WebGLContextAttributes): WebGL2RenderingContext;
  /**
   * Missing where there is no WebGPU: in mini games, old browsers and pages without https. The browser is only asked
   * when this is read.
   */
  readonly webGPU?: PlatformWebGPU | undefined;
  /**
   * What the player reads, the preferred one first, as `zh-CN`: for `languages` of `i18nPlugin`. The browser's list; in
   * a mini game only the language of the host app. Empty where the host does not tell.
   */
  readonly languages: readonly string[];
  /** How fast the device is, where the host knows: WeChat. */
  getDeviceTier(): Effect.Effect<DeviceTier>;
  /**
   * Display frames per second, 1 to 60, for a still menu or a weak device. The simulation makes the same steps. Until
   * the first call the display decides.
   */
  setFrameRate(fps: number): void;
  /**
   * Opens a WebSocket (`ws://` or `wss://`; mini games need `wss://` on a domain listed in their console) tied to the
   * caller's `Scope`. Defects at once for a URL of another scheme; everything else arrives as a close event.
   */
  connectSocket(
    url: string,
    options?: SocketOptions,
  ): Effect.Effect<PlatformSocket, never, Scope.Scope>;
  getViewport(): Viewport;
  /** Current display metrics, where the host reports them. */
  getDisplay?(): DisplayMetrics;
  /** Called when the size, pixel ratio or safe area changed. */
  onResize(listener: (viewport: Viewport) => void): Unsubscribe;
  /** Called when the device is online again, or in another network. */
  onOnline(listener: () => void): Unsubscribe;
  /**
   * Reports when the WebGL context of the main canvas is lost or restored. After "lost" nothing is drawn;
   * after "restored" every GPU resource has to be uploaded again. Missing on hosts without a canvas.
   */
  watchContext?(
    gl: Pick<WebGL2RenderingContext, "isContextLost">,
    listener: (state: ContextState) => void,
  ): Unsubscribe;
  /**
   * A new offscreen canvas with a 2D context, for glyph atlases, text measurement and Pixi's DOMAdapter.
   * It is never on screen and never the main canvas.
   */
  createCanvas(width: number, height: number): HTMLCanvasElement;
  /**
   * Loads a font file and resolves with the family name to use in `ctx.font` (quote it there). Mini games
   * choose that name themselves and ignore `family`; they read TTF only. Fails with `DownloadError` or `FontError`.
   */
  loadFont(
    path: string,
    family: string,
    descriptors?: FontDescriptors,
  ): Effect.Effect<string, DownloadError | FontError>;
  loadImage(url: string): Effect.Effect<LoadedImage, DownloadError | PlatformError>;
  /**
   * Where a build put an image, as a texture path for `loadImage`: `"hero.png"` may have become
   * `"atlas/main-0.png#xywh=2,2,64,64"`. A texture loader calls it before it reads the region. Missing when
   * every image is its own file.
   */
  texturePath?(path: string): string;
  /**
   * A whole image, by its path without a region, as an `.astc` file: a header of 16 bytes, then the blocks. Linear,
   * without mipmaps, with premultiplied alpha. For GPUs with `WEBGL_compressed_texture_astc`; all others use
   * `loadImage`. Undefined if the build made none of this image, and missing if it made none at all.
   */
  compressedTexture?(
    path: string,
  ): Effect.Effect<Uint8Array<ArrayBuffer>, DownloadError | PlatformError> | undefined;
  fetchBytes(url: string): Effect.Effect<Uint8Array<ArrayBuffer>, DownloadError | PlatformError>;
  fetchText(url: string): Effect.Effect<string, DownloadError | PlatformError>;
  /**
   * Sends a constrained HTTP request (`GET | POST | PUT | DELETE`, no body on `GET`/`DELETE`),
   * aborting the in-flight request when the Effect fiber is interrupted. Available on all four targets.
   */
  readonly httpSend: PlatformHttpSend;
  /** Dedicated local package acquired by loadWasm for this exact logical import, if assigned. */
  wasmSubpackage?(path: string): string | undefined;
  /** Load the package owning a deferred visual or audio asset, if any. */
  prepareAsset?(path: string): Effect.Effect<void, DownloadError>;
  /**
   * Instantiates a WASM module shipped with the game. Pass a path inside the game package, not a
   * remote URL or bytes: mini games can only instantiate from package files.
   */
  loadWasm(
    path: string,
    imports?: WebAssembly.Imports,
  ): Effect.Effect<WebAssembly.Instance, DownloadError | WasmError>;
  /**
   * Downloads and runs a subpackage of a mini game (a `name` or `root` from game.json); later calls for
   * the same name share the first one. Resolves at once on the web, which has no subpackages. Tries again for a minute
   * if the network fails, and then fails with a `DownloadError`; call it again for another minute.
   */
  loadSubpackage(
    name: string,
    onProgress?: (progress: SubpackageProgress) => void,
  ): Effect.Effect<void, DownloadError>;
  /** Mini games only: browsers keep what they load by themselves. */
  readonly fileStore?: PlatformFileStore;
  /** Host clipboard access where supported (web, mini games, sandbox). */
  readonly clipboard?: PlatformClipboard;
}

/** Service key for the active host platform (`webPlatform`, `wechatPlatform`, `douyinPlatform`, `headlessPlatform`). */
export class Platform extends Context.Service<Platform, PlatformApi>()(
  "@takten/platform/Platform",
) {}
