import type { Effect } from "effect";

import type { WebGL2Problem } from "../graphics";
import type { ConfirmType, DeviceTier, LoadedImage } from "../types";

/** The part of `wx` / `tt` this package calls. Both hosts share these names. */

export interface HostError {
  readonly errMsg: string;
}

export interface HostCallbacks<T> {
  success(result: T): void;
  fail(error: HostError): void;
}

/** Logical pixels from the top-left corner of the screen. */
export interface HostRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface HostWindowInfo {
  readonly windowWidth: number;
  readonly windowHeight: number;
  readonly pixelRatio: number;
  readonly screenWidth?: number;
  readonly screenHeight?: number;
  /** Physical DPI, when supplied by the host. */
  readonly dpi?: number;
  /** Missing on devices without a notch. Documented as relative to the upright portrait screen. */
  readonly safeArea?: HostRect;
}

export interface HostTouch {
  readonly identifier: number;
  readonly clientX?: number;
  readonly clientY?: number;
  /** Douyin documents only these two. The canvas fills the screen, so they mean the same. */
  readonly screenX?: number;
  readonly screenY?: number;
}

export interface HostTouchEvent {
  readonly changedTouches: readonly HostTouch[];
}

export interface HostKeyEvent {
  readonly code: string;
  readonly key?: string;
}

export interface HostMouseEvent {
  readonly x: number;
  readonly y: number;
}

export interface HostMouseMoveEvent extends HostMouseEvent {
  readonly movementX: number;
  readonly movementY: number;
}

