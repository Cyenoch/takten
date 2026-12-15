import { type Context, type Layer, Schema } from "effect";

/**
 * Raised before any layer is built when a backend's static `Capabilities` conflict with `AppOptions`
 * (for example, rollback or determinism is required and a simulation backend lacks it).
 */
export class AppBuildError extends Schema.TaggedError<AppBuildError>()("AppBuildError", {
  problem: Schema.String,
}) {
  override get message(): string {
    return this.problem;
  }
}

/**
 * What a backend guarantees. The App checks these at build time against its own options,
 * so an incompatible backend fails on startup rather than diverging mid-game.
 */
export interface Capabilities {
  /** Same inputs give bit-identical results on every JS engine and CPU. */
  readonly deterministic: boolean;
  /**
   * All of its simulation state lives in the ECS Arena, or it restores itself through `onRestore`,
   * so snapshot / restore (rollback, replay seek) keeps it consistent.
   */
  readonly rollback: boolean;
  /** It only reads simulation state (renderers, audio), so determinism and rollback do not apply. */
  readonly presentationOnly?: boolean;
  /** Free-form extras shown in the editor and checked by `requireCapability`, e.g. `wasm`, `simd`. */
  readonly extra?: Readonly<Record<string, boolean>>;
}

export interface ProvideSpec<Id, L extends Layer.Any> {
  readonly backend: string;
  readonly capabilities: Capabilities;
  readonly layer: [Layer.Success<L>] extends [never]
    ? L
    : [Id] extends [Layer.Success<L>]
      ? L
      : never;
}

export interface Provided<TApi = unknown> {
  readonly service: Context.Key<any, TApi>;
  readonly backend: string;
  readonly capabilities: Capabilities;
  readonly api: TApi;
}
