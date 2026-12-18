import { afterAll, beforeAll, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { enginePackageDir, enginePackages, engineTypePackages } from "./enginePackages";

let tempRoot: string;

beforeAll(async () => {
  tempRoot = realpathSync(await mkdtemp(join(tmpdir(), "takten-engine-pkgs-")));
});

afterAll(() => rm(tempRoot, { recursive: true, force: true }));

test("monorepo mode excludes takten wrapper and resolves server dir and types", () => {
  const game = enginePackages("game");
  expect(game.has("@takten/core")).toBe(true);
  expect(game.has("@takten/build")).toBe(false);
  expect(game.has("takten")).toBe(false);

  const plugin = enginePackages("plugin");
  expect(plugin.has("@takten/build")).toBe(true);

  const serverDir = enginePackageDir("@takten/server");
  expect(serverDir).toBeDefined();
  expect(serverDir?.endsWith("/packages/server")).toBe(true);

  const coreTypes = engineTypePackages("game").get("@takten/core");
  expect(coreTypes?.length).toBe(1);
  expect(coreTypes?.[0]?.endsWith("/packages/core/src/index.ts")).toBe(true);
});

test("installed node_modules/@takten layout discovers runtime and tool dist exports", async () => {
  const root = join(tempRoot, "installed-consumer");
  const scopeDir = join(root, "node_modules/@takten");
  const toolsHostDist = join(scopeDir, "tools-host/dist");
  const coreDist = join(scopeDir, "core/dist");
  const serverDist = join(scopeDir, "server/dist");
  const cliDist = join(scopeDir, "cli/dist");

  await mkdir(toolsHostDist, { recursive: true });
  await mkdir(coreDist, { recursive: true });
  await mkdir(serverDist, { recursive: true });
  await mkdir(cliDist, { recursive: true });

  await copyFile(
    join(import.meta.dir, "enginePackages.ts"),
    join(toolsHostDist, "enginePackages.ts"),
  );

  await writeFile(
    join(scopeDir, "tools-host/package.json"),
    JSON.stringify({
      name: "@takten/tools-host",
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
    }),
  );
  await writeFile(join(toolsHostDist, "index.js"), "export {};\n");
  await writeFile(join(toolsHostDist, "index.d.ts"), "export {};\n");

  await writeFile(
    join(scopeDir, "core/package.json"),
    JSON.stringify({
      name: "@takten/core",
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
    }),
  );
  await writeFile(join(coreDist, "index.js"), "export {};\n");
  await writeFile(join(coreDist, "index.d.ts"), "export {};\n");

  await writeFile(
    join(scopeDir, "server/package.json"),
    JSON.stringify({
      name: "@takten/server",
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
    }),
  );
  await writeFile(join(serverDist, "index.js"), "export {};\n");
  await writeFile(join(serverDist, "index.d.ts"), "export {};\n");

  // Isolated dependency linked from @takten/cli/node_modules
  await mkdir(join(scopeDir, "cli/node_modules/@takten/physics2d-box2d/dist"), { recursive: true });
  await writeFile(
    join(scopeDir, "cli/node_modules/@takten/physics2d-box2d/package.json"),
    JSON.stringify({
      name: "@takten/physics2d-box2d",
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
    }),
  );
  await writeFile(
    join(scopeDir, "cli/node_modules/@takten/physics2d-box2d/dist/index.js"),
    "export {};\n",
  );
  await writeFile(
    join(scopeDir, "cli/node_modules/@takten/physics2d-box2d/dist/index.d.ts"),
    "export {};\n",
  );

  await writeFile(
    join(scopeDir, "cli/package.json"),
    JSON.stringify({
      name: "@takten/cli",
      dependencies: {
        "@takten/core": "0.1.0-alpha.1",
        "@takten/physics2d-box2d": "0.1.0-alpha.1",
        "@takten/tools-host": "0.1.0-alpha.1",
      },
      exports: { "./bin": { types: "./dist/main.d.ts", default: "./dist/main.js" } },
    }),
  );
  await writeFile(join(cliDist, "main.js"), "export {};\n");

  const probe = join(root, "probe.ts");
  await writeFile(
    probe,
    `import {
  ENGINE_ROOT,
  enginePackageDir,
  enginePackageFolders,
  enginePackages,
  engineTypePackages,
  toolPackageFolders,
} from "./node_modules/@takten/tools-host/dist/enginePackages";

console.log(JSON.stringify({
  engineRoot: ENGINE_ROOT,
  serverDir: enginePackageDir("@takten/server"),
  folders: enginePackageFolders(),
  toolFolders: toolPackageFolders(),
  game: Object.fromEntries(enginePackages("game")),
  plugin: Object.fromEntries(enginePackages("plugin")),
  gameTypes: Object.fromEntries(engineTypePackages("game")),
}));
`,
  );

  const proc = Bun.spawn([process.execPath, probe], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect([code, stderr]).toEqual([0, ""]);
  const parsed = JSON.parse(stdout) as {
    engineRoot: string;
    serverDir: string;
    folders: string[];
    toolFolders: string[];
    game: Record<string, string>;
    plugin: Record<string, string>;
    gameTypes: Record<string, string[]>;
  };

  expect(parsed.engineRoot).toBe(scopeDir);
  expect(parsed.serverDir).toBe(join(scopeDir, "server"));
  expect(parsed.folders).toContain(join(scopeDir, "core"));
  expect(parsed.folders).toContain(join(scopeDir, "cli/node_modules/@takten/physics2d-box2d"));
  expect(parsed.toolFolders).toEqual([join(scopeDir, "cli"), join(scopeDir, "tools-host")]);
  expect(parsed.game["@takten/core"]).toBe(join(coreDist, "index.js"));
  expect(parsed.game["@takten/physics2d-box2d"]).toBe(
    join(scopeDir, "cli/node_modules/@takten/physics2d-box2d/dist/index.js"),
  );
  expect(parsed.game["@takten/cli/bin"]).toBeUndefined();
  expect(parsed.plugin["@takten/cli/bin"]).toBe(join(cliDist, "main.js"));
  expect(parsed.gameTypes["@takten/core"]).toEqual([
    join(coreDist, "index.d.ts"),
    join(coreDist, "index.js"),
  ]);
});
