import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { searchProjectFiles } from "./codeSearch";
import { openEditor } from "./run";
import { createEditorTestHost } from "./testing";

let tempRoot: string;

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "takten-code-search-"));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function makeTestProject(dir: string): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "scenes"), { recursive: true });
  mkdirSync(join(dir, ".takten"), { recursive: true });
  mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
  mkdirSync(join(dir, "dist"), { recursive: true });

  writeFileSync(
    join(dir, "takten.json"),
    JSON.stringify(
      { name: "SearchGame", entry: "src/main.ts", startScene: "scenes/main.scene" },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(dir, "src/authoring.ts"),
    'import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\nexport const commands = [];\n',
  );
  writeFileSync(
    join(dir, "src/main.ts"),
    'export const token = "SEARCH_TARGET";\n// literal: .*+?[]()^${}|\n',
  );
  writeFileSync(join(dir, "src/Alpha.ts"), 'export const a = "SEARCH_TARGET";\n');
  writeFileSync(join(dir, "src/beta.ts"), 'export const b = "search_target";\n');
  writeFileSync(join(dir, "scenes/main.scene"), JSON.stringify({ entities: {} }) + "\n");

  // Ignored directories & secret files that MUST NEVER appear in search results.
  writeFileSync(join(dir, ".git/config"), "SEARCH_TARGET\n");
  writeFileSync(join(dir, ".takten/services.env"), "SECRET=SEARCH_TARGET\n");
  writeFileSync(join(dir, ".takten/documents.ts"), "export const doc = 'SEARCH_TARGET';\n");
  writeFileSync(join(dir, "node_modules/pkg/index.js"), "const x = 'SEARCH_TARGET';\n");
  writeFileSync(join(dir, "dist/bundle.js"), "const y = 'SEARCH_TARGET';\n");
}

