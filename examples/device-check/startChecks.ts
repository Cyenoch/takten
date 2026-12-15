/**
 * Makes the games for the checks of the start screen, and serves the remote files of the first one to phones in the same
 * Wi-Fi: bun startChecks.ts wechat|douyin <address of this computer in the Wi-Fi>
 */
import { rename, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

const CLI = join(import.meta.dir, "../../packages/tools/cli/src/main.ts");
const PORT = 8081;
/** Slow enough to switch on flight mode meanwhile: the files take about 20 seconds. */
const BYTES_PER_SECOND = 100_000;
const FILES = 3;
const FILE_BYTES = 2_000_000;

const [target, address] = process.argv.slice(2);
if ((target !== "wechat" && target !== "douyin") || address === undefined) {
  // Not chosen here: a VPN and virtual machines have addresses as well, which a phone cannot reach.
  const found = Object.entries(networkInterfaces()).flatMap(([name, all = []]) =>
    all
      .filter(({ family, internal }) => family === "IPv4" && !internal)
      .map((found) => `${name}: ${found.address}`),
  );
  throw new Error(`bun startChecks.ts wechat|douyin <address>, one of\n${found.join("\n")}`);
}

const out = join(import.meta.dir, "dist/start", target);
// Not the builds: they keep the AppID, and the phones their files, if this runs again.
await rm(join(out, "projects"), { recursive: true, force: true });

/** Returns the folder for the host's developer tools. */
async function build(name: string, main: string, config: object = {}): Promise<string> {
  const root = join(out, "projects", name);
  await $`bun ${CLI} new ${root}`.quiet();
  await rename(join(root, "src/main.ts"), join(root, "src/game.ts"));
  await Bun.write(join(root, "src/main.ts"), main);
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name, ...config }));
  if ("remoteUrl" in config) {
    for (let i = 0; i < FILES; i++) {
      await Bun.write(join(root, `assets/far/${i}.bin`), new Uint8Array(FILE_BYTES).fill(i + 1));
    }
  }
  const outDir = join(out, name);
  await $`bun ${CLI} build ${root} --target ${target} --out ${outDir}`.quiet();
  return outDir;
}

const remote = await build(
  "1-remote",
  `import type { AppOptions } from "@takten/core";
import { Platform } from "@takten/platform";
import { Effect } from "effect";
import * as game from "./game";
export const inputs = game.inputs;
export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    yield* platform.loadSubpackage("far");
    return yield* game.configure(options);
  });
`,
  {
    remoteUrl: `http://${address}:${PORT}/`,
    subpackages: { far: { assets: ["far/**"], remote: true } },
  },
);

const picture = await build("2-picture", `export * from "./game";\n`);
const [player] = [...new Bun.Glob("**/player*.png").scanSync(picture)];
if (player === undefined) throw new Error(`${picture} has no player*.png to remove`);
await rm(join(picture, player));

const broken = await build(
  "3-error",
  `export * from "./game";
// Not in the build, which runs this as well.
if (import.meta.env.PLATFORM === "${target}") throw new Error("test");
`,
);

// Not `Bun.serve`, which sends no `Content-Length` with a stream: the hosts may not tell the progress then.
createServer(async (request, response) => {
  const name = new URL(request.url ?? "", "http://localhost").pathname.slice(1);
  const file = Bun.file(join(`${remote}-remote`, name));
  if (!/^[\w.-]+$/.test(name) || !(await file.exists())) {
    response.writeHead(404).end();
    return;
  }
  console.log(`${new Date().toLocaleTimeString()} ${name}`);
  const bytes = await file.bytes();
  response.writeHead(200, { "Content-Length": bytes.length });
  const part = BYTES_PER_SECOND / 10;
  // A phone in flight mode closes nothing, and the next attempt is another request.
  for (let at = 0; at < bytes.length && !response.destroyed; at += part) {
    response.write(bytes.subarray(at, at + part));
    await Bun.sleep(100);
  }
  response.end();
}).listen(PORT, "0.0.0.0");
console.log([remote, picture, broken].join("\n"));
console.log(`http://${address}:${PORT}/ is open until Ctrl-C`);
