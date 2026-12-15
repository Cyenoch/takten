/**
 * Opaque host-surface type declarations for `.takten/tsconfig.server.json` so `@takten/platform`
 * signatures imported transitively by `@takten/server` typecheck without adding `DOM` to `lib`
 * (preventing browser globals such as `window`, `document`, or `HTMLElement` from leaking into server code).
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
  getContext(contextId: "webgl2", options?: WebGLContextAttributes): WebGL2RenderingContext | null;
}
interface StereoPannerNode {}
type TexImageSource = unknown;
interface WebGL2RenderingContext {
  isContextLost(): boolean;
}
interface WebGLContextAttributes {}
declare namespace WebAssembly {
  type Imports = Bun.WebAssembly.Imports;
}
