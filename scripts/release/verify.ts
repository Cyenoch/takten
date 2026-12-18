import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { publint } from "publint";
import { formatMessage } from "publint/utils";

import {
  discoverPublishablePackages,
  parsePackagesSelection,
  REPO_ROOT,
  resolveReleasePaths,
  scanModuleSpecifiers,
  selectPublishablePackages,
  sortTopologically,
  type ReleaseManifest,
  type ReleaseManifestEntry,
} from "./packages";

const FORBIDDEN_TARBALL_PATTERNS = [
  /^package\/tsconfig(?:\.[^/]+)?\.json$/,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /\.bench\.[cm]?[jt]sx?$/,
  /^package\/tests\//,
  /^package\/bench\//,
  /^package\/bench-compare\//,
  /^package\/effect-check\//,
  /^package\/checks\//,
  /^package\/native\//,
];

async function runCmd(
  cmd: readonly string[],
  cwd: string,
  env?: Record<string, string | undefined>,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn([...cmd], {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function listTarEntries(absTarball: string): Promise<string[]> {
  const res = await runCmd(["tar", "-tzf", absTarball], REPO_ROOT);
  if (res.code !== 0) {
    throw new Error(`tar -tzf failed for ${absTarball}: ${res.stderr}`);
  }
  return res.stdout.split("\n").filter((line) => line.length > 0);
}

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith("node:") ? m : `node:${m}`)),
]);
const JS_TRANSPILER = new Bun.Transpiler({ loader: "js" });

function packageNameOfSpecifier(spec: string): string {
  if (spec.startsWith("@")) return spec.split("/").slice(0, 2).join("/");
  return spec.split("/")[0]!;
}

function isAllowedExternalOrBuiltin(spec: string, selfName: string): boolean {
  if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("#")) return true;
  if (spec === "bun" || spec.startsWith("bun:") || NODE_BUILTINS.has(spec)) return true;
  return packageNameOfSpecifier(spec) === selfName;
}

function verifyStagedImportClosure(
  pkgDir: string,
  pkgName: string,
  tarballRel: string,
  declared: ReadonlySet<string>,
): void {
  const undeclared = new Set<string>();

  for (const rel of new Bun.Glob("dist/**/*.js").scanSync({ cwd: pkgDir })) {
    let text = readFileSync(join(pkgDir, rel), "utf8");
    if (text.startsWith("#!")) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
    for (const imp of JS_TRANSPILER.scanImports(text)) {
      if (isAllowedExternalOrBuiltin(imp.path, pkgName)) continue;
      const depPkg = packageNameOfSpecifier(imp.path);
      if (!declared.has(depPkg)) {
        undeclared.add(`${depPkg} (from ${imp.path} in ${rel})`);
      }
    }
  }

  for (const rel of new Bun.Glob("dist/**/*.d.ts").scanSync({ cwd: pkgDir })) {
    const text = readFileSync(join(pkgDir, rel), "utf8");
    for (const spec of scanModuleSpecifiers(text)) {
      if (isAllowedExternalOrBuiltin(spec, pkgName)) continue;
      const depPkg = packageNameOfSpecifier(spec);
      if (!declared.has(depPkg)) {
        undeclared.add(`${depPkg} (from ${spec} in ${rel})`);
      }
    }
  }

  if (undeclared.size > 0) {
    throw new Error(
      `Tarball ${tarballRel} has undeclared bare imports:\n${[...undeclared]
        .sort()
        .map((u) => `  - ${u}`)
        .join("\n")}`,
    );
  }
}