/** A reading of a sensor. */
export interface HostVector {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface HostSensorOptions extends HostCallbacks<unknown> {
  /** About every 20 ms. Douyin's typings have no choice and say 5 times a second. */
  readonly interval: "game";
}

export interface HostMouseButtonEvent extends HostMouseEvent {
  /** 0 left, 1 middle, 2 right. */
  readonly button: number;
}

export interface HostWheelEvent extends HostMouseEvent {
  /** The documentation gives no unit. */
  readonly deltaX: number;
  readonly deltaY: number;
}

export interface HostKeyboardEvent {
  readonly value: string;
}

export interface HostSubpackageTask {
  onProgressUpdate(
    listener: (progress: {
      readonly totalBytesWritten: number;
      readonly totalBytesExpectedToWrite: number;
    }) => void,
  ): void;
}

export interface HostResizeEvent {
  readonly windowWidth: number;
  readonly windowHeight: number;
}

export type HostListener<T> = (listener: (event: T) => void) => void;

/**
 * HTTP methods supported identically on both WeChat (3.8.23 lacks `PATCH`) and Douyin.
 * `DELETE` does not carry a request body because Douyin serializes `DELETE` `data` into the query string.
 */
export type HostRequestMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface HostRequestTask {
  abort(): void;
}

export interface HostRequestResult {
  readonly statusCode: number;
  readonly data: ArrayBuffer | string;
  readonly header?: Readonly<Record<string, string>>;
}

export interface HostRequestBase extends HostCallbacks<HostRequestResult> {
  readonly url: string;
  readonly header?: Readonly<Record<string, string>>;
  readonly timeout?: number;
  /** Anything but "json" keeps the host from parsing the body. */
  readonly dataType: "string";
  readonly responseType: "arraybuffer" | "text";
}

export type HostRequest =
  | (HostRequestBase & {
      readonly method?: "GET" | "DELETE";
      readonly data?: undefined;
    })
  | (HostRequestBase & {
      readonly method: "POST" | "PUT";
      readonly data?: string;
    });

export interface HostReadFile extends HostCallbacks<{ readonly data: ArrayBuffer | string }> {
  readonly filePath: string;
  /** Without it `data` is an ArrayBuffer. */
  readonly encoding?: "utf8";
}

export interface HostAudioContext {
  readonly currentTime: number;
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
  decodeAudioData(
    data: ArrayBuffer,
    success: (buffer: AudioBuffer) => void,
    fail: (error: unknown) => void,
  ): PromiseLike<AudioBuffer> | undefined;
  suspend(): PromiseLike<unknown>;
  resume(): PromiseLike<unknown>;
  close?(): PromiseLike<unknown>;
}

export interface HostInnerAudio {
  src: string;
  volume: number;
  loop: boolean;
  readonly currentTime: number;
  readonly duration: number;
  play(): void;
  pause(): void;
  stop(): void;
  seek(seconds: number): void;
  readonly onCanplay: HostListener<unknown>;
  readonly offCanplay: HostListener<unknown>;
  readonly onEnded: HostListener<unknown>;
  readonly offEnded: HostListener<unknown>;
  readonly onError: HostListener<{ readonly errMsg?: string; readonly errCode?: number }>;
  readonly offError: HostListener<{ readonly errMsg?: string; readonly errCode?: number }>;
  destroy(): void;
}

export interface HostSocketTask {
  send(options: {
    readonly data: ArrayBuffer | string;
    readonly fail: (error: { readonly errMsg?: string }) => void;
  }): void;
  close(options: {
    readonly code?: number;
    readonly reason?: string;
    readonly fail: (error: unknown) => void;
  }): void;
  onOpen(listener: (result: unknown) => void): void;
  onMessage(listener: (result: { readonly data: ArrayBuffer | string }) => void): void;
  onClose(listener: (result: { readonly code: number; readonly reason?: string }) => void): void;
  onError(listener: (error: { readonly errMsg?: string }) => void): void;
}

export interface HostDownloadTask {
  onProgressUpdate(listener: (progress: { readonly totalBytesWritten: number }) => void): void;
}

interface HostFileStat {
  readonly size: number;
  isFile(): boolean;
}

/** WeChat returns the directory itself for an empty folder and uses `stats` on each entry. */
export interface HostDirectoryStat {
  readonly stats:
    | HostFileStat
    | readonly (
        | { readonly path: string; readonly stats: HostFileStat }
        | { readonly path: string; readonly stat: HostFileStat }
      )[];
}

export interface HostFileSystem {
  readFile(options: HostReadFile): void;
  access(options: HostCallbacks<unknown> & { readonly path: string }): void;
  mkdir(
    options: HostCallbacks<unknown> & { readonly dirPath: string; readonly recursive: true },
  ): void;
  stat(
    options: HostCallbacks<HostDirectoryStat> & {
      readonly path: string;
      readonly recursive: true;
    },
  ): void;
  /** Moves a temporary file into the user folder. */
  saveFile(
    options: HostCallbacks<unknown> & { readonly tempFilePath: string; readonly filePath: string },
  ): void;
  unlink(options: HostCallbacks<unknown> & { readonly filePath: string }): void;
}

export interface HostGamepadLike {
  readonly index?: number | string;
  readonly id?: string;
  readonly connected?: boolean;
  readonly axes?: readonly number[];
  readonly buttons?: readonly { readonly pressed?: boolean; readonly value?: number }[];
  readonly vibrationActuator?: unknown;
}

export interface HostGamepadEvent {
  readonly gamepad?: HostGamepadLike;
}

/** Both hosts decode a texture source, with event listeners on Douyin and callbacks on WeChat. */
type HostImage = LoadedImage["source"] & {
  readonly width: number;
  readonly height: number;
  src: string;
} & (
    | { addEventListener(type: "load" | "error", listener: () => void): void }
    | { onload: (() => void) | null; onerror: (() => void) | null }
  );

export interface MiniGameApi {
  /** The first call returns the on-screen canvas, later calls return offscreen ones. */
  createCanvas(): HTMLCanvasElement;
  createImage(): HostImage;
  createInnerAudioContext(): HostInnerAudio;
  /** Douyin's typings say it returns nothing; its documentation shows a SocketTask. */
  connectSocket(options: {
    readonly url: string;
    readonly protocols?: string[];
    readonly fail: (error: { readonly errMsg?: string }) => void;
  }): HostSocketTask | undefined;
  /** The family name to use in `ctx.font`, or null when the file cannot be loaded. TTF only. */
  loadFont(path: string): string | null;
  getPerformance(): { now(): number };
  getFileSystemManager(): HostFileSystem;
  request(options: HostRequest): HostRequestTask | undefined;
  /** Succeeds for every status. Douyin allows 5 at once, WeChat 10 together with `request`. */
  downloadFile(
    options: HostCallbacks<{ readonly tempFilePath: string; readonly statusCode: number }> & {
      readonly url: string;
    },
  ): HostDownloadTask | undefined;

