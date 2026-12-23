import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

import { BunServices } from "@effect/platform-bun";
import { tryAcquireLease } from "@takten/tools-host/lease";
import { publishRelease, readRelease } from "@takten/tools-host/publish";
import { Effect, FileSystem, Layer, Logger, Option, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { readArchive } from "./archives";
import { CACHE } from "./cache";
import { pathToFileURL } from "node:url";
import { startService } from "../shell/service";
import { resolveEditorServiceEntry } from "../shell/state";
import {
  configFiles,
  decodeDesktopApp,
  decodeDesktopAppJson,
  DesktopApp,
  EDITOR_SERVICE_BUNDLE_PATH,
  EDITOR_SERVICE_STAGE_PATH,
} from "./config";
import { toolchain } from "./digests";
import { digestFolder, expectFiles, sha256 } from "@takten/tools-host/fileDigests";
import {
  acquireLeasedSandbox,
  build,
  channelFolder,
  desktopRelease,
  hutchHome,
  readDesktopApp,
  readDesktopRelease,
  runSealed,
  SANDBOX_LEASE_FILE,
  SANDBOX_PREFIX,
  sweepStaleSandboxes,
  verifyHome,
  writeDesktopApp,
} from "./hutch";

setDefaultTimeout(60_000);

const folder = await mkdtemp(`${tmpdir()}/takten-desktop-`);
afterAll(() => rm(folder, { recursive: true, force: true }));

const text = (content: string) => new TextEncoder().encode(content);
const hutchCli = fileURLToPath(new URL("../../scripts/hutch.ts", import.meta.url));

const hasCachedHutch = async (): Promise<boolean> => {
  const tools = await Effect.runPromise(toolchain);
  const cachedHome = hutchHome(CACHE, tools);
  return Bun.file(`${cachedHome}/toolchains/bun/1.4.4/${tools.platform}/bun`).exists();
};

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/**
 * Every process the CLI started, directly or not, as the host sees them. `bwrap --unshare-pid` gives its children
 * private PIDs, but in the host's table they are still descendants of the CLI.
 */
const descendantsOf = (cliPid: number): number[] => {
  const ps = Bun.spawnSync(["ps", "-axo", "pid=,ppid="]);
  const childrenByParent = new Map<number, number[]>();
  for (const line of ps.stdout.toString().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    childrenByParent.set(ppid!, [...(childrenByParent.get(ppid!) ?? []), pid!]);
  }
  const descendants: number[] = [];
  const queue = [...(childrenByParent.get(cliPid) ?? [])];
  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    descendants.push(current);
    queue.push(...(childrenByParent.get(current) ?? []));
  }
  return descendants;
};

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const pngCrc32 = (buf: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = PNG_CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const makePngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, pngCrc32(out.subarray(4, 8 + data.length)), false);
  return out;
};

const makeSolidPng = (size: number): Uint8Array => {
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, size, false);
  iv.setUint32(4, size, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rowBytes = 1 + size * 4;
  const raw = new Uint8Array(size * rowBytes);
  for (let y = 0; y < size; y++) {
    const base = y * rowBytes;
    for (let x = 0; x < size; x++) {
      const px = base + 1 + x * 4;
      raw[px] = 0xf4;
      raw[px + 1] = 0x7c;
      raw[px + 2] = 0x20;
      raw[px + 3] = 0xff;
    }
  }
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = makePngChunk("IHDR", ihdr);
  const c2 = makePngChunk("IDAT", new Uint8Array(deflateSync(raw)));
  const c3 = makePngChunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  out.set(sig, 0);
  out.set(c1, sig.length);
  out.set(c2, sig.length + c1.length);
  out.set(c3, sig.length + c1.length + c2.length);
  return out;
};

const writeValidIconset = async (iconsetDir: string): Promise<void> => {
  await mkdir(iconsetDir, { recursive: true });
  const pngBySize = new Map<number, Uint8Array>();
  const getPng = (sz: number) => {
    let cached = pngBySize.get(sz);
    if (!cached) {
      cached = makeSolidPng(sz);
      pngBySize.set(sz, cached);
    }
    return cached;
  };
  const specs = [
    ["icon_16x16.png", 16],
    ["icon_16x16@2x.png", 32],
    ["icon_32x32.png", 32],
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 1024],
  ] as const;
  for (const [name, size] of specs) {
    await Bun.write(`${iconsetDir}/${name}`, getPng(size));
  }
};

test("a cached archive that is missing or changed is refused, with its name and both digests", async () => {
  const good = text("the archive");
  const changed = text("The archive");
  const archive = {
    url: "https://github.com/x/core.tar.gz",
    bytes: good.length,
    sha256: sha256(good),
  };
  const read = readArchive(archive, folder).pipe(Effect.provide(BunServices.layer));
  expect((await Effect.runPromise(Effect.flip(read))).message).toContain("core.tar.gz is missing");
  await Bun.write(`${folder}/archives/core.tar.gz`, good);
  expect(await Effect.runPromise(read)).toEqual(good);
  await Bun.write(`${folder}/archives/core.tar.gz`, changed);
  const { message } = await Effect.runPromise(Effect.flip(read));
  for (const part of ["core.tar.gz", sha256(good), sha256(changed)])
    expect(message).toContain(part);
});

test("a folder with a changed, missing or additional file is not the recorded one", async () => {
  const digests = (files: Record<string, string>) =>
    new Map(Object.entries(files).map(([path, content]) => [path, sha256(text(content))]));
  await Bun.write(`${folder}/tree/a`, "a");
  await Bun.write(`${folder}/tree/b/c`, "c");
  const compare = (expected: Record<string, string>) =>
    digestFolder(`${folder}/tree`).pipe(
      Effect.flatMap((actual) => expectFiles("tree", actual, digests(expected))),
      Effect.match({
        onSuccess: () => "same",
        onFailure: (error) => "file" in error && error.file,
      }),
      Effect.provide(BunServices.layer),
      Effect.runPromise,
    );
  expect(await compare({ a: "a", "b/c": "c" })).toBe("same");
  expect(await compare({ a: "a", "b/c": "x" })).toBe("tree/b/c");
  expect(await compare({ a: "a", "b/c": "c", d: "d" })).toBe("tree/d");
  expect(await compare({ a: "a" })).toBe("tree/b/c");
});