async function verifyTarball(entry: ReleaseManifestEntry): Promise<void> {
  const absTarball = resolve(REPO_ROOT, entry.tarball);
  if (!existsSync(absTarball)) {
    throw new Error(`Missing tarball for ${entry.name}: ${entry.tarball}`);
  }

  const tarEntries = await listTarEntries(absTarball);
  const leaked = tarEntries.filter((path) =>
    FORBIDDEN_TARBALL_PATTERNS.some((pattern) => pattern.test(path)),
  );
  if (leaked.length > 0) {
    throw new Error(`Tarball ${entry.tarball} leaked forbidden files:\n${leaked.join("\n")}`);
  }
  if (!tarEntries.includes("package/LICENSE")) {
    throw new Error(`Tarball ${entry.tarball} is missing package/LICENSE`);
  }
  if (!tarEntries.includes("package/README.md")) {
    throw new Error(`Tarball ${entry.tarball} is missing package/README.md`);
  }

  const unpackTemp = mkdtempSync(join(tmpdir(), "takten-verify-tar-"));
  try {
    const unpack = await runCmd(["tar", "-xzf", absTarball, "-C", unpackTemp], REPO_ROOT);
    if (unpack.code !== 0) {
      throw new Error(`Failed extracting ${entry.tarball}: ${unpack.stderr}`);
    }
    const pkgDir = join(unpackTemp, "package");
    const pkgJsonText = readFileSync(join(pkgDir, "package.json"), "utf8");
    if (pkgJsonText.includes("workspace:")) {
      throw new Error(
        `Tarball ${entry.tarball} still contains unrewritten "workspace:" dependency`,
      );
    }
    const pkgJson = JSON.parse(pkgJsonText) as {
      readonly name?: string;
      readonly private?: boolean;
      readonly version?: string;
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly peerDependencies?: Readonly<Record<string, string>>;
    };
    if (pkgJson.private === true) {
      throw new Error(`Tarball ${entry.tarball} still has "private": true`);
    }
    if (pkgJson.version !== entry.version) {
      throw new Error(
        `Tarball ${entry.tarball} version mismatch: ${pkgJson.version} !== ${entry.version}`,
      );
    }

    const declared = new Set([
      ...Object.keys(pkgJson.dependencies ?? {}),
      ...Object.keys(pkgJson.peerDependencies ?? {}),
    ]);
    verifyStagedImportClosure(pkgDir, pkgJson.name ?? entry.name, entry.tarball, declared);
  } finally {
    rmSync(unpackTemp, { recursive: true, force: true });
  }

  const bytes = await Bun.file(absTarball).arrayBuffer();
  const lintResult = await publint({ pack: { tarball: bytes }, level: "warning" });
  const errors = lintResult.messages.filter((m) => m.type === "error");
  if (errors.length > 0) {
    const formatted = errors.map((m) => `  - ${formatMessage(m, lintResult.pkg)}`).join("\n");
    throw new Error(`publint errors in ${entry.name} (${entry.tarball}):\n${formatted}`);
  }
}

