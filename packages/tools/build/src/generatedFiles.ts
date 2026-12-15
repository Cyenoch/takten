import { ScopedRegistry, type DuplicateRegistrationError, type Project } from "@takten/tools-host";
import { Effect, FileSystem, type Scope } from "effect";

import type { AssetTarget } from "./assets";
import type { PublishedAssets } from "./runtime/assetPaths";

/** What a generated file can be made from. */
export interface FinishedCode {
  readonly project: Project;
  readonly target: AssetTarget;
  /** Absolute paths of the source files with code in the scripts. */
  readonly modules: readonly string[];
}

/** A text in the main package that depends on the finished code, e.g. the licences of what is in it. */
export interface GeneratedFile {
  content(
    code: FinishedCode,
  ): Promise<string> | Effect.Effect<string, unknown, FileSystem.FileSystem>;
}

/** The assets with more files, which are at `locate(path)`. The code has to know where they are. */
export function withFiles(
  assets: PublishedAssets,
  paths: Iterable<string>,
  locate: (path: string) => string,
): PublishedAssets {
  const files = { ...assets.files };
  for (const path of paths) {
    if (Object.hasOwn(files, path)) {
      throw new Error(`[build] the asset ${path} has the name of a generated file; rename it`);
    }
    files[path] = locate(path);
  }
  return { ...assets, files };
}

/** Games read these files like assets, also in `takten dev` and `takten run`. */
export class GeneratedFiles {
  private readonly files = new ScopedRegistry<string, GeneratedFile>("generated file");

  constructor(private readonly fs?: FileSystem.FileSystem) {}

  add(
    path: string,
    file: GeneratedFile,
    owner = "build",
  ): Effect.Effect<void, DuplicateRegistrationError, Scope.Scope> {
    return this.files.add(path, file, owner);
  }

  publish(assets: PublishedAssets, locate: (path: string) => string): PublishedAssets {
    const paths = this.files.entries().map(([path]) => path);
    return withFiles(assets, paths, locate);
  }

  contents(code: FinishedCode): Effect.Effect<ReadonlyMap<string, string>, unknown> {
    const fs = this.fs;
    const entries = this.files.entries();
    return Effect.gen(function* () {
      const contents = new Map<string, string>();
      for (const [path, file] of entries) {
        const raw = file.content(code);
        const text = Effect.isEffect(raw)
          ? yield* fs
              ? raw.pipe(Effect.provideService(FileSystem.FileSystem, fs))
              : (raw as Effect.Effect<string, unknown, never>)
          : yield* Effect.tryPromise({ try: () => raw, catch: (cause) => cause });
        contents.set(path, text);
      }
      return contents;
    });
  }
}
