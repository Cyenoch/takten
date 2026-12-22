import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const entry = join(import.meta.dir, "spatialRecording.ts");
const directory = await mkdtemp(join(tmpdir(), "takten-transform3d-"));

function run(command: string[]) {
  const result = Bun.spawnSync(command);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

try {
  const jit = run([process.execPath, entry]);
  const executable = join(directory, "record");
  run([process.execPath, "compile", entry, "--outfile", executable]);
  assert.equal(run([executable]), jit, "Bun AOT differs from JIT");

  const bundle = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "iife",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!bundle.success) throw new AggregateError(bundle.logs, "Browser bundle failed");
  const script = await bundle.outputs[0]!.text();
  using view = new Bun.WebView({ backend: "chrome" });
  await view.navigate("about:blank");
  const browser = await view.evaluate<string>(
    `(() => { ${script}\nreturn globalThis.recording; })()`,
  );
  assert.equal(browser, jit, "Chrome differs from Bun JIT");
  const { steps, restored } = JSON.parse(jit);
  process.stdout.write(
    `Bun ${Bun.version} JIT / AOT / ${await view.evaluate("navigator.userAgent")}: ${steps.length} steps, ${restored.length} restored bytes, final hash ${steps.at(-1)[0]}\n`,
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