async function verifyNodeAndTscConsumer(entriesByName: ReadonlyMap<string, ReleaseManifestEntry>) {
  const runtimeCoreNames = [
    "@takten/ecs",
    "@takten/signals",
    "@takten/math",
    "@takten/core",
    "@takten/ui",
  ];
  for (const name of runtimeCoreNames) {
    if (!entriesByName.has(name)) {
      throw new Error(`Missing ${name} in manifest for Node/tsc consumer verification`);
    }
  }

  const tempDir = mkdtempSync(join(tmpdir(), "takten-verify-node-tsc-"));
  try {
    const overrides: Record<string, string> = {};
    for (const [name, entry] of entriesByName) {
      overrides[name] = `file:${resolve(REPO_ROOT, entry.tarball)}`;
    }
    const deps: Record<string, string> = {};
    for (const name of runtimeCoreNames) {
      deps[name] = overrides[name]!;
    }
    deps["effect"] = "4.2.0";

    writeFileSync(
      join(tempDir, "package.json"),
      `${JSON.stringify(
        {
          name: "takten-node-tsc-consumer",
          private: true,
          type: "module",
          dependencies: deps,
          overrides,
          devDependencies: {
            typescript: "7.1.1-rc",
          },
        },
        null,
        2,
      )}\n`,
    );

    const install = await runCmd(["bun", "install"], tempDir);
    if (install.code !== 0) {
      throw new Error(`Consumer bun install failed:\n${install.stdout}\n${install.stderr}`);
    }

    writeFileSync(
      join(tempDir, "consumer.mjs"),
      `import { createWorld, defineComponent, f32, SnapshotRing } from "@takten/ecs";
import { createApp } from "@takten/core";
import { detSin, v2 } from "@takten/math";
import { signal, computed } from "@takten/signals";

const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
const world = createWorld({ maxEntities: 64, seed: 42, components: [Pos] });
const e = world.spawn();
world.add(e, Pos, { x: 1, y: 2 });
const ring = new SnapshotRing(world, 4);
ring.capture(world);
const app = createApp({ maxEntities: 64 });
const hp = signal(10);
const doubled = computed(() => hp() * 2);
const v = v2.vec2(detSin(0.5), doubled());
if (world.aliveCount !== 1 || typeof app.use !== "function" || v.y !== 20) {
  throw new Error("Unexpected runtime state in Node consumer");
}
console.log("NODE_ESM_OK", world.stateHash());
`,
    );

    const nodeRun = await runCmd(["node", "consumer.mjs"], tempDir);
    if (nodeRun.code !== 0 || !nodeRun.stdout.includes("NODE_ESM_OK")) {
      throw new Error(`Node ESM verification failed:\n${nodeRun.stdout}\n${nodeRun.stderr}`);
    }

    writeFileSync(
      join(tempDir, "consumer.ts"),
      `import { createWorld, defineComponent, f32 } from "@takten/ecs";
import { createApp } from "@takten/core";
import { detSin, v2 } from "@takten/math";
import { signal } from "@takten/signals";
import type { UiChild } from "@takten/ui";

const Pos = defineComponent("Pos", { x: f32(0), y: f32(0) });
export const world = createWorld({ maxEntities: 64, seed: 1, components: [Pos] });
export const app = createApp({ maxEntities: 64 });
export const count = signal(0);
export const v = v2.vec2(detSin(0.5), count());
export type MaybeChild = UiChild | null;
`,
    );

    const tscBin = join(tempDir, "node_modules/.bin/tsc");
    for (const [label, moduleName, resolution] of [
      ["NodeNext", "NodeNext", "NodeNext"],
      ["Bundler", "ESNext", "Bundler"],
    ] as const) {
      const cfgPath = join(tempDir, `tsconfig.${label.toLowerCase()}.json`);
      writeFileSync(
        cfgPath,
        JSON.stringify({
          compilerOptions: {
            target: "ES2023",
            module: moduleName,
            moduleResolution: resolution,
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: [],
          },
          include: ["consumer.ts"],
        }),
      );
      const tscRes = await runCmd([tscBin, "-p", cfgPath], tempDir);
      if (tscRes.code !== 0) {
        throw new Error(`Consumer tsc (${label}) failed:\n${tscRes.stdout}\n${tscRes.stderr}`);
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function verifyIsolatedEditorBundle(
  taktenBin: string,
  cliHostDir: string,
  projectDir: string,
): Promise<void> {
  const proc = Bun.spawn([taktenBin, "editor", projectDir, "--port", "0"], {
    cwd: cliHostDir,
    stdout: "pipe",
    stderr: "pipe",
  });

  const decoder = new TextDecoder();
  let stdoutText = "";
  let stderrText = "";

  const readStderr = (async () => {
    for await (const chunk of proc.stderr) {
      stderrText += decoder.decode(chunk, { stream: true });
    }
  })();

  try {
    const url = await new Promise<string>((resolveUrl, rejectUrl) => {
      const timeout = setTimeout(() => {
        rejectUrl(
          new Error(
            `Timed out waiting for isolated \`takten editor\` URL.\nstdout: ${stdoutText}\nstderr: ${stderrText}`,
          ),
        );
      }, 30_000);

      void (async () => {
        try {
          for await (const chunk of proc.stdout) {
            stdoutText += decoder.decode(chunk, { stream: true });
            const match = stdoutText.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+[^\s]*/);
            if (match) {
              clearTimeout(timeout);
              resolveUrl(match[0]);
              return;
            }
          }
          clearTimeout(timeout);
          rejectUrl(
            new Error(
              `Isolated \`takten editor\` exited before printing URL (code ${await proc.exited}).\nstdout: ${stdoutText}\nstderr: ${stderrText}`,
            ),
          );
        } catch (err) {
          clearTimeout(timeout);
          rejectUrl(err);
        }
      })();
    });

    const baseUrl = url.split("#")[0]!;
    const htmlRes = await fetch(baseUrl);
    if (!htmlRes.ok) {
      throw new Error(`Isolated editor GET / returned HTTP ${htmlRes.status}`);
    }
    const html = await htmlRes.text();
    if (html.includes("<title>Build failed</title>")) {
      throw new Error(`Isolated editor served failure page:\n${html}`);
    }

    const cssMatch = html.match(/<link\s+rel="stylesheet"\s+href="(\/code\/[^"]+)"/);
    const jsMatch = html.match(/<script\s+type="module"\s+src="(\/code\/[^"]+)"/);
    if (!cssMatch || !jsMatch) {
      throw new Error(`Isolated editor HTML missing client CSS or JS links:\n${html}`);
    }

    const [cssRes, jsRes] = await Promise.all([
      fetch(`${baseUrl}${cssMatch[1]}`),
      fetch(`${baseUrl}${jsMatch[1]}`),
    ]);
    if (!cssRes.ok || !jsRes.ok) {
      throw new Error(
        `Isolated editor asset fetch failed (css=${cssRes.status}, js=${jsRes.status})`,
      );
    }
    const [cssText, jsText] = await Promise.all([cssRes.text(), jsRes.text()]);
    if (cssText.length < 1000 || jsText.length < 10_000) {
      throw new Error(
        `Isolated editor produced suspiciously small bundle (css=${cssText.length}, js=${jsText.length})`,
      );
    }
  } finally {
    proc.kill("SIGTERM");
    const exitTimeout = setTimeout(() => proc.kill("SIGKILL"), 3000);
    await proc.exited;
    clearTimeout(exitTimeout);
    await readStderr.catch(() => {});
  }
}

async function verifyIsolatedCliTemplates(entries: readonly ReleaseManifestEntry[]) {
  const tempDir = mkdtempSync(join(tmpdir(), "takten-verify-cli-"));
  try {
    const cliHostDir = join(tempDir, "cli-host");
    mkdirSync(cliHostDir, { recursive: true });

    const overrides: Record<string, string> = {};
    for (const entry of entries) {
      overrides[entry.name] = `file:${resolve(REPO_ROOT, entry.tarball)}`;
    }

    writeFileSync(
      join(cliHostDir, "package.json"),
      `${JSON.stringify(
        {
          name: "isolated-cli-consumer",
          private: true,
          type: "module",
          devDependencies: {
            takten: overrides["takten"]!,
          },
          overrides,
        },
        null,
        2,
      )}\n`,
    );

    const install = await runCmd(["bun", "install"], cliHostDir);
    if (install.code !== 0) {
      throw new Error(`Isolated CLI bun install failed:\n${install.stdout}\n${install.stderr}`);
    }

    const taktenBin = join(cliHostDir, "node_modules/.bin/takten");
    if (!existsSync(taktenBin)) {
      throw new Error(`Missing installed bin at ${taktenBin}`);
    }

    const verRes = await runCmd([taktenBin, "--version"], cliHostDir);
    if (verRes.code !== 0) {
      throw new Error(`takten --version failed:\n${verRes.stdout}\n${verRes.stderr}`);
    }

    for (const template of ["blank", "action-2d", "fullstack-rpc"] as const) {
      const projectDir = join(tempDir, `game-${template}`);
      const newRes = await runCmd(
        [taktenBin, "new", projectDir, "--template", template],
        cliHostDir,
      );
      if (newRes.code !== 0) {
        throw new Error(
          `takten new --template ${template} failed:\n${newRes.stdout}\n${newRes.stderr}`,
        );
      }

      for (const args of [
        ["types", projectDir],
        ["types", projectDir, "--check"],
        ["check", projectDir],
        ["build", projectDir, "--target", "web"],
      ]) {
        const res = await runCmd([taktenBin, ...args], cliHostDir);
        if (res.code !== 0) {
          throw new Error(
            `takten ${args.join(" ")} failed for template ${template}:\n${res.stdout}\n${res.stderr}`,
          );
        }
      }

      if (!existsSync(join(projectDir, "dist/web/index.html"))) {
        throw new Error(`Missing dist/web/index.html after build for template ${template}`);
      }

      if (template === "action-2d") {
        await verifyIsolatedEditorBundle(taktenBin, cliHostDir, projectDir);
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const startMs = Date.now();
  const argv = Bun.argv.slice(2);
  const paths = resolveReleasePaths(argv);
  if (!existsSync(paths.manifestPath)) {
    throw new Error(`Missing ${paths.manifestPath}. Run \`bun run release:pack\` first.`);
  }

  const manifest = JSON.parse(readFileSync(paths.manifestPath, "utf8")) as ReleaseManifest;
  const allPackages = sortTopologically(discoverPublishablePackages(paths.stageDir));
  const selection = parsePackagesSelection(argv);
  const selected = selectPublishablePackages(allPackages, selection);
  const selectedNames = new Set(selected.map((p) => p.name));

  const entriesToVerify = manifest.packages.filter((e) => selectedNames.has(e.name));
  if (entriesToVerify.length !== selected.length) {
    const present = new Set(entriesToVerify.map((e) => e.name));
    const missing = selected.filter((p) => !present.has(p.name)).map((p) => p.name);
    throw new Error(`Manifest does not contain packed tarballs for: ${missing.join(", ")}`);
  }

  await Promise.all(entriesToVerify.map(verifyTarball));
  console.log(
    `Verified ${entriesToVerify.length} tarball(s) (publint + contents + manifest checks).`,
  );

  const manifestByName = new Map(manifest.packages.map((e) => [e.name, e]));
  const hasCoreStack = [
    "@takten/ecs",
    "@takten/signals",
    "@takten/math",
    "@takten/core",
    "@takten/ui",
  ].every((name) => manifestByName.has(name));
  if (hasCoreStack) {
    await verifyNodeAndTscConsumer(manifestByName);
    console.log("Verified Node.js ESM execution and tsc (NodeNext + Bundler) consumer builds.");
  }

  if (manifest.packages.length === 57 && selection === undefined) {
    await verifyIsolatedCliTemplates(manifest.packages);
    console.log(
      "Verified isolated /tmp takten CLI (new/types/check/build across 3 templates + @takten/editor client/CSS server boot).",
    );
  }

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
  console.log(`release:verify passed in ${elapsedSec}s.`);
}

await main();