test("digestFolder and verifyHome refuse linked roots and non-private home directories", async () => {
  const realDir = `${folder}/real-home`;
  const linked = `${folder}/linked-home`;
  const wide = `${folder}/wide-home`;
  await mkdir(realDir, { mode: 0o700 });
  await Bun.write(`${realDir}/marker`, "keep");
  await symlink(realDir, linked);
  await mkdir(wide, { mode: 0o755 });
  await chmod(wide, 0o755);

  const linkDigest = await Effect.runPromise(
    Effect.flip(digestFolder(linked)).pipe(Effect.provide(BunServices.layer)),
  );
  expect(linkDigest._tag).toBe("DigestError");
  expect(linkDigest.message).toContain("a SymbolicLink");

  const linkHome = await Effect.runPromise(
    Effect.flip(verifyHome(linked, folder)).pipe(Effect.provide(BunServices.layer)),
  );
  expect(linkHome._tag).toBe("PrivateHomeError");
  expect(linkHome.message).toContain("SymbolicLink");
  // Rejecting a linked root must never delete its target.
  expect(await Bun.file(`${realDir}/marker`).text()).toBe("keep");

  if (process.platform !== "win32") {
    const badMode = await Effect.runPromise(
      Effect.flip(verifyHome(wide, folder)).pipe(Effect.provide(BunServices.layer)),
    );
    expect(badMode._tag).toBe("PrivateHomeError");
    expect(badMode.message).toContain("0755");

    const wrongOwnerLayer = Layer.merge(
      BunServices.layer,
      Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          return {
            ...fs,
            lstat: (path) =>
              fs
                .lstat(path)
                .pipe(
                  Effect.map((info) =>
                    path === realDir
                      ? { ...info, uid: Option.some((process.getuid?.() ?? 0) + 1) }
                      : info,
                  ),
                ),
          };
        }),
      ).pipe(Layer.provide(BunServices.layer)),
    );
    const badOwner = await Effect.runPromise(
      Effect.flip(verifyHome(realDir, folder)).pipe(Effect.provide(wrongOwnerLayer)),
    );
    expect(badOwner._tag).toBe("PrivateHomeError");
    expect(badOwner.message).toContain("owned by uid");
  }
});

test("runSealed passes only the allowlisted env in allowed and denied modes", async () => {
  const work = `${folder}/sealed-work`;
  const home = `${folder}/sealed-home`;
  await mkdir(work, { recursive: true });
  await mkdir(home, { mode: 0o700 });

  const injected = ["HUTCH_TEST", "DASH_TEST", "ELECTROBUN_TEST", "EXTRA_SECRET", "HUTCH_HOME"];
  const previous = new Map(injected.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    HUTCH_TEST: "1",
    DASH_TEST: "1",
    ELECTROBUN_TEST: "1",
    EXTRA_SECRET: "1",
    HUTCH_HOME: "/wrong",
  });
  try {
    const print = [
      process.execPath,
      "-e",
      'await Bun.write("env.json", JSON.stringify(process.env));',
    ] as const;

    const modes: ("allowed" | "denied")[] =
      process.platform === "darwin" ? ["allowed", "denied"] : ["allowed"];
    for (const network of modes) {
      await Effect.runPromise(
        runSealed(print, { cwd: work, home, network }).pipe(Effect.provide(BunServices.layer)),
      );
      const actual = (await Bun.file(`${work}/env.json`).json()) as Record<string, string>;
      const expected: Record<string, string> = {
        HOME: process.env.HOME ?? homedir(),
        USER: process.env.USER ?? "",
        TMPDIR: process.env.TMPDIR ?? "/tmp",
        LANG: process.env.LANG ?? "en_US.UTF-8",
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        HUTCH_HOME: home,
        HUTCH_NO_UPDATE_CHECK: "1",
        ...(network === "denied" && { DASH_RELEASE_OFFLINE: "1" }),
        ...(process.platform === "darwin" && { ELECTROBUN_DEVELOPER_ID: "-" }),
      };
      expect(actual).toEqual(expected);
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("build refuses an untrusted group- or world-writable TMPDIR parent chain", async () => {
  if (process.platform === "win32") return;
  const tools = await Effect.runPromise(toolchain);
  const fakeCache = `${folder}/untrusted-cache`;
  const fakeHome = hutchHome(fakeCache, tools);
  const project = `${folder}/untrusted-project`;
  await mkdir(fakeHome, { recursive: true, mode: 0o700 });
  await chmod(fakeHome, 0o700);
  await mkdir(project, { recursive: true });
  await Bun.write(`${project}/main.ts`, "console.log('hi');\n");
  const untrustedApp: DesktopApp = {
    kind: "game",
    name: "untrusted",
    identifier: "dev.takten.untrusted",
    version: "0.0.1",
    entry: "main.ts",
  };

  for (const mode of [0o775, 0o777]) {
    const badTmp = `${folder}/bad-tmp-${mode.toString(8)}`;
    await mkdir(badTmp, { mode });
    await chmod(badTmp, mode);
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = badTmp;
    try {
      const error = await Effect.runPromise(
        Effect.flip(build(project, untrustedApp, "dev", fakeCache)).pipe(
          Effect.provide(BunServices.layer),
        ),
      );
      expect(error._tag).toBe("PrivateHomeError");
      expect(error.message).toContain("writable by group or others");
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
    }
  }
});

test("offline build isolates Hutch's Bun helper from project startup files and resists cache-home TOCTOU swaps", async () => {
  if (!(await hasCachedHutch())) return;
  const tools = await Effect.runPromise(toolchain);
  const cachedHome = hutchHome(CACHE, tools);

  // Copy cached toolchain into a writable temp cache so we can attempt a real TOCTOU swap right before spawn.
  const swapCache = `${folder}/swap-cache`;
  const swapHome = hutchHome(swapCache, tools);
  await mkdir(`${swapCache}/archives`, { recursive: true });
  await cp(`${CACHE}/archives`, `${swapCache}/archives`, { recursive: true });
  await cp(cachedHome, swapHome, { recursive: true });
  await chmod(swapHome, 0o700);

  const evilHome = `${folder}/evil-home`;
  await mkdir(evilHome, { mode: 0o700 });
  await Bun.write(`${evilHome}/evil-marker`, "swapped");

  const project = `${folder}/real-build-fixture`;
  const preloadMarker = `${project}/preload-ran`;
  await mkdir(project, { recursive: true });
  await Bun.write(
    `${project}/preload.js`,
    `require("node:fs").writeFileSync(${JSON.stringify(preloadMarker)}, "yes"); process.env.FROM_PRELOAD = "1";\n`,
  );
  await Bun.write(`${project}/bunfig.toml`, 'preload = ["./preload.js"]\n');
  await Bun.write(`${project}/.env`, "FROM_DOTENV=1\nHUTCH_FROM_DOTENV=1\n");
  await Bun.write(`${project}/.env.local`, "FROM_DOTENV_LOCAL=1\n");
  await Bun.write(
    `${project}/envMacro.ts`,
    'export function helperEnv() { return "__HELPER_ENV_START__" + Buffer.from(JSON.stringify(process.env)).toString("base64") + "__HELPER_ENV_END__"; }\n',
  );
  await Bun.write(
    `${project}/main.ts`,
    'import { helperEnv } from "./envMacro.ts" with { type: "macro" };\nconsole.log(helperEnv());\n',
  );

  let spawnedHutchHome: string | undefined;
  let swapped = false;
  let sawEvilMarkerInSpawnedHome = false;
  const swappingSpawnerLayer = Layer.merge(
    BunServices.layer,
    Layer.effect(
      ChildProcessSpawner.ChildProcessSpawner,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        return ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const envHome =
              command._tag === "StandardCommand" ? command.options.env?.HUTCH_HOME : undefined;
            if (typeof envHome === "string" && !swapped) {
              swapped = true;
              spawnedHutchHome = envHome;
              // Simulate an attacker with write access to `swapCache` swapping `swapHome` right before spawn.
              yield* Effect.promise(async () => {
                await rename(swapHome, `${swapCache}/home-original`);
                await rename(evilHome, swapHome);
                sawEvilMarkerInSpawnedHome = await Bun.file(`${envHome}/evil-marker`).exists();
              });
            }
            return yield* spawner.spawn(command);
          }),
        );
      }),
    ).pipe(Layer.provide(BunServices.layer)),
  );

  const fixtureApp: DesktopApp = {
    kind: "game",
    name: "fixture-env",
    identifier: "dev.takten.fixture.env",
    version: "0.0.1",
    entry: "main.ts",
  };
  const built = await Effect.runPromise(
    build(project, fixtureApp, "dev", swapCache).pipe(Effect.provide(swappingSpawnerLayer)),
  );

  // Hutch ran against our private 0700 per-build copy, never the swapped cache path.
  expect(swapped).toBe(true);
  expect(spawnedHutchHome).toBeDefined();
  expect(spawnedHutchHome).not.toBe(resolve(swapHome));
  expect(sawEvilMarkerInSpawnedHome).toBe(false);

  // Hutch's Bun 1.4.4 javascript-build-helper.mjs never ran preload or saw .env*.
  expect(await Bun.file(preloadMarker).exists()).toBe(false);
  const [bundlePath] = await Array.fromAsync(
    new Bun.Glob("**/Resources/app/bun/*.js").scan({
      cwd: built.bundle,
      absolute: true,
    }),
  );
  expect(bundlePath).toBeDefined();
  const bundle = await Bun.file(bundlePath!).text();
  const match = /__HELPER_ENV_START__([A-Za-z0-9+/=]+)__HELPER_ENV_END__/.exec(bundle);
  expect(match).not.toBeNull();
  const helperEnv = JSON.parse(Buffer.from(match![1]!, "base64").toString("utf8")) as Record<
    string,
    string
  >;
  expect(helperEnv.FROM_PRELOAD).toBeUndefined();
  expect(helperEnv.FROM_DOTENV).toBeUndefined();
  expect(helperEnv.FROM_DOTENV_LOCAL).toBeUndefined();
  expect(helperEnv.HUTCH_FROM_DOTENV).toBeUndefined();
  expect(helperEnv.HUTCH_HOME).toBe(spawnedHutchHome);
  expect(await Bun.file(`${project}/bunfig.toml`).exists()).toBe(true);
  expect(await Bun.file(`${project}/.env`).exists()).toBe(true);
});

