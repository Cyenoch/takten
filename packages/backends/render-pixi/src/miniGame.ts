import type { PlatformApi as Platform } from "@takten/platform";
import { DOMAdapter, type Adapter } from "pixi.js";

/** Their hosts have no DOM, only canvases and images of their own. */
export const isMiniGame = (platform: Platform["name"]): boolean =>
  platform === "wechat" || platform === "douyin";

type Host = Pick<Platform, "name" | "clock" | "createCanvas" | "watchContext">;

/** Pixi compares contexts with its class to tell them from WebGL2. */
class WebGL1 {}

const missing = (what: string) => (): never => {
  throw new Error(`[render-pixi] Pixi wants ${what}, which a mini game does not have`);
};

/**
 * Pixi asks a new canvas for WebGL to learn how precise shaders can be, and takes `mediump` where it gets none. The
 * platform's canvases have a 2D context already, and the game's own context must not go there: Pixi ends those it tests.
 */
function probedCanvas(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext): HTMLCanvasElement {
  const getContext = canvas.getContext.bind(canvas) as (kind: string, options?: unknown) => unknown;
  const { FRAGMENT_SHADER, HIGH_FLOAT } = gl;
  const probe = {
    FRAGMENT_SHADER,
    HIGH_FLOAT,
    isContextLost: () => false,
    getShaderPrecisionFormat: (shader: number, precision: number) =>
      gl.getShaderPrecisionFormat(shader, precision),
  };
  return Object.assign(canvas, {
    getContext: (kind: string, options?: unknown) =>
      kind === "webgl" ? probe : getContext(kind, options),
  });
}

/** Pixi waits for a restored context with an event of the canvas, which is no event target on all hosts. */
function addContextEvents(
  canvas: HTMLCanvasElement,
  gl: WebGL2RenderingContext,
  { watchContext }: Host,
): void {
  if (typeof canvas.addEventListener === "function") return;
  const stops = new Map<() => void, (() => void) | undefined>();
  Object.assign(canvas, {
    addEventListener(type: string, listener: () => void) {
      if (type !== "webglcontextrestored") return;
      const stop = watchContext?.(gl, (state) => {
        if (state === "restored") listener();
      });
      stops.set(listener, stop);
    },
    removeEventListener(_type: string, listener: () => void) {
      stops.get(listener)?.();
      stops.delete(listener);
    },
  });
}

/** Lets Pixi work without a DOM. Before anything else of Pixi's is made. */
export function adaptToMiniGame(
  platform: Host,
  canvas: HTMLCanvasElement,
  gl: WebGL2RenderingContext,
): void {
  // Pixi's garbage collector reads the time from it.
  if (typeof performance === "undefined") {
    Object.assign(globalThis, { performance: { now: platform.clock.now } });
  }
  addContextEvents(canvas, gl, platform);
  DOMAdapter.set({
    createCanvas: (width = 1, height = 1) => probedCanvas(platform.createCanvas(width, height), gl),
    getWebGLRenderingContext: () => WebGL1 as typeof WebGLRenderingContext,
    getNavigator: () => ({ userAgent: "", gpu: null }),
    // Images, fonts and text come from the platform and the engine.
    getFontFaceSet: () => null,
    createImage: missing("an image element"),
    getCanvasRenderingContext2D: missing("the class of 2D contexts"),
    getBaseUrl: missing("the address of the page"),
    fetch: missing("to fetch a file"),
    parseXML: missing("to read XML"),
  } satisfies Adapter);
}
