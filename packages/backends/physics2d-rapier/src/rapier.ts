import type * as Glue from "@dimforge/rapier2d-deterministic/rapier_wasm2d";

type Exports = Readonly<Record<string, unknown>>;
type GlueModule = typeof Glue & { __wbg_set_wasm(exports: Exports): void } & Exports;

/** An object of a class of Rapier. */
export type Raw<Name extends keyof typeof Glue> = (typeof Glue)[Name] extends {
  readonly prototype: infer Instance;
}
  ? Instance
  : never;

/** One instance of Rapier with the classes that work on it. */
export interface Rapier {
  readonly raw: typeof Glue;
  readonly memory: WebAssembly.Memory;
  /** Calls `take` with the next bytes that Rapier would hand out as a new `Uint8Array`, without making one. */
  receive(run: () => void, take: (bytes: Uint8Array) => void): void;
}

/** The module name that `rapier_wasm2d_bg.wasm` imports its glue from. */
const IMPORTED = "./rapier_wasm2d_bg.js";
const COPY = "__wbg_new_from_slice_";

/**
 * Connects the glue to an instance of `rapier_wasm2d_bg.wasm`: instantiate it with `imports`, then pass it to `ready`. The
 * glue keeps the instance in variables of its module, so each evaluation of it belongs to one instance forever.
 */
export function connect(glue: object): {
  readonly imports: WebAssembly.Imports;
  ready(instance: WebAssembly.Instance): Rapier;
} {
  const module = glue as GlueModule;
  const copyName = Object.keys(module).find((name) => name.startsWith(COPY));
  if (!copyName) throw new Error(`[physics2d-rapier] the glue of Rapier has no ${COPY}*`);
  const copy = module[copyName] as (at: number, length: number) => number;
  let receiver: ((bytes: Uint8Array) => void) | undefined;
  let memory: WebAssembly.Memory;
  return {
    imports: {
      [IMPORTED]: {
        ...module,
        [copyName](at: number, length: number) {
          if (!receiver) return copy(at, length);
          receiver(new Uint8Array(memory.buffer, at >>> 0, length >>> 0));
          return copy(at, 0);
        },
      } as WebAssembly.ModuleImports,
    },
    ready({ exports }) {
      memory = exports.memory as WebAssembly.Memory;
      module.__wbg_set_wasm(exports);
      return {
        raw: module,
        memory,
        receive(run, take) {
          let failure: { readonly error: unknown } | undefined;
          // An error must not go through the frames of WASM: what Rust has on its stack would never be freed or unlocked.
          receiver = (bytes) => {
            try {
              take(bytes);
            } catch (error) {
              failure = { error };
            }
          };
          try {
            run();
          } finally {
            receiver = undefined;
          }
          if (failure) throw failure.error;
        },
      };
    },
  };
}
