import { basename, resolve } from "node:path";
import type { HeadlessOptions } from "@takten/platform/headless";
import { Effect, Schema } from "effect";

/** Keys are Bun's emitted filenames for both loose and embedded server assets. */
declare const TAKTEN_SERVER_INPUTS: Readonly<Record<string, string>>;

export interface ServerInput {
  readonly kind: "file" | "wasm";
  /** A static file import from the server entry or the simulation backend. */
  readonly path: string;
  /** Optional pin for a dependency with an independent identity, e.g. Rapier. */
  readonly sha256?: string;
}

export class ServerInputError extends Schema.TaggedError<ServerInputError>()("ServerInputError", {
  buildId: Schema.String,
  input: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `[server/platform] build ${this.buildId}, ${this.input}: ${this.detail}`;
  }
}

/**
 * Warm exactly the named imports before serving rooms. The lookup never resolves
 * game-supplied paths on disk. A new build acquires its own immutable snapshot.
 */
export const warmServerInputs = Effect.fn("Server.warmInputs")(function* (
  declarations: Readonly<Record<string, ServerInput>>,
): Effect.fn.Return<Pick<HeadlessOptions, "readFile" | "wasmModules">, ServerInputError> {
  const buildId = import.meta.env.BUILD_ID ?? "dev";
  const hashes = typeof TAKTEN_SERVER_INPUTS === "undefined" ? undefined : TAKTEN_SERVER_INPUTS;
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const modules = new Map<string, WebAssembly.Module>();
  for (const [input, { kind, path, sha256 }] of Object.entries(declarations)) {
    const failure = (detail: string) => new ServerInputError({ buildId, input, detail });
    const name = basename(path);
    const expected = hashes?.[name];
    if (hashes && !expected) return yield* failure("missing from this build");
    // AOT modules can have a different import.meta.dir from the embedded root.
    // Loose bundles resolve only emitted names, source imports are absolute.
    const file = Bun.isStandaloneExecutable
      ? Bun.embeddedFiles.find((asset) => "name" in asset && asset.name === name)
      : Bun.file(hashes ? resolve(import.meta.dir, name) : path);
    if (!file) return yield* failure("missing embedded input");
    const bytes = yield* Effect.tryPromise({
      try: async () => new Uint8Array(await file.arrayBuffer()),
      catch: () => failure("cannot read input"),
    });
    const digest = Bun.SHA256.hash(bytes, "hex");
    if ((expected && expected !== digest) || (sha256 && sha256 !== digest))
      return yield* failure("content digest mismatch");
    if (kind === "wasm") {
      const module = yield* Effect.tryPromise({
        try: () => WebAssembly.compile(bytes),
        catch: () => failure("invalid WASM module"),
      });
      modules.set(path, module);
      modules.set(input, module);
    } else {
      files.set(input, bytes);
    }
  }
  return {
    wasmModules: Object.freeze(Object.fromEntries(modules)),
    async readFile(input) {
      const bytes = files.get(input);
      if (!bytes) throw new ServerInputError({ buildId, input, detail: "undeclared file" });
      return bytes.slice();
    },
  };
});
