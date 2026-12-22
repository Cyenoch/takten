import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exportAdminApi } from "@takten/build";
import {
  CliRegistryService,
  definePlugin,
  jsonFlag,
  loadProject,
  optionalDirArg,
  renameAtomic,
  reserveStdout,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Command } from "effect/cli";

import { answer } from "../answer";
import { readAdminTemplate } from "../newProject";
import { quoteShellArg } from "./new";

async function pinEnginePackages(starter: string): Promise<void> {
  const overrides: Record<string, string> = {};
  for (const file of ["api/package.json", "package.json"]) {
    const path = join(starter, file);
    const manifest = await Bun.file(path).json();
    for (const dependencies of [manifest.dependencies, manifest.devDependencies]) {
      for (const name of Object.keys(dependencies ?? {})) {
        if (!name.startsWith("@takten/")) continue;
        // A game may pin a different SDK at the top level. Use the CLI's own dependency.
        const packagePath = Bun.resolveSync(name + "/package.json", import.meta.dir);
        const { version, peerDependencies } = await Bun.file(packagePath).json();
        dependencies[name] = version;
        // Source checkouts can contain entry points that have not reached the registry yet.
        if (!import.meta.path.endsWith(".ts")) continue;
        const dir = dirname(packagePath);
        overrides[name] = `link:${dir}`;
        // Linked adapters and their schemas must share one instance of nominal types like Drizzle's.
        for (const peer of Object.keys(peerDependencies ?? {})) {
          if (manifest.devDependencies?.[peer] !== peerDependencies[peer]) continue;
          overrides[peer] = `link:${dirname(Bun.resolveSync(peer + "/package.json", dir))}`;
        }
      }
    }
    if (file === "package.json" && Object.keys(overrides).length) {
      manifest.overrides = { ...manifest.overrides, ...overrides };
    }
    await writeFile(path, JSON.stringify(manifest, null, 2) + "\n");
  }
}

async function initAdmin(root: string): Promise<string> {
  const destination = join(root, "admin");
  const files = await readAdminTemplate();
  const staging = await mkdtemp(join(root, ".admin-init-"));
  try {
    const source = join(staging, "admin");
    for (const file of files) {
      const path = join(source, file.relativePath);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content, { flag: "wx" });
    }
    await pinEnginePackages(source);
    const result = renameAtomic(source, destination, "new");
    if (result.status !== "done") {
      const reason =
        result.status === "exists"
          ? "already exists"
          : result.status === "unsupported"
            ? result.reason
            : `rename failed (errno ${result.errno})`;
      throw new Error(`[admin init] ${destination}: ${reason}`);
    }
    return destination;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// Validate the project without loading its plugins or starting its server.
const projectFor = (dir: Option.Option<string>) =>
  Effect.tryPromise({
    try: () => loadProject(Option.getOrElse(dir, () => ".")),
    catch: (cause) => cause,
  });

export const adminCommand = definePlugin({
  name: "command-admin",
  requires: [CliRegistryService],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const init = Command.make(
          "init",
          { dir: optionalDirArg(), json: jsonFlag },
          ({ dir, json }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const { root } = yield* projectFor(dir);
              const path = yield* Effect.uninterruptible(
                Effect.tryPromise({ try: () => initAdmin(root), catch: (cause) => cause }),
              );
              answer(print, json, { problems: [], result: { path } }, [
                `Created ${path}`,
                `cd ${quoteShellArg(path)}`,
                "bun install",
                "bun run dev",
                "Open the sample player URL printed by the demo. See admin/README.md for deployment.",
              ]);
            }),
        ).pipe(
          Command.withDescription("create an editable admin console and local demo in admin/"),
        );
        const pack = Command.make(
          "export",
          { dir: optionalDirArg(), json: jsonFlag },
          ({ dir, json }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const { root } = yield* projectFor(dir);
              const result = yield* exportAdminApi(root);
              answer(print, json, { problems: [], result }, [
                `${result.name}@${result.version}  ${result.path}`,
              ]);
            }),
        ).pipe(
          Command.withDescription(
            "pack the project browser client, types and OpenAPI in dist/admin-api/",
          ),
        );
        yield* cli.register(
          Command.make("admin").pipe(
            Command.withDescription("create a game admin console or export its API"),
            Command.withSubcommands([init, pack]),
          ),
          "command-admin",
        );
      }),
    ),
});