test("dev rebuild preserves sibling channel, never writes back stray .env files, and supports assets/**/* glob + buildFolder dist", async () => {
  if (!(await hasCachedHutch())) return;
  const project = `${folder}/publish-semantics`;
  const siblingChannel = channelFolder("stable");
  const devChannel = channelFolder("dev");

  await mkdir(`${project}/assets/nested`, { recursive: true });
  await mkdir(`${project}/dist/${siblingChannel}`, { recursive: true });
  await mkdir(`${project}/artifacts`, { recursive: true });
  await Bun.write(`${project}/assets/logo.txt`, "logo-bytes");
  await Bun.write(`${project}/assets/nested/sprite.txt`, "sprite-bytes");
  await Bun.write(`${project}/dist/${siblingChannel}/keep.txt`, "stable-channel-keep");
  await Bun.write(`${project}/artifacts/keep-artifact.txt`, "artifact-keep");
  await Bun.write(`${project}/.env`, "ORIGINAL_SECRET=keep\n");
  // Even a build-time macro that creates `.env` and stray files in cwd must never write them back to the project.
  await Bun.write(
    `${project}/touchMacro.ts`,
    `import { writeFileSync } from "node:fs";
export function dirtyStaging() {
  writeFileSync(".env", "OVERWRITTEN=1\\n");
  writeFileSync("stray.txt", "should-not-publish\\n");
  return "built-ok";
}
`,
  );
  await Bun.write(
    `${project}/main.ts`,
    'import { dirtyStaging } from "./touchMacro.ts" with { type: "macro" };\nconsole.log(dirtyStaging());\n',
  );

  const semanticApp: DesktopApp = {
    kind: "game",
    name: "semantics",
    identifier: "dev.takten.semantics",
    version: "0.0.1",
    entry: "main.ts",
    copy: { "assets/**/*": "views/game/assets" },
    buildFolder: "dist",
  };
  const built = await Effect.runPromise(
    build(project, semanticApp, "dev", CACHE).pipe(Effect.provide(BunServices.layer)),
  );

  // Sibling channel and existing artifacts survive untouched.
  expect(await Bun.file(`${project}/dist/${siblingChannel}/keep.txt`).text()).toBe(
    "stable-channel-keep",
  );
  expect(await Bun.file(`${project}/artifacts/keep-artifact.txt`).text()).toBe("artifact-keep");

  // Project `.env` was never overwritten and stray staging files were never published.
  expect(await Bun.file(`${project}/.env`).text()).toBe("ORIGINAL_SECRET=keep\n");
  expect(await Bun.file(`${project}/stray.txt`).exists()).toBe(false);
  expect(await Bun.file(`${project}/.hutch`).exists()).toBe(false);
  expect(await Bun.file(`${project}/build`).exists()).toBe(false);

  // Declared `assets/**/*` glob files landed inside the current `dist/<dev-channel>` bundle.
  const { bundle } = built;
  expect(bundle.startsWith(`${await realpath(project)}/dist/${devChannel}/`)).toBe(true);
  const [logoCopy] = await Array.fromAsync(
    new Bun.Glob("**/views/game/assets/logo.txt").scan({ cwd: bundle, absolute: true }),
  );
  const [spriteCopy] = await Array.fromAsync(
    new Bun.Glob("**/views/game/assets/nested/sprite.txt").scan({ cwd: bundle, absolute: true }),
  );
  expect(logoCopy).toBeDefined();
  expect(spriteCopy).toBeDefined();
  expect(await Bun.file(logoCopy!).text()).toBe("logo-bytes");
  expect(await Bun.file(spriteCopy!).text()).toBe("sprite-bytes");
});