  getStorage(options: HostCallbacks<{ readonly data: unknown }> & { readonly key: string }): void;
  getStorageInfo(options: HostCallbacks<{ readonly keys: readonly string[] }>): void;
  setStorage(
    options: HostCallbacks<unknown> & { readonly key: string; readonly data: string },
  ): void;
  removeStorage(options: HostCallbacks<unknown> & { readonly key: string }): void;

  showKeyboard(
    options: HostCallbacks<unknown> & {
      readonly defaultValue: string;
      readonly maxLength: number;
      readonly multiple: boolean;
      /** False: the keyboard hides after confirm. */
      readonly confirmHold: boolean;
      readonly confirmType: ConfirmType;
    },
  ): void;
  hideKeyboard(options: { fail(error: HostError): void }): void;
  readonly onKeyboardInput: HostListener<HostKeyboardEvent>;
  readonly offKeyboardInput: HostListener<HostKeyboardEvent>;
  readonly onKeyboardConfirm: HostListener<HostKeyboardEvent>;
  readonly offKeyboardConfirm: HostListener<HostKeyboardEvent>;
  /** The keyboard was hidden, by the player or by `hideKeyboard`. */
  readonly onKeyboardComplete: HostListener<HostKeyboardEvent>;
  readonly offKeyboardComplete: HostListener<HostKeyboardEvent>;
  /** WeChat returns the task; Douyin's typings say nothing is returned. */
  loadSubpackage(
    options: HostCallbacks<unknown> & { readonly name: string },
  ): HostSubpackageTask | undefined;

  /** 1 to 60. Not in Douyin's typings. */
  setPreferredFramesPerSecond?(fps: number): void;

  readonly onShow: HostListener<unknown>;
  readonly offShow: HostListener<unknown>;
  readonly onHide: HostListener<unknown>;
  readonly offHide: HostListener<unknown>;
  readonly onTouchStart: HostListener<HostTouchEvent>;
  readonly offTouchStart: HostListener<HostTouchEvent>;
  readonly onTouchMove: HostListener<HostTouchEvent>;
  readonly offTouchMove: HostListener<HostTouchEvent>;
  readonly onTouchEnd: HostListener<HostTouchEvent>;
  readonly offTouchEnd: HostListener<HostTouchEvent>;
  readonly onTouchCancel: HostListener<HostTouchEvent>;
  readonly offTouchCancel: HostListener<HostTouchEvent>;

