import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuildServiceKey, buildTools, runHeadless } from "@takten/build";
import { CliExitError, createHostEffect, formatProblem, type Target } from "@takten/tools-host";
import { Effect, Exit, Option, Scope } from "effect";
import { Command } from "effect/cli";

import { readManifest, releaseCommands, releaseLayer } from "../src/index";

setDefaultTimeout(60_000);

let temp: string;
const scopes: Scope.Closeable[] = [];
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-licenses-test-"));
});
// The tools of a project watch it: they end with its test.
afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
afterAll(() => rm(temp, { recursive: true, force: true }));
const output = spyOn(console, "log").mockImplementation(() => {});
afterAll(() => output.mockRestore());

/** The game uses one function of `used`, and imports `unused` without using it. */
const MAIN = `import { createApp } from "@takten/core";
import { Effect } from "effect";
import { crack } from "used";
import { boil } from "unused";
export const inputs = [];
export const configure = (options) =>
  Effect.sync(() => {
    if (options.maxEntities === 7) crack();
    return createApp(options);
  });
`;

const npmPackage = (name: string, license?: string) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({
    name,
    version: "1.2.3",
    license: "MIT",
    sideEffects: false,
    main: "index.js",
  }),
  [`node_modules/${name}/index.js`]: `export const ${name === "used" ? "crack" : "boil"} = () => { throw new Error("${name} package"); };`,
  ...(license === undefined ? {} : { [`node_modules/${name}/LICENSE`]: license }),
});