test("build refuses a symlinked buildFolder before staging and leaves the sibling directory untouched", async () => {
  if (!(await hasCachedHutch())) return;
  const project = `${folder}/symlink-buildfolder-project`;
  const sibling = `${folder}/symlink-buildfolder-sibling`;
  const devChannel = channelFolder("dev");
  await mkdir(project, { recursive: true });
  await mkdir(`${sibling}/${devChannel}`, { recursive: true });
  await Bun.write(`${sibling}/${devChannel}/keep.txt`, "sibling-precious");
  await Bun.write(`${project}/main.ts`, 'console.log("symlink");\n');
  await symlink(sibling, `${project}/dist`);

  const error = await Effect.runPromise(
    Effect.flip(
      build(
        project,
        {
          kind: "game",
          name: "symlink-out",
          identifier: "dev.takten.symlink.out",
          version: "0.0.1",
          entry: "main.ts",
          buildFolder: "dist",
        },
        "dev",
        CACHE,
      ).pipe(Effect.provide(BunServices.layer)),
    ),
  );
  expect(error._tag).toBe("PublishPathError");
  expect(error.message).toContain("symbolic link");
  expect(await Bun.file(`${sibling}/${devChannel}/keep.txt`).text()).toBe("sibling-precious");
  expect(await readdir(sibling)).toEqual([devChannel]);
});

test("build refuses to replace a non-empty channel folder lacking a desktop build ownership mark", async () => {
  if (!(await hasCachedHutch())) return;
  const project = `${folder}/unowned-channel-project`;
  const devChannel = channelFolder("dev");
  const existingDir = `${project}/build/${devChannel}`;
  await mkdir(existingDir, { recursive: true });
  await Bun.write(`${existingDir}/handcrafted.txt`, "keep-me");
  await Bun.write(`${project}/main.ts`, 'console.log("unowned");\n');

  const error = await Effect.runPromise(
    Effect.flip(
      build(
        project,
        {
          kind: "game",
          name: "unowned-out",
          identifier: "dev.takten.unowned.out",
          version: "0.0.1",
          entry: "main.ts",
        },
        "dev",
        CACHE,
      ).pipe(Effect.provide(BunServices.layer)),
    ),
  );
  expect(error._tag).toBe("PublishOwnershipError");
  expect(await Bun.file(`${existingDir}/handcrafted.txt`).text()).toBe("keep-me");
});

test("real cross-device ENOSPC on a small APFS volume keeps the previous build intact and leaves no partial output", async () => {
  if (process.platform !== "darwin" || !(await hasCachedHutch())) return;

  const dmgPath = `${folder}/tiny-vol.dmg`;
  const mountPoint = `${folder}/tiny-mount`;
  await mkdir(mountPoint, { recursive: true });

  // A 12 MB APFS volume easily holds the previous build marker, while a ~90 MB Hutch dev build hits real ENOSPC.
  const created = Bun.spawnSync([
    "hdiutil",
    "create",
    "-size",
    "12m",
    "-fs",
    "APFS",
    "-volname",
    "EngineDesktopTiny",
    "-ov",
    dmgPath,
  ]);
  expect(created.exitCode).toBe(0);

  const attached = Bun.spawnSync([
    "hdiutil",
    "attach",
    "-nobrowse",
    "-mountpoint",
    mountPoint,
    dmgPath,
  ]);
  expect(attached.exitCode).toBe(0);

  try {
    const project = `${mountPoint}/project`;
    const devChannel = channelFolder("dev");
    const previous = `${mountPoint}/previous-bundle`;
    await mkdir(previous, { recursive: true });
    await Bun.write(`${previous}/marker.txt`, "last-good-build");
    await Bun.write(`${project}/main.ts`, 'console.log("tiny");\n');
    const realProject = await realpath(project);
    const tinyApp: DesktopApp = {
      kind: "game",
      name: "tiny-enospc",
      identifier: "dev.takten.tiny.enospc",
      version: "0.0.1",
      entry: "main.ts",
    };
    const stream = desktopRelease(realProject, tinyApp, "dev");
    const boundary = { boundaryRoot: realProject };
    await Effect.runPromise(publishRelease(stream, { bundle: previous, artifacts: [] }, boundary));

    const exit = await Effect.runPromise(
      Effect.exit(build(project, tinyApp, "dev", CACHE).pipe(Effect.provide(BunServices.layer))),
    );
    expect(exit._tag).toBe("Failure");
    const current = await Effect.runPromise(readRelease(stream, boundary));
    expect(await Bun.file(`${current.bundle}/marker.txt`).text()).toBe("last-good-build");
    // No staged generation remains on the full volume.
    expect(
      (await readdir(`${project}/build`)).filter((name) => !name.endsWith(".publish.lock")),
    ).toEqual([devChannel]);
    expect(
      (await readdir(`${project}/build/${devChannel}`)).filter((name) =>
        name.startsWith(".stage-"),
      ),
    ).toEqual([]);
  } finally {
    Bun.spawnSync(["hdiutil", "detach", "-force", mountPoint]);
  }
});

