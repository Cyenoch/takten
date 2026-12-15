/**
 * Runs the same bundle in Bun with and without JIT, Node with its two compilers, Chrome and WebKit, and compares all state
 * hashes, also after a restore into a second instance. Exits with 1 if one differs.
 *
 *     bun packages/backends/physics2d-rapier/bench/runtimes.ts
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { openWebView } from "../../../tools/host/src/webView";

const wasmPath = fileURLToPath(
  import.meta.resolve("@dimforge/rapier2d-deterministic/rapier_wasm2d_bg.wasm"),
);
const COMPARE = `
  const one = (await import(BASE + "?1")).run(module);
  const two = (await import(BASE + "?2")).run(module, one.snapshot);
  if (!one.text.includes(two.text)) throw new Error("other hashes after a restore: " + one.text + " | " + two.text);
  return one.text;`;

const dir = await mkdtemp(join(tmpdir(), "rapier-runtimes-"));
const results: Record<string, string> = {};
try {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "device.ts")],
    target: "browser",
    format: "esm",
  });
  if (!built.success) throw new AggregateError(built.logs, "the bundle does not build");
  await Bun.write(join(dir, "device.mjs"), built.outputs[0]!);
  await Bun.write(
    join(dir, "cli.mjs"),
    `import { readFileSync } from "node:fs";
const module = new WebAssembly.Module(readFileSync(${JSON.stringify(wasmPath)}));
const BASE = "./device.mjs";
console.log(await (async () => {${COMPARE}})());`,
  );
  const commands: Record<string, [command: string[], env?: Record<string, string>]> = {
    Bun: [["bun", "--no-install"]],
    "Bun, no JIT": [["bun", "--no-install"], { BUN_JSC_useJIT: "0" }],
    Node: [["node"]],
    "Node, baseline WASM": [["node", "--liftoff-only"]],
  };
  for (const [name, [command, env]] of Object.entries(commands)) {
    const child = Bun.spawn([...command, join(dir, "cli.mjs")], {
      env: { ...process.env, ...env },
      stderr: "inherit",
    });
    results[name] = (await new Response(child.stdout).text()).trim();
    if ((await child.exited) !== 0) throw new Error(`${name} failed`);
  }

  const files: Record<string, [path: string, type: string]> = {
    "/device.mjs": [join(dir, "device.mjs"), "text/javascript"],
    "/rapier.wasm": [wasmPath, "application/wasm"],
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const file = files[new URL(request.url).pathname];
      return file
        ? new Response(Bun.file(file[0]), { headers: { "content-type": file[1] } })
        : new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
    },
  });
  try {
    for (const name of ["Chrome", "WebKit"]) {
      const view = await openWebView({ width: 300, height: 200, chrome: name === "Chrome" });
      try {
        await view.navigate(server.url.href);
        results[name] = String(
          await view.evaluate(`(async () => {
            const BASE = "/device.mjs";
            const module = await WebAssembly.compileStreaming(fetch("/rapier.wasm"));
            ${COMPARE}
          })()`),
        );
      } finally {
        view.close();
      }
    }
  } finally {
    await server.stop(true);
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}

for (const [name, text] of Object.entries(results)) console.log(name.padEnd(20), text);
const different = new Set(Object.values(results)).size > 1;
console.log(different ? "DIFFERENT" : `all ${Object.keys(results).length} equal`);
if (different) process.exit(1);