  // Only some clients have the rest: keyboard and gamepads are PC only.
  readonly onKeyDown?: HostListener<HostKeyEvent>;
  readonly offKeyDown?: HostListener<HostKeyEvent>;
  readonly onKeyUp?: HostListener<HostKeyEvent>;
  readonly offKeyUp?: HostListener<HostKeyEvent>;
  readonly onWindowResize?: HostListener<HostResizeEvent>;
  readonly offWindowResize?: HostListener<HostResizeEvent>;
  /** "landscape" has the home button on the right, "landscapeReverse" on the left. */
  readonly onDeviceOrientationChange?: HostListener<{ readonly value?: string } | undefined>;
  readonly offDeviceOrientationChange?: HostListener<{ readonly value?: string } | undefined>;
  startAccelerometer?(options: HostSensorOptions): void;
  stopAccelerometer?(options: HostCallbacks<unknown>): void;
  readonly onAccelerometerChange?: HostListener<HostVector>;
  readonly offAccelerometerChange?: HostListener<HostVector>;
  // Not in Douyin's typings.
  startGyroscope?(options: HostSensorOptions): void;
  stopGyroscope?(options: HostCallbacks<unknown>): void;
  readonly onGyroscopeChange?: HostListener<HostVector>;
  readonly offGyroscopeChange?: HostListener<HostVector>;
  getGamepads?(): readonly (HostGamepadLike | null | undefined)[];
  readonly onGamepadConnected?: HostListener<HostGamepadEvent | HostGamepadLike>;
  readonly offGamepadConnected?: HostListener<HostGamepadEvent | HostGamepadLike>;
  readonly onGamepadDisconnected?: HostListener<HostGamepadEvent | HostGamepadLike>;
  readonly offGamepadDisconnected?: HostListener<HostGamepadEvent | HostGamepadLike>;
  // WeChat on a PC only.
  readonly onMouseDown?: HostListener<HostMouseButtonEvent>;
  readonly offMouseDown?: HostListener<HostMouseButtonEvent>;
  readonly onMouseUp?: HostListener<HostMouseButtonEvent>;
  readonly offMouseUp?: HostListener<HostMouseButtonEvent>;
  readonly onMouseMove?: HostListener<HostMouseMoveEvent>;
  readonly offMouseMove?: HostListener<HostMouseMoveEvent>;
  readonly onWheel?: HostListener<HostWheelEvent>;
  readonly offWheel?: HostListener<HostWheelEvent>;
  /** Base library 3.2.0, as the other two. */
  requestPointerLock?(): void;
  exitPointerLock?(): void;
  isPointerLocked?(): boolean;
  /** "minimize", "normalize" or "maximize". Base library 3.8.8. */
  readonly onWindowStateChange?: HostListener<{ readonly state: string }>;
  readonly offWindowStateChange?: HostListener<{ readonly state: string }>;
  /** `level` is Android's `TRIM_MEMORY_RUNNING_*`: 5, 10 or 15. iOS gives none. */
  readonly onMemoryWarning?: HostListener<{ readonly level?: number } | undefined>;
  readonly offMemoryWarning?: HostListener<{ readonly level?: number } | undefined>;
  /** `networkType` is "none" without a connection. Douyin's typings do not say what the listener gets. */
  readonly onNetworkStatusChange?: HostListener<{ readonly networkType?: string } | undefined>;
  readonly offNetworkStatusChange?: HostListener<{ readonly networkType?: string } | undefined>;
  /** Not in Douyin's typings. */
  readonly onAudioInterruptionBegin?: HostListener<unknown>;
  readonly offAudioInterruptionBegin?: HostListener<unknown>;
  readonly onAudioInterruptionEnd?: HostListener<unknown>;
  readonly offAudioInterruptionEnd?: HostListener<unknown>;
}

export interface HostWebAssembly {
  /**
   * The documented result is `{ module, instance }` on Douyin, while WeChat's typings name the bare
   * instance and engines in production read `.instance`.
   */
  instantiate(
    path: string,
    imports: WebAssembly.Imports,
  ): Promise<WebAssembly.Instance | { readonly instance: WebAssembly.Instance }>;
}

/** The faster modes exist on iOS only; everything else reports `normal`. */
export type IosPerformanceMode = "normal" | "high" | "high-plus";

/** Everything that differs between the two hosts. */
export interface MiniGameHost {
  readonly name: "wechat" | "douyin";
  readonly api: MiniGameApi;
  getWindowInfo(): HostWindowInfo;
  /** The host's own buttons in the top-right corner, which always cover the canvas. */
  getMenuButton(): HostRect;
  /** The host's Web Audio context, unchecked; undefined when the client has none. */
  createAudioContext(): Partial<HostAudioContext> | undefined;
  /** The audio context plays nothing any more once the game was in the background. */
  readonly audioContextDiesWhenHidden: boolean;
  /** Runs on a PC, where the left mouse button arrives as a touch and the other buttons as mouse events. */
  readonly hasMouse: boolean;
  /** Why there would be no WebGL2, and whether what there is must not be used. */
  webGL2Problem(mode: IosPerformanceMode): {
    readonly problem: WebGL2Problem;
    readonly unreliable: boolean;
  };
  /** Of the host app, e.g. `zh_CN`. */
  getLanguage(): string | undefined;
  getDeviceTier(): Effect.Effect<DeviceTier>;
  /** Where the game may write files. */
  userFolder(): string;
  /** Undefined on clients too old for WASM. */
  getWebAssembly(): HostWebAssembly | undefined;
  /** The file in the game package that holds the module the game calls `path`. */
  wasmFile(path: string): string;
}
