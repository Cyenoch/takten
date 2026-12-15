/**
 * Builds `box2d.wasm` from the C files in this folder and the pinned Box2D sources, which are downloaded and never stored in the
 * repository. Games use the checked-in file; only changing the wrapper or Box2D needs this.
 *
 *     bun packages/backends/physics2d-box2d/native/build.ts           # writes box2d.wasm
 *     bun packages/backends/physics2d-box2d/native/build.ts --check   # fails if box2d.wasm is not what it builds
 */
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Box2D v3.2.0 */
const COMMIT = "178495ba35695aefe9c321e569d2277f06db3b90";
/** Of the unpacked tar: GitHub does not promise the same gzip bytes forever. */
const TAR_SHA256 = "a617cf289e7e7c94d667e900ac47ecb43c62cf7139aaa11957fe66db77bd750f";
const ZIG_VERSION = "0.17.1";
const FLAGS = [
  "-target",
  "wasm32-wasi",
  "-mexec-model=reactor",
  // The first version of WebAssembly, without any later instruction: mini games on iOS have nothing more.
  "-mcpu=mvp",
  "-O3",
  "-std=c17",
  "-DNDEBUG",
  "-DBOX2D_DISABLE_SIMD",
  // Padding of structs gets into images too.
  "-ftrivial-auto-var-init=zero",
  "-include",
  "zeroed.h",
  // The default of 16 MB would be part of every instance.
  "-Wl,-z,stack-size=1048576",
  "-Wl,--strip-all",
];
/** One needs SIMD, the other is part of `watched_joints.c`. */
const SKIPPED_SOURCES = ["contact_solver_w8.c", "joint.c"];

const OUTPUT = resolve(import.meta.dir, "../box2d.wasm");

async function run(command: string[], cwd?: string): Promise<string> {
  const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "inherit" });
  const output = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error(`[box2d] ${command[0]} failed`);
  return output.trim();
}

async function downloadSources(directory: string): Promise<string> {
  const url = `https://codeload.github.com/erincatto/box2d/tar.gz/${COMMIT}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`[box2d] ${url} answered ${response.status}`);
  const tar = Bun.gunzipSync(await response.arrayBuffer());
  const hash = new Bun.CryptoHasher("sha256").update(tar).digest("hex");
  if (hash !== TAR_SHA256) {
    throw new Error(`[box2d] ${url} has the SHA-256 ${hash}, expected ${TAR_SHA256}`);
  }
  const file = join(directory, "box2d.tar");
  await Bun.write(file, tar);
  await run(["tar", "-xf", file, "-C", directory]);
  return join(directory, `box2d-${COMMIT}`);
}

async function build(directory: string): Promise<Uint8Array> {
  const zig = await run(["zig", "version"]);
  if (zig !== ZIG_VERSION) throw new Error(`[box2d] needs zig ${ZIG_VERSION}, found ${zig}`);
  const box2d = await downloadSources(directory);
  const sources = (await readdir(join(box2d, "src")))
    .filter((name) => name.endsWith(".c") && !SKIPPED_SOURCES.includes(name))
    .sort()
    .map((name) => join("src", name));
  for (const name of await readdir(import.meta.dir)) {
    if (!/\.[ch]$/.test(name)) continue;
    await Bun.write(join(box2d, name), Bun.file(resolve(import.meta.dir, name)));
  }
  // Relative paths only, so that the folder cannot end up in the file.
  await run(
    [
      "zig",
      "cc",
      "-I.",
      "-Iinclude",
      "-Isrc",
      ...FLAGS,
      "-o",
      "box2d.wasm",
      "wrapper.c",
      "watched_joints.c",
      ...sources,
    ],
    box2d,
  );
  return new Uint8Array(await Bun.file(join(box2d, "box2d.wasm")).arrayBuffer());
}

const directory = await mkdtemp(join(tmpdir(), "box2d-build-"));
try {
  const wasm = await build(directory);
  if (process.argv.includes("--check")) {
    const checkedIn = new Uint8Array(await Bun.file(OUTPUT).arrayBuffer());
    if (!Bun.deepEquals(wasm, checkedIn)) {
      throw new Error("[box2d] box2d.wasm is not what the sources build. Run native/build.ts.");
    }
    process.stdout.write(`box2d.wasm is what the sources build (${wasm.length} bytes)\n`);
  } else {
    await Bun.write(OUTPUT, wasm);
    process.stdout.write(`wrote ${OUTPUT} (${wasm.length} bytes)\n`);
  }
} finally {
  await rm(directory, { recursive: true });
}
