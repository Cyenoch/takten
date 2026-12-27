import { existsSync } from "node:fs";
import { join, sep } from "node:path";

const examples = join(import.meta.dir, "../examples") + sep;

async function prepare(build: Bun.PluginBuilder, name: string) {
  const root = join(examples, name);
  if (!existsSync(join(root, "takten.json"))) return;
  const generated = join(root, ".takten");
  const { Effect } = await import("effect");
  const { acquireLeaseScoped, loadProject } = await import("../packages/tools/host/src");
  const { detectStaleTypes } = await import("../packages/tools/build/src/typesFreshness");
  const project = await loadProject(root);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        // Other workers and local CI shards may be loading their first test at the same time.
        yield* acquireLeaseScoped(
          join(import.meta.dir, "../node_modules", "." + name + "-test.lock"),
        );
        if (detectStaleTypes(project).fresh) return;
        const result = Bun.spawnSync(
          [process.execPath, require.resolve("@takten/cli/bin"), "types", root],
          { stdout: "inherit", stderr: "inherit" },
        );
        if (!result.success) throw new Error("Failed to generate test types for " + root);
      }),
    ),
  );

  // Bun can cache a missing tsconfig. Resolve from the generated one after user plugins.
  build.onResolve({ filter: /^@project\// }, ({ path, importer }) => {
    if (importer === generated || !importer.startsWith(root + sep)) return;
    return { path: Bun.resolveSync(path, generated) };
  });
}

Bun.plugin({
  name: "takten-example-tests",
  setup(build) {
    const prepared = new Map<string, Promise<void>>();
    build.onLoad({ filter: /[/\\]examples[/\\]/ }, ({ path }) => {
      if (path !== Bun.main || !path.startsWith(examples)) return;
      const frozen = process.env["TAKTEN_FROZEN"];
      if (frozen === "1" || frozen === "true") return;
      const name = path.slice(examples.length).split(sep, 1)[0]!;
      let ready = prepared.get(name);
      if (!ready) {
        ready = prepare(build, name);
        prepared.set(name, ready);
      }
      return ready;
    });
  },
});