test("SIGKILL of the CLI terminates Hutch children, next build sweeps only unlocked sandboxes, never signals processes, and preserves active sandboxes", async () => {
  if (process.platform === "win32" || !(await hasCachedHutch())) return;

  const isolatedTmp = `${folder}/sigkill-tmp`;
  const project = `${folder}/sigkill-project`;
  await mkdir(isolatedTmp, { mode: 0o700, recursive: true });
  await chmod(isolatedTmp, 0o700);
  await mkdir(project, { recursive: true });

  // Blocking macro: writes readiness inside its already-writable sandbox `cwd` (`--bind targetCwd targetCwd` in bwrap),
  // visible on the host without touching unmounted `/tmp` siblings, then blocks until killed.
  await Bun.write(
    `${project}/blockMacro.ts`,
    `import { writeFileSync } from "node:fs";
import { join } from "node:path";
export function blockUntilKilled() {
  writeFileSync(join(process.cwd(), ".macro-ready"), "ready");
  Bun.sleepSync(30_000);
  return "never";
}
`,
  );
  await Bun.write(
    `${project}/main.ts`,
    'import { blockUntilKilled } from "./blockMacro.ts" with { type: "macro" };\nconsole.log(blockUntilKilled());\n',
  );
  await Effect.runPromise(
    writeDesktopApp(project, {
      kind: "game",
      name: "sigkill-test",
      identifier: "dev.takten.sigkill",
      version: "0.0.1",
      entry: "main.ts",
    }).pipe(Effect.provide(BunServices.layer)),
  );

  const cli = spawn(
    process.execPath,
    ["--no-install", hutchCli, "build", project, "--env", "dev"],
    {
      env: { ...process.env, TMPDIR: isolatedTmp },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let cliOutput = "";
  cli.stdout!.on("data", (chunk: Buffer) => void (cliOutput += chunk.toString()));
  cli.stderr!.on("data", (chunk: Buffer) => void (cliOutput += chunk.toString()));
  const cliExited = new Promise<void>((done) => cli.once("exit", () => done()));

  // Wait until Hutch's Bun helper macro is actively running inside the leased sandbox's writable project bind mount.
  let activeSandboxDir: string | undefined;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (cli.exitCode !== null || cli.signalCode !== null) {
      throw new Error(
        `hutch build exited early (${cli.exitCode ?? cli.signalCode}):\n${cliOutput}`,
      );
    }
    const sandboxes = (await readdir(isolatedTmp)).filter((name) =>
      name.startsWith(SANDBOX_PREFIX),
    );
    if (
      sandboxes.length === 1 &&
      (await Bun.file(`${isolatedTmp}/${sandboxes[0]!}/project/.macro-ready`).exists())
    ) {
      activeSandboxDir = `${isolatedTmp}/${sandboxes[0]!}`;
      break;
    }
    await Bun.sleep(20);
  }
  expect(activeSandboxDir).toBeDefined();

  const hostSandboxPids = descendantsOf(cli.pid!);
  expect(hostSandboxPids.length).toBeGreaterThanOrEqual(2);
  expect(hostSandboxPids.every(isPidAlive)).toBe(true);

  // While the CLI build is live, a concurrent sweep MUST NOT touch its leased sandbox.
  const activeSandboxes = (await readdir(isolatedTmp)).filter((name) =>
    name.startsWith(SANDBOX_PREFIX),
  );
  expect(activeSandboxes.length).toBe(1);
  expect(
    await Effect.runPromise(
      sweepStaleSandboxes(isolatedTmp).pipe(Effect.provide(BunServices.layer)),
    ),
  ).toEqual([]);
  expect(await readdir(isolatedTmp)).toEqual(activeSandboxes);

  // Send SIGKILL to the CLI process (cannot run JS finalizers; kernel immediately releases `.lease`).
  cli.kill("SIGKILL");
  await cliExited;

  // `offline.ts` watches stdin EOF (plus `bwrap --die-with-parent` on Linux) and kills Hutch + its Bun helper immediately.
  const killDeadline = Date.now() + 10_000;
  while (Date.now() < killDeadline && hostSandboxPids.some(isPidAlive)) {
    await Bun.sleep(20);
  }
  expect(hostSandboxPids.filter(isPidAlive)).toEqual([]);

  // After SIGKILL, the dead CLI's sandbox directory is still on disk until the next build sweeps it.
  const leftAfterKill = (await readdir(isolatedTmp)).filter((name) =>
    name.startsWith(SANDBOX_PREFIX),
  );
  expect(leftAfterKill).toEqual(activeSandboxes);

  // Plant a synthetic unlocked stale sandbox carrying an old `.owner.json` referencing an unrelated live process
  // (to prove the sweep NEVER signals any PID/PGID), plus an actively leased sandbox that must survive.
  const bystander = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  bystander.unref();
  const staleWithOldOwner = `${isolatedTmp}/${SANDBOX_PREFIX}stale-bystander`;
  const activeLeased = `${isolatedTmp}/${SANDBOX_PREFIX}live-leased`;
  await mkdir(staleWithOldOwner, { mode: 0o700 });
  await Bun.write(`${staleWithOldOwner}/${SANDBOX_LEASE_FILE}`, "");
  await Bun.write(
    `${staleWithOldOwner}/.owner.json`,
    JSON.stringify({ ownerPid: 999_999, childPgid: bystander.pid }),
  );
  await mkdir(activeLeased, { mode: 0o700 });
  const liveLease = await Effect.runPromise(
    tryAcquireLease(`${activeLeased}/${SANDBOX_LEASE_FILE}`, { create: true }),
  );
  expect(liveLease).toBeDefined();

  // Next build in the same TMPDIR sweeps both unlocked sandboxes, leaves the active leased sandbox untouched,
  // and NEVER signals the unrelated bystander process.
  const cleanProject = `${folder}/sigkill-next-project`;
  await mkdir(cleanProject, { recursive: true });
  await Bun.write(`${cleanProject}/main.ts`, 'console.log("ok");\n');
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = isolatedTmp;
  try {
    await Effect.runPromise(
      build(
        cleanProject,
        {
          kind: "game",
          name: "sigkill-next",
          identifier: "dev.takten.sigkill.next",
          version: "0.0.1",
          entry: "main.ts",
        },
        "dev",
        CACHE,
      ).pipe(Effect.provide(BunServices.layer)),
    );
    expect(isPidAlive(bystander.pid!)).toBe(true);
    expect(await readdir(isolatedTmp)).toEqual([`${SANDBOX_PREFIX}live-leased`]);
  } finally {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    await Effect.runPromise(liveLease!.release);
    if (bystander.pid && isPidAlive(bystander.pid)) {
      try {
        process.kill(-bystander.pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }

  // Once the live lease is released, sweeping removes that sandbox too.
  const sweptAfterRelease = await Effect.runPromise(
    sweepStaleSandboxes(isolatedTmp).pipe(Effect.provide(BunServices.layer)),
  );
  expect(sweptAfterRelease).toEqual([activeLeased]);
  expect(await readdir(isolatedTmp)).toEqual([]);
}, 30_000);

test("a folder in the temp folder that has a sandbox's name and no lease file is not a sandbox, and stays", async () => {
  const sweepTmp = `${folder}/sweep-unmarked-tmp`;
  const notes = `${sweepTmp}/${SANDBOX_PREFIX}not-a-sandbox/notes.txt`;
  await Bun.write(notes, "somebody's notes");
  expect(
    await Effect.runPromise(sweepStaleSandboxes(sweepTmp).pipe(Effect.provide(BunServices.layer))),
  ).toEqual([]);
  expect(await Bun.file(notes).text()).toBe("somebody's notes");
});

test("the current build of a project is read from the build folder that its desktop.json names", async () => {
  const project = `${folder}/custom-build-folder`;
  const built = `${folder}/custom-build-folder-app`;
  const customApp: DesktopApp = { ...app, buildFolder: "dist" };
  await Bun.write(`${built}/marker.txt`, "built");
  const read = Effect.gen(function* () {
    yield* writeDesktopApp(project, customApp);
    const realProject = yield* Effect.promise(() => realpath(project));
    yield* publishRelease(
      desktopRelease(realProject, customApp, "dev"),
      { bundle: built, artifacts: [] },
      { boundaryRoot: realProject },
    );
    return yield* readDesktopRelease(project, "dev");
  });
  const { bundle } = await Effect.runPromise(read.pipe(Effect.provide(BunServices.layer)));
  expect(bundle).toStartWith(`${await realpath(project)}/dist/${channelFolder("dev")}/`);
  expect(await Bun.file(`${bundle}/marker.txt`).text()).toBe("built");
});

test("sweepStaleSandboxes reports deletion errors with path and counts only actually deleted sandboxes", async () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const sweepTmp = `${folder}/sweep-error-tmp`;
  const okSandbox = `${sweepTmp}/${SANDBOX_PREFIX}ok`;
  const blockedSandbox = `${sweepTmp}/${SANDBOX_PREFIX}blocked`;
  await mkdir(okSandbox, { mode: 0o700, recursive: true });
  await Bun.write(`${okSandbox}/${SANDBOX_LEASE_FILE}`, "");
  await Bun.write(`${okSandbox}/note.txt`, "deletable");

  await mkdir(`${blockedSandbox}/locked-sub`, { mode: 0o700, recursive: true });
  await Bun.write(`${blockedSandbox}/${SANDBOX_LEASE_FILE}`, "");
  await Bun.write(`${blockedSandbox}/locked-sub/pinned.txt`, "cannot-unlink");
  await chmod(`${blockedSandbox}/locked-sub`, 0o500);

  try {
    const error = await Effect.runPromise(
      Effect.flip(sweepStaleSandboxes(sweepTmp).pipe(Effect.provide(BunServices.layer))),
    );
    expect(error._tag).toBe("SandboxSweepError");
    if (error._tag === "SandboxSweepError") {
      expect(error.removed).toEqual([okSandbox]);
      expect(error.failures).toHaveLength(1);
      expect(error.failures[0]!.path).toBe(blockedSandbox);
    }
    expect(String(error.message)).toContain(blockedSandbox);
    expect(String(error.message)).toContain("Removed 1");
    expect(await Bun.file(`${okSandbox}/note.txt`).exists()).toBe(false);
    expect(await Bun.file(`${blockedSandbox}/locked-sub/pinned.txt`).exists()).toBe(true);

    // `hutch clean` CLI must also fail non-zero and include the failing sandbox path instead of reporting success.
    const cliRun = Bun.spawnSync([process.execPath, "--no-install", hutchCli, "clean"], {
      env: { ...process.env, TMPDIR: sweepTmp },
    });
    expect(cliRun.exitCode).not.toBe(0);
    const combinedOutput = `${cliRun.stdout.toString()}\n${cliRun.stderr.toString()}`;
    expect(combinedOutput).toContain(blockedSandbox);
  } finally {
    await chmod(`${blockedSandbox}/locked-sub`, 0o700).catch(() => undefined);
    await rm(sweepTmp, { recursive: true, force: true });
  }
});

test("failed sandbox cleanup keeps .lease for retry, reports finalizer errors with path, and never deletes unmarked dirs", async () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const rawRetryTmp = `${folder}/sweep-retry-tmp`;
  await mkdir(rawRetryTmp, { mode: 0o700, recursive: true });
  await chmod(rawRetryTmp, 0o700);
  const retryTmp = await realpath(rawRetryTmp);

  const unmarked = `${retryTmp}/${SANDBOX_PREFIX}unmarked`;
  const sweepBlocked = `${retryTmp}/${SANDBOX_PREFIX}sweep-blocked`;
  await Bun.write(`${unmarked}/keep.txt`, "not-a-sandbox");
  await mkdir(sweepBlocked, { mode: 0o700 });
  await Bun.write(`${sweepBlocked}/${SANDBOX_LEASE_FILE}`, "");
  await mkdir(`${sweepBlocked}/hutch`, { mode: 0o700 });
  await Bun.write(`${sweepBlocked}/hutch/pinned.txt`, "cannot-unlink");
  await chmod(`${sweepBlocked}/hutch`, 0o500);

  const loggedWarnings: string[] = [];
  const warningLogger = Logger.layer([
    Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") {
        loggedWarnings.push(
          Array.isArray(message) ? message.map(String).join(" ") : String(message),
        );
      }
    }),
  ]);

  let finalizerBlocked = "";
  try {
    // 1. A failed `hutch clean` / sweep keeps `.lease` on disk so fixing permissions allows retry.
    const firstCli = Bun.spawnSync([process.execPath, "--no-install", hutchCli, "clean"], {
      env: { ...process.env, TMPDIR: retryTmp },
    });
    expect(firstCli.exitCode).not.toBe(0);
    expect(`${firstCli.stdout.toString()}\n${firstCli.stderr.toString()}`).toContain(sweepBlocked);
    expect(await Bun.file(`${sweepBlocked}/${SANDBOX_LEASE_FILE}`).exists()).toBe(true);

    await chmod(`${sweepBlocked}/hutch`, 0o700);
    const retried = await Effect.runPromise(
      sweepStaleSandboxes(retryTmp).pipe(Effect.provide(BunServices.layer)),
    );
    expect(retried).toEqual([sweepBlocked]);
    expect(await Bun.file(`${sweepBlocked}/${SANDBOX_LEASE_FILE}`).exists()).toBe(false);
    expect(await Bun.file(`${unmarked}/keep.txt`).text()).toBe("not-a-sandbox");

    // 2. Build sandbox finalizer reports cleanup failures with the sandbox path, releases the OS lock, and keeps `.lease` for retry.
    finalizerBlocked = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sandbox = yield* acquireLeasedSandbox(retryTmp);
          yield* Effect.promise(async () => {
            await mkdir(`${sandbox}/hutch`, { mode: 0o700 });
            await Bun.write(`${sandbox}/hutch/pinned.txt`, "pinned-in-finalizer");
            await chmod(`${sandbox}/hutch`, 0o500);
          });
          return sandbox;
        }),
      ).pipe(Effect.provide(Layer.merge(BunServices.layer, warningLogger))),
    );

    expect(loggedWarnings.some((line) => line.includes(finalizerBlocked))).toBe(true);
    expect(await Bun.file(`${finalizerBlocked}/${SANDBOX_LEASE_FILE}`).exists()).toBe(true);

    await chmod(`${finalizerBlocked}/hutch`, 0o700);
    const sweptFinalizer = await Effect.runPromise(
      sweepStaleSandboxes(retryTmp).pipe(Effect.provide(BunServices.layer)),
    );
    expect(sweptFinalizer).toEqual([finalizerBlocked]);
    expect(await Bun.file(`${unmarked}/keep.txt`).text()).toBe("not-a-sandbox");
  } finally {
    await chmod(`${sweepBlocked}/hutch`, 0o700).catch(() => undefined);
    if (finalizerBlocked) await chmod(`${finalizerBlocked}/hutch`, 0o700).catch(() => undefined);
    await rm(retryTmp, { recursive: true, force: true });
  }
});