async function newProject(
  name: string,
  files: Readonly<Record<string, string>>,
  licenses: object = {},
) {
  const root = join(temp, name);
  const all = {
    "takten.json": JSON.stringify({ name, licenses }),
    "src/main.ts": MAIN,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`,
    "scenes/main.scene": `{"entities":{}}`,
    ...npmPackage("used", "Copyright Used Authors"),
    ...npmPackage("unused"),
    ...files,
  };
  for (const [path, content] of Object.entries(all)) await Bun.write(join(root, path), content);
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const { host, build } = await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(
        [...buildTools, ...releaseCommands].map((plugin) => ({ plugin })),
      );
      const buildService = yield* created.service(BuildServiceKey);
      return { host: created, build: buildService };
    }).pipe(Scope.provide(scope), Effect.provide(releaseLayer)),
  );
  const release = async (target: Target): Promise<number> => {
    const found = await Effect.runPromise(host.cli.find("release"));
    if (Option.isNone(found)) throw new Error("no command release");
    try {
      await Effect.runPromise(
        Command.runWith(found.value as Command.Command<string, unknown, unknown, unknown, never>, {
          version: "0.1.0",
          renderErrors: false,
        })([root, "--target", target]).pipe(Effect.provide(releaseLayer)),
      );
      return 0;
    } catch (error) {
      if (error instanceof CliExitError) return error.code;
      throw error;
    }
  };
  const notice = (target: Target) => Bun.file(join(root, "dist", target, "licenses.txt"));
  return { root, host, build, release, notice };
}

test.each(["web", "wechat"] as const)(
  "%s: the game ships the licences of what is in it, and the archive has the same text",
  async (target) => {
    const { root, release, notice } = await newProject(`shipped-${target}`, {});
    expect(await release(target)).toBe(0);
    const text = await notice(target).text();
    expect(text).toContain("used 1.2.3 (MIT)");
    expect(text).toContain("Copyright Used Authors");
    // Code the engine ported, e.g. from Godot; it is in no npm package.
    expect(text).toContain("RVO2 Library");
    // Imported, but none of its code is in the game. It has no licence file either, and that does not matter.
    expect(text).not.toContain("unused 1.2.3");

    const [archive = ""] = [
      ...new Bun.Glob("*").scanSync({ cwd: join(root, "releases"), onlyFiles: false }),
    ];
    const dir = join(root, "releases", archive);
    expect(await Bun.file(join(dir, "licenses.txt")).text()).toBe(text);
    const { files, packages } = await Effect.runPromise(
      readManifest(dir).pipe(Effect.provide(releaseLayer)),
    );
    expect(files.find(({ path }) => path === "licenses.txt")?.bytes).toBe(notice(target).size);
    const packagedBytes = Object.values(packages).reduce((sum, bytes) => sum + bytes, 0);
    expect(packagedBytes).toBe(files.reduce((sum, { bytes }) => sum + bytes, 0));
  },
);

test("a package without a licence text fails the release with its name, and leaves the last build alone", async () => {
  const files = npmPackage("used");
  const { root, build, release, notice } = await newProject("bare", files);
  await Bun.write(join(root, "node_modules/used/LICENSE"), "Copyright Used Authors");
  await release("web");
  const before = await notice("web").text();

  await rm(join(root, "node_modules/used/LICENSE"));
  await expect(release("web")).rejects.toThrow(/the package used 1\.2\.3 \(MIT\).*no licence file/);
  expect(await notice("web").text()).toBe(before);

  // Trying things out is still possible.
  const { warnings } = await Effect.runPromise(build.run("web"));
  expect(warnings.map(formatProblem).join()).toMatch(/\[licenses\] web: the package used 1\.2\.3/);
});

test("the project can give the text of a package", async () => {
  const { release, notice } = await newProject(
    "given",
    { ...npmPackage("used"), "licenses/used.txt": "Text from their website" },
    { packages: { used: "licenses/used.txt" } },
  );
  await release("web");
  expect(await notice("web").text()).toContain("Text from their website");
});

test("a font needs a licence that the project names", async () => {
  const font = { "assets/fonts/body.ttf": "not read", "licenses/OFL.txt": "SIL OPEN FONT LICENSE" };
  const bare = await newProject("font-bare", font);
  await expect(bare.release("web")).rejects.toThrow(/the font fonts\/body\.ttf has no licence/);
  const { warnings } = await Effect.runPromise(bare.build.run("web"));
  expect(warnings.map(formatProblem).join()).toContain("the font fonts/body.ttf has no licence");

  const rule = { include: ["fonts/**"], file: "licenses/OFL.txt" };
  const named = await newProject("font-named", font, { assets: [rule] });
  await named.release("web");
  expect(await named.notice("web").text()).toMatch(
    /Assets: fonts\/body\.ttf\n[^]*SIL OPEN FONT LICENSE/,
  );

  const lost = await newProject("font-lost", font, { assets: [{ ...rule, file: "OFL.txt" }] });
  await expect(lost.release("web")).rejects.toThrow(/OFL\.txt, which is missing or empty/);
});

test("games read the text like an asset, also in takten run", async () => {
  const { host, root } = await newProject("read", {
    "src/main.ts": `import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { Effect } from "effect";
import "used";
export const inputs = [];
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    globalThis.__credits = yield* platform.fetchText("licenses.txt");
    return createApp(options);
  });
