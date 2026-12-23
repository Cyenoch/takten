import { join, relative, sep } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { digestFolder, sha256 } from "@takten/tools-host/fileDigests";
import { Effect, FileSystem } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ensureEditorDesktopBuild } from "../src/toolchain/editorDesktop";
import { BuildOutputError } from "../src/toolchain/hutch";

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const built = yield* ensureEditorDesktopBuild({ env: "stable" });
  const root = built.release.bundle;
  const output = join(process.cwd(), ".release", "desktop");
  yield* fs.makeDirectory(output, { recursive: true });
  const target = process.platform + "-" + process.arch;
  const archive = join(output, target + ".tar.gz");
  const status = yield* spawner.exitCode(
    ChildProcess.make("tar", ["-czf", archive, "-C", root, "."], {
      env: { COPYFILE_DISABLE: "1" },
      stderr: "inherit",
    }),
  );
  if (status !== 0)
    return yield* new BuildOutputError({
      path: archive,
      problem: "tar failed with exit " + status,
    });
  const bytes = yield* fs.readFile(archive);
  const digest = sha256(bytes);
  const files = yield* digestFolder(root);
  for (const [path, hash] of files) {
    if (!/^[0-9a-f]{64}$/.test(hash))
      return yield* new BuildOutputError({
        path,
        problem: "Expected regular files in desktop release",
      });
  }
  const bundlePath = (path: string) => relative(root, path).split(sep).join("/");
  const asset = target + "-" + digest + ".tar.gz";
  yield* fs.rename(archive, join(output, asset));
  yield* fs.writeFileString(
    join(output, target + ".json"),
    JSON.stringify({
      asset,
      sha256: digest,
      bytes: bytes.length,
      appBundle: bundlePath(built.appBundle),
      launcher: bundlePath(built.launcher),
      files: Object.fromEntries(files),
    }),
  );
});

program.pipe(Effect.scoped, Effect.provide(BunServices.layer), BunRuntime.runMain);