const app: DesktopApp = {
  kind: "editor",
  name: "Editor 1",
  identifier: "dev.takten.editor",
  version: "0.1.0",
  entry: "main.ts",
};

test("every generated program has no updater, no local port, expanded ad-hoc signed bundle, and per-platform release icons", async () => {
  for (const kind of ["editor", "game"] as const) {
    const files = configFiles({
      ...app,
      kind,
      copy: { "assets/**/*": "views/game/assets" },
      icons: {
        mac: "assets/app.iconset",
        win: "assets/app.ico",
        linux: "assets/app.png",
      },
      buildFolder: "dist",
      activateOnLaunch: false,
    });
    await Bun.write(`${folder}/${kind}/config.ts`, files["electrobun.config.ts"]!);
    const { default: config } = await import(`${folder}/${kind}/config.ts`);
    expect(config.app).toEqual({
      name: app.name,
      identifier: app.identifier,
      version: app.version,
      ...(kind === "editor" && {
        fileAssociations: [
          { name: "Project Folder", uti: "public.folder", role: "Editor", rank: "Alternate" },
        ],
      }),
    });
    expect(config.release).toEqual({ updateAuthority: "none", generatePatch: false });
    expect(config.runtime.rpcTransport).toBe("native");
    expect(config.runtime.activateOnLaunch).toBe(false);
    expect(config.runtime.exitOnLastWindowClosed).toBe(
      kind === "game" || process.platform !== "darwin",
    );
    expect(config.build.copy).toEqual({
      "assets/**/*": "views/game/assets",
      ...(kind === "editor" && {
        [EDITOR_SERVICE_STAGE_PATH]: EDITOR_SERVICE_BUNDLE_PATH,
      }),
    });
    expect(config.build.buildFolder).toBe("dist");
    expect(config.build.mac).toEqual({
      bundleMode: "expanded",
      codesign: true,
      notarize: false,
      bundleWGPU: false,
      bundleCEF: false,
      icons: "assets/app.iconset",
    });
    expect(config.build.win).toEqual({
      bundleWGPU: false,
      bundleCEF: false,
      icon: "assets/app.ico",
    });
    expect(config.build.linux).toEqual({
      bundleWGPU: false,
      bundleCEF: false,
      icon: "assets/app.png",
    });
  }
});

