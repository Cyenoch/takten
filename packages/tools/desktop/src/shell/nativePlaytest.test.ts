import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";

import { launchNativePlaytest, NativePlaytestError, resolveNativePlaytest } from "./nativePlaytest";

const sha256 = (data: string) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

test("resolveNativePlaytest validates contained executable and library digests and rejects tampering, traversal, or symlinks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "takten-native-playtest-"));
  try {
    const binDir = join(dir, "Game.app/Contents/MacOS");
    await mkdir(binDir, { recursive: true });
    await Bun.write(join(binDir, "game"), "#!/bin/sh\nexit 0\n");
    await chmod(join(binDir, "game"), 0o755);
    const libContent = "fake-lib";
    await Bun.write(join(binDir, "libtakten_native.dylib"), libContent);

    await Bun.write(
      join(dir, "native.json"),
      JSON.stringify({
        target: "native",
        aot: true,
        platform: "darwin-arm64",
        buildId: "abc123",
        executable: "Game.app/Contents/MacOS/game",
        bundle: "Game.app",
        libraries: [
          { path: "Game.app/Contents/MacOS/libtakten_native.dylib", sha256: sha256(libContent) },
        ],
      }),
    );

    const resolved = await Effect.runPromise(resolveNativePlaytest(dir));
    expect(resolved.manifest.target).toBe("native");
    expect(resolved.executable.endsWith("/Game.app/Contents/MacOS/game")).toBe(true);

    // Tampered library bytes are rejected with a SHA-256 mismatch error.
    await Bun.write(join(binDir, "libtakten_native.dylib"), "tampered-lib");
    const tamperErr = await Effect.runPromise(Effect.flip(resolveNativePlaytest(dir)));
    expect(tamperErr).toBeInstanceOf(NativePlaytestError);
    expect(tamperErr.reason).toContain("SHA-256 mismatch");
    await Bun.write(join(binDir, "libtakten_native.dylib"), libContent);

    // Path traversal is rejected.
    await Bun.write(
      join(dir, "native.json"),
      JSON.stringify({
        target: "native",
        aot: true,
        platform: "darwin-arm64",
        buildId: "abc123",
        executable: "../escape",
        libraries: [],
      }),
    );
    await expect(Effect.runPromise(resolveNativePlaytest(dir))).rejects.toThrow(
      /invalid path segment|NativePlaytestError/,
    );

    // Symlinked executable is rejected.
    await symlink(join(binDir, "game"), join(binDir, "game-link"));
    await Bun.write(
      join(dir, "native.json"),
      JSON.stringify({
        target: "native",
        aot: true,
        platform: "darwin-arm64",
        buildId: "abc123",
        executable: "Game.app/Contents/MacOS/game-link",
        libraries: [],
      }),
    );
    const linkErr = await Effect.runPromise(Effect.flip(resolveNativePlaytest(dir)));
    expect(linkErr).toBeInstanceOf(NativePlaytestError);
    expect(linkErr.reason).toContain("symbolic link");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("launchNativePlaytest spawns the validated native executable inside a Scope and returns its exit code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "takten-native-playtest-run-"));
  try {
    const exe = join(dir, "game");
    await Bun.write(exe, "#!/bin/sh\nexit 0\n");
    await chmod(exe, 0o755);
    await Bun.write(
      join(dir, "native.json"),
      JSON.stringify({
        target: "native",
        aot: true,
        platform: `${process.platform}-${process.arch}`,
        buildId: "run1",
        executable: "game",
        libraries: [],
      }),
    );

    const code = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* launchNativePlaytest({ buildDir: dir });
          return yield* handle.exitCode;
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
    expect(Number(code)).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
