import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";

import { createProject, readProjectTemplate, TEMPLATES } from "./newProject";

let tempRoot: string;

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "takten-new-project-plan-"));
});

afterAll(() => rm(tempRoot, { recursive: true, force: true }));

async function readDiskTree(absDir: string, relPrefix = ""): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  const entries = (await readdir(absDir, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const absChild = join(absDir, entry.name);
    const relChild = relPrefix.length === 0 ? entry.name : posix.join(relPrefix, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of await readDiskTree(absChild, relChild)) {
        out.set(k, v);
      }
    } else if (entry.isFile()) {
      out.set(relChild, await Bun.file(absChild).bytes());
    }
  }
  return out;
}

test("readProjectTemplate returns pure deduplicated byte-identical files across all templates without touching target paths", async () => {
  const untouchedCandidate = join(tempRoot, "never-created-dir");

  for (const template of TEMPLATES) {
    const projectName = `pure-plan-${template}`;
    const planned = await readProjectTemplate(projectName, template);
    expect(existsSync(untouchedCandidate)).toBe(false);

    const byPath = new Map(planned.map((item) => [item.relativePath, item.content]));
    expect(byPath.size).toBe(planned.length);
    expect(planned.some((item) => item.relativePath.endsWith(".ts.txt"))).toBe(false);
    expect(byPath.has("src/main.test.ts")).toBe(true);
    const instructions = new TextDecoder().decode(byPath.get("AGENTS.md"));
    const entry = template === "fullstack-rpc" ? "src/client/main.ts" : "src/main.ts";
    expect(byPath.has(entry)).toBe(true);
    expect(instructions).toContain(`\`${entry}\``);
    expect(instructions).toContain("@takten/ui-kit");
    expect(instructions).toContain(".takten/docs/game-ui.md");
    expect(byPath.has(".takten/docs/game-ui.md")).toBe(true);
    if (template === "action-2d") {
      expect(instructions).toContain("src/hud.tsx");
      expect(byPath.has("src/hud.tsx")).toBe(true);
    }
    expect(new TextDecoder().decode(byPath.get("bunfig.toml"))).toBe(
      '[fmt]\nprintWidth = 100\n\n[test]\npreload = ["@takten/build/tsx-preload"]\n',
    );

    const parsedConfig = JSON.parse(new TextDecoder().decode(byPath.get("takten.json"))) as Record<
      string,
      unknown
    >;
    expect(parsedConfig.name).toBe(projectName);
    if (template === "fullstack-rpc") {
      expect(parsedConfig.entry).toBe("src/client/main.ts");
      expect(parsedConfig.server).toEqual({
        entry: "src/server/main.ts",
        apiPrefix: "/api",
        wsPrefix: "/rooms",
      });
    }

    const createdDir = join(tempRoot, projectName);
    await createProject(createdDir, template);
    const fmt = Bun.spawnSync([process.execPath, "fmt", "--check"], {
      cwd: createdDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(fmt.exitCode).toBe(0);
    const diskTree = await readDiskTree(createdDir);

    expect(Array.from(byPath.keys()).sort()).toEqual(Array.from(diskTree.keys()).sort());
    for (const [relPath, plannedBytes] of byPath) {
      expect(Buffer.from(plannedBytes)).toEqual(Buffer.from(diskTree.get(relPath)!));
    }
  }

  await expect(readProjectTemplate("bad", "empty")).rejects.toThrow("unknown template");
  await expect(readProjectTemplate("bad", "nonexistent-template")).rejects.toThrow(
    "unknown template",
  );
});