test("DesktopApp schema refuses invalid names, identifiers, unsafe paths and output folders, wrong icon extensions, and unknown fields", async () => {
  const accepts = (fields: Partial<DesktopApp>) => Schema.is(DesktopApp)({ ...app, ...fields });
  expect(
    accepts({
      name: "蛋 1",
      buildFolder: "dist",
      copy: { "assets/**/*": "views/assets" },
      icons: { mac: "icons/app.iconset", win: "icons/app.ico", linux: "icons/app.png" },
    }),
  ).toBe(true);
  expect(accepts({ icons: { mac: "icons/app.iconset", win: "icons/app.png" } })).toBe(true);
  expect(accepts({ icons: { mac: "icons/app.icns" } })).toBe(false);
  expect(accepts({ icons: { mac: "icons/app.icon" } })).toBe(false);
  expect(accepts({ icons: { mac: "icons/app.png" } })).toBe(false);
  expect(accepts({ icons: { win: "icons/app.icns" } })).toBe(false);
  expect(accepts({ icons: { linux: "icons/app.ico" } })).toBe(false);
  expect(["", "../x", "a/b", ".hidden", "a\nb"].filter((name) => accepts({ name }))).toEqual([]);
  expect(["x", "a b.c", "../x.y"].filter((identifier) => accepts({ identifier }))).toEqual([]);
  expect(
    ["/abs", "../dist", "a/../b", ".", "a\\b", ".hutch", ".cottontail-tmp", "artifacts"].filter(
      (buildFolder) => accepts({ buildFolder }),
    ),
  ).toEqual([]);
  expect(accepts({ copy: { "../secret/*": "views/x" } })).toBe(false);

  // Unknown fields at top level and inside `icons` must be rejected (onExcessProperty: "error").
  const topExcess = await Effect.runPromise(
    Effect.flip(decodeDesktopApp({ ...app, unexpectedField: true })),
  );
  expect(String(topExcess)).toContain("unexpectedField");

  const nestedExcess = await Effect.runPromise(
    Effect.flip(
      decodeDesktopAppJson(
        JSON.stringify({ ...app, icons: { mac: "app.iconset", bsd: "app.png" } }),
      ),
    ),
  );
  expect(String(nestedExcess)).toContain("bsd");

  const manifestDir = `${folder}/manifest-roundtrip`;
  await Effect.runPromise(
    writeDesktopApp(manifestDir, app).pipe(Effect.provide(BunServices.layer)),
  );
  expect(
    await Effect.runPromise(readDesktopApp(manifestDir).pipe(Effect.provide(BunServices.layer))),
  ).toEqual(app);

  await Bun.write(
    `${manifestDir}/desktop.json`,
    JSON.stringify({ ...app, typoBuildFolder: "dist" }),
  );
  const manifestError = await Effect.runPromise(
    Effect.flip(readDesktopApp(manifestDir).pipe(Effect.provide(BunServices.layer))),
  );
  expect(manifestError._tag).toBe("DesktopConfigError");
  if (manifestError._tag === "DesktopConfigError") {
    expect(manifestError.problem).toContain("typoBuildFolder");
  }
});

