import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildMinimalGitEnv, getGitStatus, parseGitStatusPorcelainV2, showGitDiff } from "./git";
import { openEditor } from "./run";
import { createEditorTestHost } from "./testing";

let tempRoot: string;

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "takten-git-routes-"));
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function runGitSync(cwd: string, args: readonly string[]): void {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
}

function makeEditorProject(dir: string): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "scenes"), { recursive: true });
  mkdirSync(join(dir, ".takten"), { recursive: true });
  writeFileSync(
    join(dir, "takten.json"),
    JSON.stringify(
      { name: "GitGame", entry: "src/main.ts", startScene: "scenes/main.scene" },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(dir, "src/authoring.ts"),
    'import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\nexport const commands = [];\n',
  );
  writeFileSync(join(dir, "src/main.ts"), "export const v = 1;\n");
  writeFileSync(join(dir, "scenes/main.scene"), JSON.stringify({ entities: {} }) + "\n");
  writeFileSync(join(dir, ".takten/services.env"), "SECRET=keep-out\n");
}

describe("read-only ProjectGit & gitRoutes security + behavior", () => {
  test("degrades gracefully for not-a-repo, no-git-binary, outside-worktree, and unborn HEAD", async () => {
    const nonGit = join(tempRoot, "non-git");
    makeEditorProject(nonGit);
    expect(await getGitStatus(nonGit)).toEqual({ kind: "not-a-repo" });

    expect(
      await getGitStatus(nonGit, { gitBinary: "/nonexistent/path/to/git-binary-missing" }),
    ).toEqual({ kind: "no-git-binary" });

    // Nested directory inside a parent git repo -> outside-worktree
    const parentRepo = join(tempRoot, "parent-repo");
    const childProj = join(parentRepo, "nested-game");
    makeEditorProject(childProj);
    runGitSync(parentRepo, ["init"]);
    const nestedStatus = await getGitStatus(childProj);
    expect(nestedStatus.kind).toBe("outside-worktree");

    // Unborn HEAD (git init, staged file, zero commits yet)
    const unbornRepo = join(tempRoot, "unborn-repo");
    makeEditorProject(unbornRepo);
    runGitSync(unbornRepo, ["init"]);
    runGitSync(unbornRepo, ["add", "src/main.ts"]);
    const unbornStatus = await getGitStatus(unbornRepo);
    expect(unbornStatus.kind).toBe("ready");
    if (unbornStatus.kind === "ready") {
      expect(unbornStatus.head).toBeNull();
      expect(
        unbornStatus.staged.some((e) => e.path === "src/main.ts" && e.status === "added"),
      ).toBe(true);
    }
  });

  test("neutralizes malicious .gitattributes / filter / diff hooks and excludes host secret env vars", async () => {
    const evilEnv = buildMinimalGitEnv([], {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      WECHAT_UPLOAD_SECRET: "super-secret-token",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
    });
    expect(evilEnv.WECHAT_UPLOAD_SECRET).toBeUndefined();
    expect(evilEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(evilEnv.GIT_TERMINAL_PROMPT).toBe("0");
    expect(evilEnv.GIT_CONFIG_NOSYSTEM).toBe("1");

    const repo = join(tempRoot, "evil-repo");
    makeEditorProject(repo);
    runGitSync(repo, ["init"]);
    runGitSync(repo, ["add", "."]);
    runGitSync(repo, ["commit", "-m", "init"]);

    const marker = join(tempRoot, "pwned-marker.txt");
    writeFileSync(join(repo, ".gitattributes"), "*.ts filter=evil diff=evildiff\n");
    runGitSync(repo, ["config", "filter.evil.clean", `touch ${JSON.stringify(marker)}`]);
    runGitSync(repo, ["config", "filter.evil.smudge", `touch ${JSON.stringify(marker)}`]);
    runGitSync(repo, ["config", "filter.evil.process", `touch ${JSON.stringify(marker)}`]);
    runGitSync(repo, ["config", "filter.evil.required", "true"]);
    runGitSync(repo, ["config", "diff.evildiff.textconv", `touch ${JSON.stringify(marker)}`]);
    runGitSync(repo, ["config", "diff.evildiff.command", `touch ${JSON.stringify(marker)}`]);

    writeFileSync(join(repo, "src/main.ts"), "export const v = 2;\n");

    const status = await getGitStatus(repo);
    expect(status.kind).toBe("ready");
    const diff = await showGitDiff(repo, "src/main.ts", "working-vs-head");
    expect(diff.ok).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  test("POST /_editor/git/{status,show} enforces authGuard, rejects flag injection/symlinks/traversal, and returns exact diffs in real Git repo", async () => {
    const repo = join(tempRoot, "real-repo");
    const outside = join(tempRoot, "outside-git.txt");
    writeFileSync(outside, "OUTSIDE\n");
    makeEditorProject(repo);
    writeFileSync(join(repo, "src/中文 空格.ts"), "export const cn = 'old';\n");
    writeFileSync(join(repo, "src/deleted.ts"), "export const gone = true;\n");

    runGitSync(repo, ["init"]);
    runGitSync(repo, [
      "add",
      "takten.json",
      "src/authoring.ts",
      "src/main.ts",
      "src/中文 空格.ts",
      "src/deleted.ts",
      "scenes/main.scene",
    ]);
    runGitSync(repo, ["commit", "-m", "initial"]);

    // Staged modification
    writeFileSync(join(repo, "src/main.ts"), "export const v = 2;\n");
    runGitSync(repo, ["add", "src/main.ts"]);
    // Working-tree modification on top of staged
    writeFileSync(join(repo, "src/main.ts"), "export const v = 3;\n");
    // Unstaged Chinese+space file edit
    writeFileSync(join(repo, "src/中文 空格.ts"), "export const cn = 'new';\n");
    // Deleted file
    rmSync(join(repo, "src/deleted.ts"));
    // Untracked file
    writeFileSync(join(repo, "src/untracked.ts"), "export const u = 1;\n");
    // Symlinks
    symlinkSync(outside, join(repo, "src/escape.ts"));
    symlinkSync(join(repo, "src/main.ts"), join(repo, "src/sym.ts"));
    // Binary file
    writeFileSync(join(repo, "src/bin.dat"), Buffer.from([1, 2, 0, 3, 4]));

    const env = await createEditorTestHost(repo);
    const { url, token, stop } = await openEditor(env.host, 0);
    const { origin } = new URL(url);
    const hostHeader = new URL(origin).host;
    const post = (path: string, body: unknown, customToken = token) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          Host: hostHeader,
          Origin: origin,
          Authorization: `Bearer ${customToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    try {
      // 1. Auth guard rejections (403)
      expect((await post("/_editor/git/status", {}, "wrong-token")).status).toBe(403);
      expect(
        (
          await post(
            "/_editor/git/show",
            { file: "src/main.ts", mode: "working-vs-head" },
            "wrong-token",
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${origin}/_editor/git/status`, {
            method: "POST",
            headers: {
              Host: hostHeader,
              Origin: "http://evil.example",
              Authorization: `Bearer ${token}`,
            },
            body: "{}",
          })
        ).status,
      ).toBe(403);

      // 2. Excess properties rejected (400)
      expect((await post("/_editor/git/status", { extra: 1 })).status).toBe(400);
      expect(
        (
          await post("/_editor/git/show", {
            file: "src/main.ts",
            mode: "working-vs-head",
            extra: 1,
          })
        ).status,
      ).toBe(400);

      // 3. Status returns exact staged / unstaged / untracked without symlinks or .takten/services.env
      const statusRes = await post("/_editor/git/status", {});
      expect(statusRes.status).toBe(200);
      const repoState = (await statusRes.json()) as Extract<
        Awaited<ReturnType<typeof getGitStatus>>,
        { readonly kind: "ready" }
      >;
      expect(repoState.kind).toBe("ready");
      expect(repoState.head).not.toBeNull();
      expect(repoState.staged.map((e) => `${e.path}:${e.status}`)).toEqual([
        "src/main.ts:modified",
      ]);
      expect(repoState.unstaged.map((e) => `${e.path}:${e.status}`)).toEqual([
        "src/deleted.ts:deleted",
        "src/main.ts:modified",
        "src/中文 空格.ts:modified",
      ]);
      expect(repoState.untracked.map((e) => e.path)).toContain("src/untracked.ts");
      expect(repoState.untracked.some((e) => e.path.includes("services.env"))).toBe(false);
      expect(
        repoState.untracked.some((e) => e.path === "src/escape.ts" || e.path === "src/sym.ts"),
      ).toBe(false);

      // 4. Flag injection, traversal, reserved paths, and symlinks rejected in /_editor/git/show
      for (const badFile of [
        "-p",
        "--help",
        "--upload-pack=touch",
        "../outside-git.txt",
        ".git/config",
        ".takten/services.env",
        "src/escape.ts",
        "src/sym.ts",
      ]) {
        const res = await post("/_editor/git/show", { file: badFile, mode: "working-vs-head" });
        expect(res.status === 400 || res.status === 403).toBe(true);
      }

      // 5. Exact diff contents for working-vs-staged, staged-vs-head, deleted, Chinese filename, and binary
      const wsDiff = await post("/_editor/git/show", {
        file: "src/main.ts",
        mode: "working-vs-staged",
      });
      expect(wsDiff.status).toBe(200);
      expect(await wsDiff.json()).toMatchObject({
        ok: true,
        file: "src/main.ts",
        originalText: "export const v = 2;\n",
        modifiedText: "export const v = 3;\n",
        readOnly: true,
      });

      const stagedDiff = await post("/_editor/git/show", {
        file: "src/main.ts",
        mode: "staged-vs-head",
      });
      expect(stagedDiff.status).toBe(200);
      expect(await stagedDiff.json()).toMatchObject({
        ok: true,
        originalText: "export const v = 1;\n",
        modifiedText: "export const v = 2;\n",
      });

      const cnDiff = await post("/_editor/git/show", {
        file: "src/中文 空格.ts",
        mode: "working-vs-head",
      });
      expect(cnDiff.status).toBe(200);
      expect(await cnDiff.json()).toMatchObject({
        ok: true,
        originalText: "export const cn = 'old';\n",
        modifiedText: "export const cn = 'new';\n",
      });

      const delDiff = await post("/_editor/git/show", {
        file: "src/deleted.ts",
        mode: "working-vs-head",
      });
      expect(delDiff.status).toBe(200);
      expect(await delDiff.json()).toMatchObject({
        ok: true,
        originalText: "export const gone = true;\n",
        modifiedText: "",
      });

      const binDiff = await post("/_editor/git/show", {
        file: "src/bin.dat",
        mode: "working-vs-head",
      });
      expect(binDiff.status).toBe(200);
      expect(await binDiff.json()).toMatchObject({
        ok: true,
        modifiedBinary: true,
      });

      // 6. > 1 MiB working tree file sets truncated: true without crashing
      writeFileSync(join(repo, "src/oversized.ts"), `// big\n${"a".repeat(1024 * 1024 + 512)}\n`);
      const oversizedDiff = await post("/_editor/git/show", {
        file: "src/oversized.ts",
        mode: "working-vs-head",
      });
      expect(oversizedDiff.status).toBe(200);
      expect(await oversizedDiff.json()).toMatchObject({
        ok: true,
        truncated: true,
      });
    } finally {
      await stop?.();
      await env.dispose();
    }
  }, 20_000);

  test("blocks literal/glob pathspec bypass (?takten/services.env, *.env, dir prefixes), strips unsafe rename origPath, and distinguishes status truncation/abort from not-a-repo", async () => {
    const repo = join(tempRoot, "bypass-repo");
    makeEditorProject(repo);
    writeFileSync(join(repo, "secret.env"), "TOKEN=top-secret\n");
    runGitSync(repo, ["init"]);
    // Track both a .takten secret file (simulating forced add) and a normal file in git
    runGitSync(repo, [
      "add",
      "-f",
      "takten.json",
      "src/authoring.ts",
      "src/main.ts",
      "scenes/main.scene",
      ".takten/services.env",
      "secret.env",
    ]);
    runGitSync(repo, ["commit", "-m", "init"]);
    writeFileSync(join(repo, ".takten/services.env"), "SECRET=modified-keep-out\n");

    // 1. Glob-style pathspecs & directory prefix must never read protected blobs or match prefix entries
    for (const bypassPath of ["?takten/services.env", "*.env", "src"]) {
      const diffHead = await showGitDiff(repo, bypassPath, "working-vs-head");
      expect(diffHead.ok).toBe(false);
      if (!diffHead.ok) expect(diffHead.status === 400 || diffHead.status === 403).toBe(true);

      const diffStaged = await showGitDiff(repo, bypassPath, "staged-vs-head");
      expect(diffStaged.ok).toBe(false);
      if (!diffStaged.ok) expect(diffStaged.status === 400 || diffStaged.status === 403).toBe(true);
    }

    // 2. Rename origPath pointing into .takten/ or -dash or .. must not leak through parsed status
    const rawPorcelain = Buffer.from(
      [
        "# branch.oid abcdef1234567890",
        "# branch.head main",
        "2 R. N 100644 100644 100644 abcdef1234567890123456789012345678901234 abcdef1234567890123456789012345678901234 R100 src/exposed.ts\0.takten/services.env",
        "2 R. N 100644 100644 100644 abcdef1234567890123456789012345678901234 abcdef1234567890123456789012345678901234 R100 src/renamed.ts\0src/old.ts",
        "",
      ].join("\0"),
    );
    const parsedStatus = parseGitStatusPorcelainV2(rawPorcelain, repo);
    expect(parsedStatus.staged.find((e) => e.path === "src/exposed.ts")?.origPath).toBeUndefined();
    expect(parsedStatus.staged.find((e) => e.path === "src/renamed.ts")?.origPath).toBe(
      "src/old.ts",
    );

    // 3. Aborted signal returns explicit non-ready error state, never not-a-repo
    const abortedAc = new AbortController();
    abortedAc.abort();
    const abortedStatus = await getGitStatus(repo, { signal: abortedAc.signal });
    expect(abortedStatus.kind).toBe("error");

    // 4. Truncated >4MiB status stream (killed with non-zero exit) preserves ready+truncated, never not-a-repo
    const fakeGit = join(tempRoot, "fake-truncated-git.sh");
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        'case "$*" in',
        `  *"rev-parse --show-toplevel"*) printf '%s\\n' ${JSON.stringify(repo)} ;;`,
        '  *"config --includes"*) exit 1 ;;',
        '  *"status --porcelain=v2"*)',
        `    ${JSON.stringify(process.execPath)} -e ${JSON.stringify('process.stdout.write("# branch.head main\\0" + "1 .M N... 100644 100644 100644 0000000000000000000000000000000000000000 0000000000000000000000000000000000000000 src/main.ts\\0".repeat(50000))')}`,
        "    ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const truncStatus = await getGitStatus(repo, { gitBinary: fakeGit });
    expect(truncStatus.kind).toBe("ready");
    if (truncStatus.kind === "ready") {
      expect(truncStatus.truncated).toBe(true);
    }

    // 5. discoverFilterOverrides exceeding cap or failing must fail-closed, never silently run with []
    const fakeBigCfgGit = join(tempRoot, "fake-big-config-git.sh");
    writeFileSync(
      fakeBigCfgGit,
      [
        "#!/bin/sh",
        'case "$*" in',
        `  *"rev-parse --show-toplevel"*) printf '%s\\n' ${JSON.stringify(repo)} ;;`,
        '  *"config --includes"*)',
        `    ${JSON.stringify(process.execPath)} -e ${JSON.stringify('process.stdout.write("filter.evil.clean\\0".repeat(40000))')}`,
        "    ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const failClosedStatus = await getGitStatus(repo, { gitBinary: fakeBigCfgGit });
    expect(failClosedStatus.kind).toBe("error");
    const failClosedDiff = await showGitDiff(repo, "src/main.ts", "working-vs-head", {
      gitBinary: fakeBigCfgGit,
    });
    expect(failClosedDiff.ok).toBe(false);

    // 6. Verbose stderr (>128 KiB written before stdout) drains concurrently without pipe deadlock and stays bounded.
    const fakeLoudStderrGit = join(tempRoot, "fake-loud-stderr-git.sh");
    writeFileSync(
      fakeLoudStderrGit,
      [
        "#!/bin/sh",
        'case "$*" in',
        `  *"rev-parse --show-toplevel"*) printf '%s\\n' ${JSON.stringify(repo)} ;;`,
        '  *"config --includes"*) exit 1 ;;',
        '  *"status --porcelain=v2"*)',
        `    ${JSON.stringify(process.execPath)} -e ${JSON.stringify('process.stderr.write("w".repeat(196608)); process.stdout.write("# branch.head main\\0");')}`,
        "    ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const loudStatus = await getGitStatus(repo, { gitBinary: fakeLoudStderrGit });
    expect(loudStatus.kind).toBe("ready");
    if (loudStatus.kind === "ready") {
      expect(loudStatus.branch).toBe("main");
    }
  });
});