describe("codeSearch literal project search & HTTP route security", () => {
  test("ignores .git/node_modules/dist/.takten, rejects symlinks, skips binary & >1MiB files, sorts ASCII, and enforces limits + AbortSignal", async () => {
    const project = join(tempRoot, "unit-proj");
    const outside = join(tempRoot, "outside-secret.txt");
    writeFileSync(outside, "SEARCH_TARGET outside\n");
    makeTestProject(project);

    symlinkSync(outside, join(project, "src/escape.ts"));
    symlinkSync(join(project, "src/main.ts"), join(project, "src/internal-sym.ts"));

    // Binary file (NUL byte in first 8 KiB)
    writeFileSync(
      join(project, "src/binary.dat"),
      Buffer.concat([Buffer.from("SEARCH_TARGET\0binary"), Buffer.alloc(64, 1)]),
    );
    // Oversized file (> 1 MiB)
    writeFileSync(
      join(project, "src/huge.ts"),
      `// SEARCH_TARGET\n${"x".repeat(1024 * 1024 + 128)}\n`,
    );

    const caseSensitiveRes = await searchProjectFiles(project, {
      query: "SEARCH_TARGET",
      caseSensitive: true,
    });
    expect(caseSensitiveRes.results.map((r) => `${r.file}:${r.line}:${r.column}`)).toEqual([
      "src/Alpha.ts:1:19",
      "src/main.ts:1:23",
    ]);
    expect(caseSensitiveRes.truncated).toBe(false);

    // Pure ASCII lexicographical order puts uppercase 'A' before lowercase 'b' and 'm'.
    const caseInsensitiveRes = await searchProjectFiles(project, {
      query: "SEARCH_TARGET",
      caseSensitive: false,
    });
    expect(caseInsensitiveRes.results.map((r) => r.file)).toEqual([
      "src/Alpha.ts",
      "src/beta.ts",
      "src/main.ts",
    ]);

    // Regex metacharacters matched literally without ReDoS.
    const metaRes = await searchProjectFiles(project, {
      query: ".*+?[]()^${}|",
      caseSensitive: true,
    });
    expect(metaRes.results).toHaveLength(1);
    expect(metaRes.results[0]).toMatchObject({
      file: "src/main.ts",
      line: 2,
      column: 13,
    });

    // maxFiles limit
    const maxFilesCapped = await searchProjectFiles(project, {
      query: "search_target",
      caseSensitive: false,
      maxFiles: 1,
    });
    expect(maxFilesCapped.fileCount).toBe(1);
    expect(maxFilesCapped.results.map((r) => r.file)).toEqual(["src/Alpha.ts"]);
    expect(maxFilesCapped.truncated).toBe(true);

    // Truncation limits
    const capped = await searchProjectFiles(project, {
      query: "search_target",
      caseSensitive: false,
      maxResults: 2,
    });
    expect(capped.results).toHaveLength(2);
    expect(capped.truncated).toBe(true);

    // Pre-aborted signal returns immediately with zero results
    const ac = new AbortController();
    ac.abort();
    const aborted = await searchProjectFiles(
      project,
      { query: "SEARCH_TARGET" },
      { signal: ac.signal },
    );
    expect(aborted.cancelled).toBe(true);
    expect(aborted.results).toEqual([]);
  });

  test("POST /_editor/code/search enforces authGuard and rejects excess properties", async () => {
    const project = join(tempRoot, "http-proj");
    makeTestProject(project);

    const env = await createEditorTestHost(project);
    const { url, token, stop } = await openEditor(env.host, 0);
    const { origin } = new URL(url);

    try {
      // Unauthenticated / bad token -> 403
      const noAuth = await fetch(`${origin}/_editor/code/search`, {
        method: "POST",
        headers: { Host: new URL(origin).host, Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "SEARCH_TARGET" }),
      });
      expect(noAuth.status).toBe(403);

      const wrongToken = await fetch(`${origin}/_editor/code/search`, {
        method: "POST",
        headers: {
          Host: new URL(origin).host,
          Origin: origin,
          Authorization: "Bearer wrong-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: "SEARCH_TARGET" }),
      });
      expect(wrongToken.status).toBe(403);

      // Excess property -> 400
      const excess = await fetch(`${origin}/_editor/code/search`, {
        method: "POST",
        headers: {
          Host: new URL(origin).host,
          Origin: origin,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: "SEARCH_TARGET", extra: true }),
      });
      expect(excess.status).toBe(400);

      // Valid request -> 200 with exact deterministic ASCII results
      const ok = await fetch(`${origin}/_editor/code/search`, {
        method: "POST",
        headers: {
          Host: new URL(origin).host,
          Origin: origin,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: "SEARCH_TARGET", caseSensitive: true }),
      });
      expect(ok.status).toBe(200);
      const data = (await ok.json()) as {
        readonly results: readonly {
          readonly file: string;
          readonly line: number;
          readonly column: number;
        }[];
        readonly truncated: boolean;
      };
      expect(data.results.map((r) => `${r.file}:${r.line}:${r.column}`)).toEqual([
        "src/Alpha.ts:1:19",
        "src/main.ts:1:23",
      ]);
      expect(data.truncated).toBe(false);
    } finally {
      await stop?.();
      await env.dispose();
    }
  }, 15_000);

  test("enforces directory depth limit, max visited directory limit, and non-blocking FIFO open", async () => {
    // 1. Deeply nested directory tree exceeding max depth truncates without overflowing stack
    const deepProj = join(tempRoot, "deep-proj");
    makeTestProject(deepProj);
    let deepDir = join(deepProj, "src");
    for (let i = 0; i < 45; i++) {
      deepDir = join(deepDir, `d${i}`);
    }
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(join(deepDir, "bottom.ts"), "export const x = 'SEARCH_TARGET';\n");

    const deepRes = await searchProjectFiles(deepProj, {
      query: "SEARCH_TARGET",
      caseSensitive: true,
    });
    expect(deepRes.truncated).toBe(true);
    expect(deepRes.results.some((r) => r.file.endsWith("bottom.ts"))).toBe(false);

    // 2. Wide tree of > maxScanDirs empty directories truncates cleanly
    const wideProj = join(tempRoot, "wide-proj");
    makeTestProject(wideProj);
    for (let i = 0; i < 2100; i++) {
      mkdirSync(join(wideProj, "src", `e${String(i).padStart(4, "0")}`), { recursive: true });
    }
    const wideRes = await searchProjectFiles(wideProj, {
      query: "SEARCH_TARGET",
      caseSensitive: true,
    });
    expect(wideRes.truncated).toBe(true);

    // 3. FIFO named pipe inside src/ must not block searchProjectFiles
    if (process.platform !== "win32") {
      const fifoProj = join(tempRoot, "fifo-proj");
      makeTestProject(fifoProj);
      expect(Bun.spawnSync(["mkfifo", join(fifoProj, "src/named.pipe")]).exitCode).toBe(0);
      const fifoRes = await searchProjectFiles(fifoProj, {
        query: "SEARCH_TARGET",
        caseSensitive: true,
      });
      expect(fifoRes.results.map((r) => r.file)).toEqual(["src/Alpha.ts", "src/main.ts"]);
    }
  });

  test("skips binary assets during traversal and prioritizes src/ ahead of >5,000 files in art/ and docs/", async () => {
    const project = join(tempRoot, "asset-heavy-proj");
    makeTestProject(project);
    mkdirSync(join(project, "art/sprites"), { recursive: true });
    mkdirSync(join(project, "docs/shots"), { recursive: true });
    writeFileSync(
      join(project, "src/caveMaps.ts"),
      'export const DEFAULT_CAVE_MAP_ID = "ash_cavern";\n',
    );

    // 5,200 binary media assets in art/ + docs/ should be skipped without consuming scan budget.
    for (let i = 0; i < 3000; i++) {
      writeFileSync(join(project, `art/sprites/sprite_${i}.png`), "");
    }
    for (let i = 0; i < 2200; i++) {
      writeFileSync(join(project, `docs/shots/shot_${i}.webp`), "");
    }

    const res = await searchProjectFiles(project, {
      query: "DEFAULT_CAVE_MAP_ID",
      caseSensitive: true,
    });
    expect(res.truncated).toBe(false);
    expect(res.results.map((r) => r.file)).toEqual(["src/caveMaps.ts"]);

    // Even when >maxScanFiles searchable text files live in docs/, prioritizing src/ ensures src/ matches are still found!
    for (let i = 0; i < 25; i++) {
      writeFileSync(join(project, `docs/note_${i}.md`), "unrelated markdown content\n");
    }
    const capped = await searchProjectFiles(project, {
      query: "DEFAULT_CAVE_MAP_ID",
      caseSensitive: true,
      maxScanFiles: 10,
    });
    expect(capped.truncated).toBe(true);
    expect(capped.results.map((r) => r.file)).toEqual(["src/caveMaps.ts"]);
  });
});
