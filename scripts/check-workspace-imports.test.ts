import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "check-workspace-imports.ts");

test("a workspace package must declare a sibling before importing its subpath", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "takten-workspace-imports-"));
  const write = (file: string, text: string) => Bun.write(join(cwd, file), text);
  const run = () => Bun.spawnSync([process.execPath, script], { cwd });
  try {
    await write("package.json", JSON.stringify({ workspaces: ["packages/*"] }));
    await write(
      "packages/a/package.json",
      JSON.stringify({
        name: "@takten/a",
        devDependencies: { "@takten/b": "workspace:*" },
      }),
    );
    await write("packages/b/package.json", JSON.stringify({ name: "@takten/b" }));
    await write("packages/a/src/index.ts", '\nexport { b } from "@takten/b/view";');

    const missing = run();
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain(
      "packages/a/src/index.ts:2 imports @takten/b/view. Add @takten/b to dependencies of packages/a/package.json.",
    );

    await write(
      "packages/a/package.json",
      JSON.stringify({
        name: "@takten/a",
        dependencies: { "@takten/b": "workspace:*" },
      }),
    );
    expect(run().exitCode).toBe(0);

    // Undeclared external dependencies must also fail in runtime files.
    await write("packages/a/src/ext.ts", 'export { Effect } from "effect";\n');
    const missingExt = run();
    expect(missingExt.exitCode).toBe(1);
    expect(missingExt.stderr.toString()).toContain(
      "packages/a/src/ext.ts:1 imports effect. Add effect to dependencies of packages/a/package.json.",
    );

    // Nested non-workspace directories with their own package.json are skipped.
    await write("packages/a/bench-local/package.json", JSON.stringify({ name: "local-bench" }));
    await write("packages/a/bench-local/run.ts", 'import "some-bench-only-dep";\n');

    await write(
      "packages/a/package.json",
      JSON.stringify({
        name: "@takten/a",
        dependencies: { "@takten/b": "workspace:*", effect: "4.2.0" },
      }),
    );
    expect(run().exitCode).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
