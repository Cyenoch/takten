/**
 * Shared game modules need these host types in `.takten/tsconfig.server.json`.
 * Loading all of `DOM` would also expose `window` and `document` to server code.
 */
interface AudioBuffer {}
interface AudioBufferSourceNode {}
interface AudioNode {}
interface BiquadFilterNode {}
interface ChannelMergerNode {}
interface ChannelSplitterNode {}
interface DelayNode {}
interface DynamicsCompressorNode {}
interface GainNode {}
interface GamepadButton {
  readonly pressed: boolean;
  readonly value: number;
}
interface Gamepad {
  readonly index: number;
  readonly id: string;
  readonly connected: boolean;
  readonly mapping: string;
  readonly buttons: readonly GamepadButton[];
  readonly axes: readonly number[];
  readonly vibrationActuator?: GamepadHapticActuator | null;
}
interface GamepadHapticActuator {
  playEffect(type: string, params?: Record<string, unknown>): Promise<unknown>;
}
interface GPU {}
interface GPUCanvasContext {}
interface HTMLCanvasElement {
  getContext(contextId: "2d"): CanvasRenderingContext2D | null;
  getContext(contextId: "webgl2", options?: WebGLContextAttributes): WebGL2RenderingContext | null;
}
interface CanvasRenderingContext2D {
  font: string;
  measureText(text: string): TextMetrics;
}
interface TextMetrics {
  readonly width: number;
  readonly fontBoundingBoxAscent: number;
  readonly fontBoundingBoxDescent: number;
}
type LockManager = Navigator["locks"];
interface StereoPannerNode {}
type TexImageSource = unknown;
interface WebGL2RenderingContext {
  isContextLost(): boolean;
}
interface WebGLContextAttributes {}
declare namespace WebAssembly {
  type Exports = Bun.WebAssembly.Exports;
  type Imports = Bun.WebAssembly.Imports;
  type ModuleImports = Bun.WebAssembly.ModuleImports;
}
