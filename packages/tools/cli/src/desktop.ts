import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EditorDesktopLaunchError,
  launchNativeEditor,
  resolveProjectLaunchArg,
} from "@takten/tools-host/desktopLaunch";
import { digestFolder, expectFiles, sha256 } from "@takten/tools-host/fileDigests";
import { Console, Effect, FileSystem, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const DesktopAsset = Schema.Struct({
  asset: Schema.String,
  sha256: digest,
  bytes: Schema.Int,
  appBundle: Schema.String,
  launcher: Schema.String,
  files: Schema.Record(Schema.String, digest),
});
type DesktopAsset = typeof DesktopAsset.Type;

const download = (url: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.bytes();
    },
    catch: (cause) => new EditorDesktopLaunchError({ target: url, problem: String(cause) }),
  });

export const installDesktop = Effect.fn("installDesktop")(function* (
  asset: DesktopAsset,
  url: string,
  cache: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const destination = join(cache, asset.sha256);
  const expected = new Map(Object.entries(asset.files));
  const verify = (dir: string) =>
    digestFolder(dir).pipe(Effect.flatMap((actual) => expectFiles(dir, actual, expected)));
  if (yield* fs.exists(destination)) {
    yield* verify(destination);
    return destination;
  }
  yield* Console.error("Downloading Takten desktop " + asset.asset);
  const bytes = yield* download(url);
  if (bytes.length !== asset.bytes || sha256(bytes) !== asset.sha256) {
    return yield* new EditorDesktopLaunchError({
      target: url,
      problem: "Archive size or SHA-256 mismatch",
    });
  }
  yield* fs.makeDirectory(cache, { recursive: true, mode: 0o700 });
  const temp = yield* fs.makeTempDirectoryScoped({ directory: cache, prefix: "download-" });
  const staged = join(temp, "bundle");
  yield* fs.makeDirectory(staged);
  yield* Effect.tryPromise({
    try: () => new Bun.Archive(bytes).extract(staged),
    catch: (cause) => new EditorDesktopLaunchError({ target: staged, problem: String(cause) }),
  });
  yield* verify(staged);
  // A concurrent launch may have published the same complete bundle first.
  yield* fs.rename(staged, destination).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (!(yield* fs.exists(destination))) return yield* Effect.fail(error);
        yield* verify(destination);
      }),
    ),
  );
  return destination;
}, Effect.scoped);

export const launchDesktop = Effect.fn("launchDesktop")(function* (dir: string | undefined) {
  const projectDir = yield* resolveProjectLaunchArg(dir);
  if (import.meta.path.endsWith(".ts")) {
    const script = resolve(import.meta.dir, "../../desktop/scripts/editorDesktop.ts");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const args = ["--no-install", script, "launch"];
    if (projectDir) args.push(projectDir);
    const code = yield* Effect.scoped(
      spawner.exitCode(
        ChildProcess.make(process.execPath, args, {
          stdout: "inherit",
          stderr: "inherit",
        }),
      ),
    );
    if (code !== 0)
      return yield* new EditorDesktopLaunchError({ target: script, problem: "exit " + code });
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  const target = process.platform + "-" + process.arch;
  const manifest = join(import.meta.dir, "desktop", target + ".json");
  if (!(yield* fs.exists(manifest))) {
    return yield* new EditorDesktopLaunchError({
      target,
      problem: "No desktop bundle for this installation. Use takten editor --web <dir>.",
    });
  }
  const asset = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopAsset))(
    yield* fs.readFileString(manifest),
  );
  const { version } = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
  )(yield* fs.readFileString(join(import.meta.dir, "../package.json")));
  const url =
    "https://github.com/Cyenoch/takten/releases/download/%40takten%2Fcli%40" +
    version +
    "/" +
    asset.asset;
  const root = yield* installDesktop(
    asset,
    url,
    join(homedir(), ".cache", "takten", "desktop", version, target),
  );
  yield* launchNativeEditor(
    {
      launcher: join(root, asset.launcher),
      appBundle: join(root, asset.appBundle),
    },
    projectDir,
    {
      environment: {
        TAKTEN_SERVICE_MODULE: fileURLToPath(import.meta.resolve("@takten/editor/service")),
        TAKTEN_CLI_NEW_PROJECT: fileURLToPath(import.meta.resolve("@takten/cli/templates")),
      },
    },
  );
});
