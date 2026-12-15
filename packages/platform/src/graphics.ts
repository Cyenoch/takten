import { Schema } from "effect";

/**
 * - "system": the operating system is too old, an update helps.
 * - "app": the host app is too old, an update helps.
 * - "device": this device or browser has no WebGL2.
 */
export type WebGL2Problem = "system" | "app" | "device";

/** The game cannot draw here. Releases tell the player with the start screen. */
export class WebGL2Error extends Schema.TaggedError<WebGL2Error>()("WebGL2Error", {
  platform: Schema.String,
  problem: Schema.Literals(["system", "app", "device"]),
}) {
  override get message(): string {
    return `[platform/${this.platform}] no usable WebGL2: ${this.problem}`;
  }
}

export function openWebGL2(
  platform: string,
  canvas: HTMLCanvasElement,
  attributes: WebGLContextAttributes,
  problem: WebGL2Problem,
): WebGL2RenderingContext {
  const gl = canvas.getContext("webgl2", attributes);
  if (!gl) throw new WebGL2Error({ platform, problem });
  return gl;
}