`,
  });
  await Effect.runPromise(host.project.open(root));
  await Effect.runPromise(runHeadless(host, { steps: 1 }));
  expect((globalThis as { __credits?: string }).__credits).toContain("RVO2 Library");
});

test("licenses rejects symlinked or out-of-root package and asset license files", async () => {
  const outside = await mkdtemp(join(tmpdir(), "engine-licenses-outside-"));
  try {
    const secretFile = join(outside, "secret.txt");
    await Bun.write(secretFile, "SECRET HOST CONTENT");

    const symPkg = await newProject(
      "sym-pkg",
      { ...npmPackage("used") },
      { packages: { used: "licenses/used.txt" } },
    );
    await mkdir(join(symPkg.root, "licenses"), { recursive: true });
    await symlink(secretFile, join(symPkg.root, "licenses/used.txt"));
    await expect(symPkg.release("web")).rejects.toThrow(/symbolic link|outside/i);

    const escapePkg = await newProject(
      "escape-pkg",
      { ...npmPackage("used") },
      { packages: { used: "../outside.txt" } },
    );
    await expect(escapePkg.release("web")).rejects.toThrow(
      /outside the project root|must stay inside the project folder/i,
    );

    const symAsset = await newProject(
      "sym-asset",
      { "assets/fonts/body.ttf": "font-bytes" },
      { assets: [{ include: ["fonts/**"], file: "licenses/OFL.txt" }] },
    );
    await mkdir(join(symAsset.root, "licenses"), { recursive: true });
    await symlink(secretFile, join(symAsset.root, "licenses/OFL.txt"));
    await expect(symAsset.release("web")).rejects.toThrow(/symbolic link|outside/i);

    const symDirAsset = await newProject(
      "sym-dir-asset",
      { "assets/fonts/body.ttf": "font-bytes" },
      { assets: [{ include: ["fonts/**"], file: "licenses/secret.txt" }] },
    );
    await symlink(outside, join(symDirAsset.root, "licenses"));
    await expect(symDirAsset.release("web")).rejects.toThrow(/symbolic link|outside/i);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("cloudflare worker and fullstack releases include worker npm dependencies in licenses.txt and manifest", async () => {
  const workerDep = {
    "node_modules/worker-only-pkg/package.json": JSON.stringify({
      name: "worker-only-pkg",
      version: "2.0.1",
      license: "BSD-3-Clause",
      sideEffects: false,
      main: "index.js",
    }),
    "node_modules/worker-only-pkg/index.js": `export const workerGreeting = () => "hello from worker dep";`,
    "node_modules/worker-only-pkg/LICENSE": "Copyright Worker Only Authors",
  };
  const workerSrc = `import { workerGreeting } from "worker-only-pkg";
export default {
  fetch() {
    return new Response(workerGreeting());
  },
};
`;

  for (const mode of ["worker", "fullstack"] as const) {
    const root = join(temp, `cf-licenses-${mode}`);
    const all = {
      "takten.json": JSON.stringify({
        name: `cf-licenses-${mode}`,
        server: {
          entry: "src/server/main.ts",
          workerEntry: "src/server/worker.ts",
        },
        targets: {
          cloudflare: { mode },
        },
      }),
      "src/main.ts": MAIN,
      "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
      "scenes/main.scene": `{"entities":{}}`,
      "src/server/main.ts": `export {};\n`,
      "src/server/worker.ts": workerSrc,
      ...npmPackage("used", "Copyright Used Authors"),
      ...workerDep,
    };
    for (const [path, content] of Object.entries(all)) await Bun.write(join(root, path), content);

    const scope = Scope.makeUnsafe();
    scopes.push(scope);
    const { host } = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(
          [...buildTools, ...releaseCommands].map((plugin) => ({ plugin })),
        );
        return { host: created };
      }).pipe(Scope.provide(scope), Effect.provide(releaseLayer)),
    );
    const found = await Effect.runPromise(host.cli.find("release"));
    if (Option.isNone(found)) throw new Error("no command release");
    await Effect.runPromise(
      Command.runWith(found.value as Command.Command<string, unknown, unknown, unknown, never>, {
        version: "0.1.0",
        renderErrors: false,
      })([root, "--target", "cloudflare"]).pipe(Effect.provide(releaseLayer)),
    );

    const licensesPath =
      mode === "worker"
        ? join(root, "dist", "cloudflare", "licenses.txt")
        : join(root, "dist", "cloudflare", "public", "licenses.txt");
    const licensesText = await Bun.file(licensesPath).text();
    expect(licensesText).toContain("worker-only-pkg 2.0.1 (BSD-3-Clause)");
    expect(licensesText).toContain("Copyright Worker Only Authors");
    if (mode === "fullstack") {
      expect(licensesText).toContain("used 1.2.3 (MIT)");
    }

    const [archive = ""] = [
      ...new Bun.Glob("*").scanSync({ cwd: join(root, "releases"), onlyFiles: false }),
    ];
    const manifest = await Effect.runPromise(
      readManifest(join(root, "releases", archive)).pipe(Effect.provide(releaseLayer)),
    );
    expect(manifest.dependencies.map((d) => d.name)).toContain("worker-only-pkg");
  }
});