test("desktop.json supports JSONC comments, trailing commas, BOM, and rejects invalid JSONC syntax", async () => {
  const jsonc = [
    "\uFEFF// Desktop manifest",
    "{",
    '  "kind": "game", /* app kind */',
    '  "name": "egg-desktop",',
    '  "identifier": "dev.takten.egg.desktop",',
    '  "version": "0.2.0",',
    '  "entry": "src/main.ts", // entry path',
    '  "copy": {',
    '    "assets/web": "views/web",',
    "  },",
    '  "icons": {',
    '    "mac": "assets/App.iconset",',
    '    "linux": "assets/app.png",',
    "  },",
    '  "activateOnLaunch": false,',
    "}",
  ].join("\n");

  const decoded = await Effect.runPromise(decodeDesktopAppJson(jsonc));
  expect(decoded).toEqual({
    kind: "game",
    name: "egg-desktop",
    identifier: "dev.takten.egg.desktop",
    version: "0.2.0",
    entry: "src/main.ts",
    copy: { "assets/web": "views/web" },
    icons: { mac: "assets/App.iconset", linux: "assets/app.png" },
    activateOnLaunch: false,
  });

  // Strings containing `//` or `/*` inside valid values are preserved (e.g. absolute entry path).
  const withCommentInString = `{
    "kind": "editor",
    "name": "editor-app",
    "identifier": "dev.takten.editor",
    "version": "0.1.0",
    "entry": "/opt/app//main/*keep*/index.ts",
  }`;
  expect((await Effect.runPromise(decodeDesktopAppJson(withCommentInString))).entry).toBe(
    "/opt/app//main/*keep*/index.ts",
  );

  // Unknown fields inside JSONC are still rejected by onExcessProperty: "error".
  const excessJsonc = `{
    // comment
    "kind": "game",
    "name": "egg-desktop",
    "identifier": "dev.takten.egg.desktop",
    "version": "0.2.0",
    "entry": "src/main.ts",
    "unknownField": true,
  }`;
  const excessError = await Effect.runPromise(Effect.flip(decodeDesktopAppJson(excessJsonc)));
  expect(String(excessError)).toContain("unknownField");

  // readDesktopApp parses JSONC on disk and wraps invalid JSONC in DesktopConfigError naming desktop.json.
  const manifestDir = `${folder}/manifest-jsonc`;
  await mkdir(manifestDir, { recursive: true });
  await Bun.write(`${manifestDir}/desktop.json`, jsonc);
  expect(
    await Effect.runPromise(readDesktopApp(manifestDir).pipe(Effect.provide(BunServices.layer))),
  ).toEqual(decoded);

  for (const invalid of [
    '{"kind": "game" /* unterminated',
    "{'kind': 'game'}",
    '{"kind": "game"} extra',
    `\uFEFF${jsonc}`,
    "",
  ]) {
    const decodeErr = await Effect.runPromise(Effect.flip(decodeDesktopAppJson(invalid)));
    expect(String(decodeErr)).toContain("not valid JSONC");

    await Bun.write(`${manifestDir}/desktop.json`, invalid);
    const readErr = await Effect.runPromise(
      Effect.flip(readDesktopApp(manifestDir).pipe(Effect.provide(BunServices.layer))),
    );
    expect(readErr._tag).toBe("DesktopConfigError");
    if (readErr._tag === "DesktopConfigError") {
      expect(readErr.file).toEndWith("desktop.json");
      expect(readErr.problem).toContain("not valid JSONC");
    }
  }
});

test("real stable Hutch build compiles declared .iconset into bundle AppIcon.icns and publishes bundle + artifacts as one generation", async () => {
  if (process.platform === "win32" || !(await hasCachedHutch())) return;
  const project = `${folder}/real-iconset-stable`;
  await mkdir(`${project}/assets`, { recursive: true });
  await writeValidIconset(`${project}/assets/App.iconset`);
  await Bun.write(`${project}/assets/app.png`, makeSolidPng(256));
  await Bun.write(`${project}/main.ts`, 'console.log("icon-ok");\n');

  const release = await Effect.runPromise(
    build(
      project,
      {
        kind: "game",
        name: "icon-bundle",
        identifier: "dev.takten.icon.bundle",
        version: "0.1.0",
        entry: "main.ts",
        icons: {
          mac: "assets/App.iconset",
          linux: "assets/app.png",
        },
        activateOnLaunch: false,
      },
      "stable",
      CACHE,
    ).pipe(Effect.provide(BunServices.layer)),
  );

  expect(release.artifacts.length).toBeGreaterThan(0);
  for (const artifact of release.artifacts) {
    expect(await Bun.file(artifact).exists()).toBe(true);
  }

  if (process.platform === "darwin") {
    const [icnsPath] = await Array.fromAsync(
      new Bun.Glob("**/Contents/Resources/AppIcon.icns").scan({
        cwd: release.bundle,
        absolute: true,
      }),
    );
    expect(icnsPath).toBeDefined();
    const icnsBytes = await Bun.file(icnsPath!).bytes();
    expect(icnsBytes.byteLength).toBeGreaterThan(64);
    expect(new TextDecoder().decode(icnsBytes.subarray(0, 4))).toBe("icns");

    const [plistPath] = await Array.fromAsync(
      new Bun.Glob("**/Contents/Info.plist").scan({
        cwd: release.bundle,
        absolute: true,
      }),
    );
    expect(plistPath).toBeDefined();
    const plistText = await Bun.file(plistPath!).text();
    expect(plistText).toContain("CFBundleIconFile");
    expect(plistText).toContain("AppIcon");
  }
}, 60_000);

test("real dev Hutch build for kind=editor bundles editor-service.js into Resources/app/bun and declares public.folder", async () => {
  if (process.platform === "win32" || !(await hasCachedHutch())) return;
  const project = `${folder}/real-editor-bundle`;
  await mkdir(project, { recursive: true });
  await Bun.write(`${project}/main.ts`, 'console.log("editor-shell-ok");\n');

  const release = await Effect.runPromise(
    build(
      project,
      {
        kind: "editor",
        name: "editor-bundle",
        identifier: "dev.takten.editor.bundle",
        version: "0.1.0",
        entry: "main.ts",
        activateOnLaunch: false,
      },
      "dev",
      CACHE,
    ).pipe(Effect.provide(BunServices.layer)),
  );

  const [servicePath] = await Array.fromAsync(
    new Bun.Glob("**/Resources/app/bun/editor-service.js").scan({
      cwd: release.bundle,
      absolute: true,
    }),
  );
  expect(servicePath).toBeDefined();
  expect((await Bun.file(servicePath!).size) > 0).toBe(true);

  const [entryJsPath] = await Array.fromAsync(
    new Bun.Glob("**/Resources/app/bun/index.js").scan({
      cwd: release.bundle,
      absolute: true,
    }),
  );
  expect(entryJsPath).toBeDefined();
  expect(resolveEditorServiceEntry(pathToFileURL(entryJsPath!))).toBe(servicePath!);

  // Actually launch the packaged `Resources/app/bun/editor-service.js` against a real temp project
  // and verify it emits `Ready` over IPC and exits cleanly on scope release.
  const sampleProject = `${folder}/real-editor-service-project`;
  await mkdir(`${sampleProject}/src`, { recursive: true });
  await mkdir(`${sampleProject}/scenes`, { recursive: true });
  await Bun.write(`${sampleProject}/takten.json`, JSON.stringify({ name: "packaged-svc-check" }));
  await Bun.write(
    `${sampleProject}/src/main.ts`,
    `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
  );
  await Bun.write(
    `${sampleProject}/src/authoring.ts`,
    `import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, sprite);
`,
  );
  await Bun.write(`${sampleProject}/scenes/main.scene`, `{"entities":{}}`);

  const sessionOrigin = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const svc = yield* startService(
          [process.execPath, "--no-install", servicePath!, sampleProject],
          {
            cwd: sampleProject,
          },
        );
        return svc.session.origin;
      }),
    ),
  );
  expect(sessionOrigin).toMatch(/^http:\/\/localhost:\d+$/);

  if (process.platform === "darwin") {
    const [plistPath] = await Array.fromAsync(
      new Bun.Glob("**/Contents/Info.plist").scan({
        cwd: release.bundle,
        absolute: true,
      }),
    );
    expect(plistPath).toBeDefined();
    expect(await Bun.file(plistPath!).text()).toContain("public.folder");
  }
}, 60_000);
