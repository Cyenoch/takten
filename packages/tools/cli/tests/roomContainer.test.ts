import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadAuthoring,
  ROOM_CONTAINER_BASE_IMAGE,
  ROOM_CONTAINER_TEMPLATES,
  savedBuildInputs,
} from "@takten/build";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { joinWorld, replicationPlugin } from "@takten/net";
import { testSocketTransport } from "@takten/server/testing";
import { loadProject, sha256Hex } from "@takten/tools-host";

import {
  cliIn,
  configure,
  connectAgent,
  createLamp,
  finish,
  openTestTools,
  PIPES,
  SCENE,
} from "./testbed";

setDefaultTimeout(120_000);

const HAS_DOCKER =
  Bun.which("docker") !== null &&
  Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
    stdout: "pipe",
    stderr: "pipe",
  }).exitCode === 0;

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-cli-room-container-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, succeed, newProject } = cliIn(() => temp);

function runCliWithEnv(args: readonly string[], extraEnv: Record<string, string>) {
  return finish(
    Bun.spawn([join(import.meta.dir, "../src/main.ts"), ...args], {
      cwd: temp,
      env: { ...process.env, ...extraEnv },
      ...PIPES,
    }),
  );
}

async function waitForHttp(
  url: string,
  expectedStatus: number,
  timeoutMs = 15_000,
): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_500) });
      if (res.status === expectedStatus) return res;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error;
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${url} -> ${expectedStatus} (last: ${String(lastError)})`);
}

describe("CLI and MCP room container export", () => {
  test("CLI and MCP export the exact same saved revision while the editor holds unsaved changes, without Docker", async () => {
    const project = join(temp, "starter-parity");
    await succeed("new", project, "--template", "fullstack-rpc");

    const tools = await openTestTools(project);
    const live = await tools.serveLive({ port: 0, authoring: await loadAuthoring(tools.project) });
    const { client, call, json } = await connectAgent(project);

    try {
      // Advertise build_room_container with explicit input & output schemas and no arbitrary path/registry/env params.
      const listed = await client.listTools();
      const rcTool = listed.tools.find((t) => t.name === "build_room_container");
      expect(rcTool).toBeDefined();
      expect(rcTool?.description).toContain('target "server"');
      expect(rcTool?.description).toContain("AOT");
      const inputProps = Object.keys(
        (rcTool?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {},
      ).sort();
      expect(inputProps).toEqual(["expectedRevision", "source"]);
      expect(rcTool?.outputSchema?.required).toEqual(
        expect.arrayContaining([
          "source",
          "revision",
          "target",
          "context",
          "buildId",
          "script",
          "migrations",
          "files",
          "bytes",
          "roomContainer",
        ]),
      );

      // Make an unsaved edit inside the live Editor session; disk remains on saved revision.
      const editResult = await call("edit", { commands: [createLamp("unsaved_editor_lamp")] });
      expect(editResult.failed).toBe(false);
      const liveScene = await json("read", { file: SCENE });
      expect(Object.keys(liveScene.entities)).toContain("unsaved_editor_lamp");

      const savedProject = await loadProject(project);
      const savedReceipt = savedBuildInputs(savedProject).receipt;

      // Export via CLI with Docker explicitly unreachable -> succeeds and reports export only.
      const cliJsonRun = await runCliWithEnv(
        [
          "build",
          project,
          "--target",
          "server",
          "--room-container",
          "--expected-revision",
          savedReceipt.revision,
          "--json",
        ],
        { DOCKER_HOST: "unix:///nonexistent/takten-no-docker.sock" },
      );
      expect(cliJsonRun.code, cliJsonRun.stderr + cliJsonRun.stdout).toBe(0);
      const cliPayload = JSON.parse(cliJsonRun.stdout);
      expect(cliPayload.ok).toBe(true);
      expect(cliPayload.result).toMatchObject({
        ...savedReceipt,
        target: "server",
        context: "dist/server",
        script: "server.js",
        migrations: 0,
        roomContainer: {
          dockerfile: "Dockerfile",
          ignore: ".dockerignore",
          environment: "ROOM_RUNTIME.md",
          compose: "compose.room.yaml",
          baseImage: ROOM_CONTAINER_BASE_IMAGE,
          qualification: "exported",
        },
      });
      expect(cliPayload.result.files).toBe(cliPayload.result.roomContainer.runtimeFileCount + 5);

      // Human-readable plain text output identifies revision, buildId, context, templates, base image, and exported status.
      const cliTextRun = await runCliWithEnv(
        ["build", project, "--target", "server", "--room-container"],
        { DOCKER_HOST: "unix:///nonexistent/takten-no-docker.sock" },
      );
      expect(cliTextRun.code, cliTextRun.stderr).toBe(0);
      expect(cliTextRun.stdout).toContain("room-container, exported");
      expect(cliTextRun.stdout).toContain(`revision ${savedReceipt.revision}`);
      expect(cliTextRun.stdout).toContain(`buildId ${cliPayload.result.buildId}`);
      expect(cliTextRun.stdout).toContain("context dist/server");
      expect(cliTextRun.stdout).toContain(
        "Dockerfile, .dockerignore, ROOM_RUNTIME.md, compose.room.yaml",
      );
      expect(cliTextRun.stdout).toContain(ROOM_CONTAINER_BASE_IMAGE);

      // Export via MCP build_room_container against the same saved revision -> exact parity!
      const mcpResult = await client.callTool({
        name: "build_room_container",
        arguments: { source: "disk", expectedRevision: savedReceipt.revision },
      });
      expect(mcpResult.isError).not.toBe(true);
      expect(mcpResult.structuredContent).toEqual(cliPayload.result);

      // Verify managed dist/server has all documented files and excludes unsaved editor edits.
      const outFiles = (await readdir(join(project, "dist/server"))).sort();
      expect(outFiles).toEqual(
        [
          ".dockerignore",
          "Dockerfile",
          "ROOM_RUNTIME.md",
          "compose.room.yaml",
          "server.js",
          "server.json",
        ].sort(),
      );
      expect(await Bun.file(join(project, "dist/server/server.js")).text()).not.toContain(
        "unsaved_editor_lamp",
      );
      expect(await Bun.file(join(project, SCENE)).text()).not.toContain("unsaved_editor_lamp");
    } finally {
      await client.close();
      await live.stop();
      await tools.dispose();
    }
  });

  test("refuses invalid selections across CLI and MCP and preserves previous output", async () => {
    const project = join(temp, "invalid-selections");
    await succeed("new", project, "--template", "fullstack-rpc");
    await succeed("build", project, "--target", "server", "--room-container");
    const prevManifest = await Bun.file(join(project, "dist/server/server.json")).text();

    // 1. CLI --room-container + --aot -> exit 2.
    const aotConflict = await engine(
      "build",
      project,
      "--target",
      "server",
      "--room-container",
      "--aot",
    );
    expect(aotConflict.code).toBe(2);
    expect(aotConflict.stderr).toContain("--room-container cannot be combined with --aot");

    // 2. CLI --room-container with every non-server target -> exit 2.
    for (const badTarget of [
      "web",
      "wechat",
      "douyin",
      "native",
      "cloudflare",
      "api",
      "game-server",
    ] as const) {
      const res = await engine("build", project, "--target", badTarget, "--room-container");
      expect(res.code, `target ${badTarget}`).toBe(2);
      expect(res.stderr).toContain('--room-container is only valid for target "server"');
    }

    // 3. CLI --source session -> exit 2.
    const sessionRes = await engine(
      "build",
      project,
      "--target",
      "server",
      "--room-container",
      "--source",
      "session",
    );
    expect(sessionRes.code).toBe(2);

    // 4. CLI stale expected revision -> exit 1, preserves previous publication.
    const staleRes = await engine(
      "build",
      project,
      "--target",
      "server",
      "--room-container",
      "--expected-revision",
      "0".repeat(64),
      "--json",
    );
    expect(staleRes.code).toBe(1);
    expect(staleRes.stdout).toContain("stale disk revision");

    // 5. CLI --out respects existing output ownership checks.
    const unownedOut = await engine(
      "build",
      project,
      "--target",
      "server",
      "--room-container",
      "--out",
      project,
    );
    expect(unownedOut.code).toBe(1);
    expect(unownedOut.stderr).toContain(`refusing to replace ${project}`);

    // 6. MCP schema rejects session source and arbitrary excess parameters (out/aot/registry/env).
    const { client, call } = await connectAgent(project);
    try {
      const mcpSession = await call("build_room_container", { source: "session" });
      expect(mcpSession.failed).toBe(true);

      const mcpOut = await call("build_room_container", { out: "/tmp/arbitrary" });
      expect(mcpOut.failed).toBe(true);

      const mcpAot = await call("build_room_container", { aot: true });
      expect(mcpAot.failed).toBe(true);

      const mcpStale = await call("build_room_container", { expectedRevision: "0".repeat(64) });
      expect(mcpStale.failed).toBe(true);
      expect(mcpStale.text).toContain("stale disk revision");
    } finally {
      await client.close();
    }

    // Previous publication stayed intact across all rejected attempts.
    expect(await Bun.file(join(project, "dist/server/server.json")).text()).toBe(prevManifest);

    // 7. Project without server config -> fails cleanly in both CLI and MCP.
    const noServer = await newProject("no-server-config");
    const cliNoServer = await engine(
      "build",
      noServer,
      "--target",
      "server",
      "--room-container",
      "--json",
    );
    expect(cliNoServer.code).toBe(1);
    expect(JSON.parse(cliNoServer.stdout).problems[0].message).toContain('must configure "server"');

    const mcpNoServerAgent = await connectAgent(noServer);
    try {
      const mcpNoServer = await mcpNoServerAgent.call("build_room_container", {});
      expect(mcpNoServer.failed).toBe(true);
      expect(JSON.parse(mcpNoServer.text).problems[0].message).toContain('must configure "server"');
    } finally {
      await mcpNoServerAgent.client.close();
    }
  });

  test("ordinary server and AOT builds without opting in emit no container templates", async () => {
    const project = join(temp, "opt-in-only");
    await succeed("new", project, "--template", "fullstack-rpc");

    const ordOut = JSON.parse(await succeed("build", project, "--target", "server", "--json"));
    expect(ordOut.result.roomContainer).toBeUndefined();
    expect(ordOut.result.aot).toBeUndefined();
    const ordFiles = (await readdir(join(project, "dist/server"))).sort();
    expect(ordFiles).toEqual(["server.js", "server.json"]);

    const aotOut = JSON.parse(
      await succeed("build", project, "--target", "server", "--aot", "--json"),
    );
    expect(aotOut.result.aot).toBe(true);
    expect(aotOut.result.roomContainer).toBeUndefined();
    const executable = process.platform === "win32" ? "server.exe" : "server";
    const aotFiles = (await readdir(join(project, "dist/server"))).sort();
    expect(aotFiles).toEqual([executable, "server.json"].sort());
    for (const tpl of Object.values(ROOM_CONTAINER_TEMPLATES)) {
      expect(aotFiles).not.toContain(tpl);
    }
  });

  test("diagnoses a missing solver dependency identically in CLI JSON and MCP with zero secret exposure", async () => {
    const project = await newProject("missing-solver");
    await configure(project, { server: { entry: "src/server/main.ts" } });
    await Bun.write(
      join(project, "src/server/main.ts"),
      `import solver from "./missing-solver.wasm";
console.log(solver);
`,
    );

    const secretSentinel = "super-secret-ticket-value-never-log-9f8e7d6c5b4a3210";
    const cli = await runCliWithEnv(
      ["build", project, "--target", "server", "--room-container", "--json"],
      { TICKET_SECRET: secretSentinel },
    );
    expect(cli.code).toBe(1);
    const cliJson = JSON.parse(cli.stdout);
    expect(cliJson.ok).toBe(false);
    expect(cliJson.result).toBeUndefined();
    expect(cliJson.problems[0]).toMatchObject({ target: "server" });
    expect(cli.stdout + cli.stderr).toContain("missing-solver.wasm");
    expect(cli.stdout + cli.stderr).not.toContain(secretSentinel);

    const { client, call } = await connectAgent(project);
    try {
      const mcp = await call("build_room_container", {});
      expect(mcp.failed).toBe(true);
      const mcpJson = JSON.parse(mcp.text);
      expect(mcpJson.ok).toBe(false);
      expect(mcpJson.result).toBeUndefined();
      expect(mcpJson.problems[0]).toMatchObject({ target: "server" });
      expect(mcp.text).toContain("missing-solver.wasm");
      expect(mcp.text).not.toContain(secretSentinel);
    } finally {
      await client.close();
    }
  });

  test("rejects dynamic import, require, import.meta.require, and unresolved new URL(..., import.meta.url) via CLI while preserving previous output", async () => {
    const project = await newProject("dynamic-closure-reject");
    await configure(project, { server: { entry: "src/server/main.ts" } });
    await Bun.write(join(project, "src/server/main.ts"), 'console.log("safe-v1");\n');

    await succeed("build", project, "--target", "server", "--room-container");
    const prevManifest = await Bun.file(join(project, "dist/server/server.json")).text();
    const prevScript = await Bun.file(join(project, "dist/server/server.js")).text();

    const cases = [
      {
        name: "dynamic-import",
        code: `const target = process.env.MOD ?? "./missing.js";\nexport const loaded = import(target);\n`,
        pattern: /dynamic import/,
      },
      {
        name: "dynamic-require",
        code: `const target = process.env.MOD ?? "./missing.js";\nexport const loaded = require(target);\n`,
        pattern: /dynamic require/,
      },
      {
        name: "dynamic-meta-require",
        code: `const target = process.env.MOD ?? "./missing.js";\nexport const loaded = import.meta.require(target);\n`,
        pattern: /dynamic import\.meta\.require/,
      },
      {
        name: "unresolved-file-url",
        code: `export const bytes = Bun.file(new URL("./level.bin", import.meta.url));\n`,
        pattern: /runtime file URL "\.\/level\.bin"/,
      },
      {
        name: "chained-create-require",
        code: `import { createRequire } from "node:module";\nexport const loaded = createRequire(import.meta.url)("./absent.cjs");\n`,
        pattern: /runtime createRequire "\.\/absent\.cjs"/,
      },
      {
        name: "renamed-create-require",
        code: `import { createRequire as make } from "node:module";\nconst load = make(import.meta.url);\nexport const loaded = load("./absent.cjs");\n`,
        pattern: /runtime require "\.\/absent\.cjs"/,
      },
      {
        name: "namespace-create-require",
        code: `import * as m from "node:module";\nexport const loaded = m.createRequire(import.meta.url)("./absent.cjs");\n`,
        pattern: /runtime createRequire "\.\/absent\.cjs"/,
      },
      {
        name: "await-import-node-module-create-require",
        code: `const m = await import("node:module");\nconst req = m.createRequire(import.meta.url);\nexport const loaded = req("./absent.cjs");\n`,
        pattern: /runtime require "\.\/absent\.cjs"/,
      },
      {
        name: "direct-require-node-module-create-require",
        code: `const req = require("node:module").createRequire(import.meta.url);\nexport const loaded = req("./absent.cjs");\n`,
        pattern: /runtime require "\.\/absent\.cjs"/,
      },
      {
        name: "chained-require-module-create-require",
        code: `export const loaded = require("module").createRequire(import.meta.url)("./absent.cjs");\n`,
        pattern: /runtime createRequire "\.\/absent\.cjs"/,
      },
    ] as const;

    for (const c of cases) {
      await Bun.write(join(project, "src/server/main.ts"), c.code);
      const res = await engine(
        "build",
        project,
        "--target",
        "server",
        "--room-container",
        "--json",
      );
      expect(res.code, c.name).toBe(1);
      const payload = JSON.parse(res.stdout);
      expect(payload.ok, c.name).toBe(false);
      expect(payload.result, c.name).toBeUndefined();
      expect(payload.problems[0], c.name).toMatchObject({
        code: "room-container",
        target: "server",
        file: "src/server/main.ts",
      });
      expect(payload.problems[0].message, c.name).toMatch(c.pattern);
      // Previous valid dist/server must remain completely intact!
      expect(await Bun.file(join(project, "dist/server/server.json")).text()).toBe(prevManifest);
      expect(await Bun.file(join(project, "dist/server/server.js")).text()).toBe(prevScript);
    }
  });
});

describe.if(HAS_DOCKER)("Docker image qualification (real container daemon)", () => {
  // High-entropy, non-periodic 64-byte hex secret for runtime validation tests.
  const SECRET = "7c91f4a83d2e6b05c8194e72a306fd5b18e4a9c27350fb6d29c8174e6a03d5f9";

  test("starter image: validates compose, enforces .dockerignore, rejects missing secret, passes PORT-aware healthcheck, and exits cleanly on SIGTERM", async () => {
    const project = join(temp, "docker-starter");
    await succeed("new", project, "--template", "fullstack-rpc");
    await succeed("build", project, "--target", "server", "--room-container");

    // Copy ONLY the exported context to an isolated directory outside the project workspace.
    const isolatedCtx = join(temp, "isolated-starter-ctx");
    await cp(join(project, "dist/server"), isolatedCtx, { recursive: true });

    // Starter docs and Compose must only declare env vars actually consumed by the starter entry.
    const starterDoc = await Bun.file(join(isolatedCtx, "ROOM_RUNTIME.md")).text();
    const starterComposeRaw = await Bun.file(join(isolatedCtx, "compose.room.yaml")).text();
    expect(starterDoc).toContain("`TICKET_SECRET`");
    expect(starterDoc).not.toContain("`MAX_ROOMS`");
    expect(starterDoc).not.toContain("`DRAIN_TIMEOUT_MS`");
    expect(starterDoc).not.toContain("`DATABASE_URL`");
    expect(starterDoc).not.toContain("`WECHAT_APP_ID`");
    expect(starterComposeRaw).not.toContain("MAX_ROOMS:");
    expect(starterComposeRaw).not.toContain("DRAIN_TIMEOUT_MS:");
    expect(starterComposeRaw).not.toContain("${port}");

    // Validate compose.room.yaml with test env and nondefault port via real `docker compose config --format json`.
    const composeCheck = Bun.spawnSync(
      [
        "docker",
        "compose",
        "-f",
        join(isolatedCtx, "compose.room.yaml"),
        "config",
        "--format",
        "json",
      ],
      {
        cwd: isolatedCtx,
        env: { ...process.env, TICKET_SECRET: SECRET, PORT: "4123" },
        ...PIPES,
      },
    );
    expect(composeCheck.exitCode, composeCheck.stderr.toString()).toBe(0);
    expect(composeCheck.stderr.toString()).not.toContain("variable is not set");
    const renderedCompose = composeCheck.stdout.toString();
    const parsedCompose = JSON.parse(renderedCompose) as {
      services: {
        "room-server": {
          stop_signal: string;
          stop_grace_period: string;
          ports: Array<{ published: string; target: number }>;
          healthcheck: { test: string[] };
        };
      };
    };
    const svc = parsedCompose.services["room-server"];
    expect(svc.stop_signal).toBe("SIGTERM");
    expect(svc.stop_grace_period).toBe("4m0s");
    expect(svc.ports[0]).toMatchObject({ published: "4123", target: 4123 });
    expect(svc.healthcheck.test[0]).toBe("CMD");
    expect(svc.healthcheck.test.join(" ")).toContain("'http://127.0.0.1:' + port + '/healthz'");
    expect(svc.healthcheck.test.join(" ")).not.toContain("127.0.0.1:/healthz");
    expect(renderedCompose).not.toMatch(/traefik|coolify|edgeone/i);

    // Plant forbidden files inside the context directory to verify deny-by-default .dockerignore.
    await Bun.write(join(isolatedCtx, ".env"), "TICKET_SECRET=leaked-from-context\n");
    await Bun.write(join(isolatedCtx, "private.key"), "-----BEGIN PRIVATE KEY-----\n");
    await Bun.write(join(isolatedCtx, "debug.log"), "sensitive log\n");
    await Bun.write(join(isolatedCtx, "node_modules/evil/index.js"), "export default 1;\n");
    await Bun.write(join(isolatedCtx, "src/secret.ts"), "export const secret = 1;\n");
    await Bun.write(join(isolatedCtx, "project.private.config.json"), '{"private":true}\n');

    const imageTag = `takten-room-starter-test:${Date.now()}`;
    const containerName = `takten-starter-run-${Date.now()}`;
    try {
      const buildRes = Bun.spawnSync(["docker", "build", "-t", imageTag, isolatedCtx], PIPES);
      expect(buildRes.exitCode, buildRes.stderr.toString()).toBe(0);

      // Inspect image user, Bun version, architecture, and exact /app contents (zero leaked files).
      const inspectFiles = Bun.spawnSync(
        [
          "docker",
          "run",
          "--rm",
          "--network",
          "none",
          "--entrypoint",
          "sh",
          imageTag,
          "-c",
          "id -u; id -un; bun --version; uname -m; ls -A /app | sort",
        ],
        PIPES,
      );
      expect(inspectFiles.exitCode, inspectFiles.stderr.toString()).toBe(0);
      const inspectLines = inspectFiles.stdout.toString().trim().split("\n");
      expect(Number(inspectLines[0])).toBeGreaterThan(0); // non-root UID (1000)
      expect(inspectLines[1]).toBe("bun");
      expect(inspectLines[2]).toBe("1.5.0");
      expect(["x86_64", "aarch64"]).toContain(inspectLines[3]!);
      expect(inspectLines.slice(4)).toEqual(["server.js", "server.json"]);

      // Inspect docker history to confirm zero secret values or workspace copies.
      const historyRes = Bun.spawnSync(["docker", "history", "--no-trunc", imageTag], PIPES);
      expect(historyRes.exitCode).toBe(0);
      const history = historyRes.stdout.toString();
      expect(history).not.toContain("leaked-from-context");
      expect(history).not.toContain(SECRET);
      expect(history).not.toContain("bun install");

      // Missing required credential fails before admission without leaking secrets.
      const missingCred = Bun.spawnSync(
        ["docker", "run", "--rm", "--network", "none", imageTag],
        PIPES,
      );
      expect(missingCred.exitCode).not.toBe(0);
      expect(missingCred.stderr.toString()).toContain("TICKET_SECRET");

      // Run starter on nondefault port with valid TICKET_SECRET, test HTTP + healthcheck + SIGTERM.
      const hostPort = 14123;
      const runStart = Bun.spawnSync(
        [
          "docker",
          "run",
          "-d",
          "--name",
          containerName,
          "-p",
          `127.0.0.1:${hostPort}:4123`,
          "-e",
          "PORT=4123",
          "-e",
          `TICKET_SECRET=${SECRET}`,
          imageTag,
        ],
        PIPES,
      );
      expect(runStart.exitCode, runStart.stderr.toString()).toBe(0);

      const healthz = await waitForHttp(`http://127.0.0.1:${hostPort}/healthz`, 200);
      expect(await healthz.json()).toEqual({ ok: true });
      const readyz = await waitForHttp(`http://127.0.0.1:${hostPort}/readyz`, 200);
      expect(await readyz.json()).toEqual({ ready: true });
      const ping = await fetch(`http://127.0.0.1:${hostPort}/api/ping`);
      expect(ping.status).toBe(200);

      // Run BOTH the Dockerfile HEALTHCHECK CMD and the Compose-resolved healthcheck CMD against nondefault PORT=4123!
      const hcCmdJson = Bun.spawnSync(
        ["docker", "inspect", "--format", "{{json .Config.Healthcheck.Test}}", imageTag],
        PIPES,
      )
        .stdout.toString()
        .trim();
      const hcTest = JSON.parse(hcCmdJson) as string[];
      expect(hcTest[0]).toBe("CMD");
      const hcExec = Bun.spawnSync(["docker", "exec", containerName, ...hcTest.slice(1)], PIPES);
      expect(hcExec.exitCode, hcExec.stderr.toString()).toBe(0);

      const composeHcExec = Bun.spawnSync(
        ["docker", "exec", containerName, ...svc.healthcheck.test.slice(1)],
        PIPES,
      );
      expect(composeHcExec.exitCode, composeHcExec.stderr.toString()).toBe(0);

      // Deliver SIGTERM and verify clean exit code 0.
      const stopRes = Bun.spawnSync(["docker", "stop", "-t", "10", containerName], PIPES);
      expect(stopRes.exitCode, stopRes.stderr.toString()).toBe(0);
      const exitCode = Number(
        Bun.spawnSync(
          ["docker", "inspect", "--format", "{{.State.ExitCode}}", containerName],
          PIPES,
        )
          .stdout.toString()
          .trim(),
      );
      expect(exitCode).toBe(0);
    } finally {
      Bun.spawnSync(["docker", "rm", "-f", containerName], PIPES);
      Bun.spawnSync(["docker", "rmi", "-f", imageTag], PIPES);
    }
  });

  test("spatial room server image: cold Rapier3D + nav3D + SQLite room, WS admission, step parity, bad mount failure, SIGTERM drain, restart recovery, and settlement timeout", async () => {
    const project = await newProject("docker-spatial-room");
    await configure(project, {
      server: {
        entry: "src/server/main.ts",
        migrationsDir: "db/migrations",
        apiPrefix: "/api",
        wsPrefix: "/rooms",
      },
    });
    await Bun.write(
      join(project, "db/migrations/0001_results.sql"),
      "CREATE TABLE IF NOT EXISTS match_results (room_id TEXT PRIMARY KEY, step_hash INTEGER NOT NULL, committed_steps INTEGER NOT NULL, nav_count INTEGER NOT NULL, reason TEXT NOT NULL);\n",
    );
    await Bun.write(
      join(project, "src/authoring.ts"),
      `import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({
  names: { physics3d: ["world"] },
}).use(transform, physics3dAuthoring());
export const navigation3D = [
  {
    name: "arena",
    scene: "scenes/main.scene",
    profile: { radius: 0.25, height: 1.6, climb: 0.3, slope: 40, cellSize: 0.25, cellHeight: 0.1 },
  },
];
`,
    );
    await Bun.write(
      join(project, "scenes/main.scene"),
      JSON.stringify({
        entities: {
          floor: {
            Transform3D: { x: 0, y: -0.25, z: 0 },
            RigidBody3D: { type: "fixed" },
            Collider3D: { hx: 6, hy: 0.25, hz: 6 },
          },
          crate: {
            Transform3D: { x: 0, y: 2, z: 0 },
            RigidBody3D: { type: "dynamic" },
            Velocity3D: {},
            Collider3D: { hx: 0.5, hy: 0.5, hz: 0.5, density: 1 },
          },
        },
      }),
    );

    const clientOrigin = "https://game.example.org";
    // Real bundled room server with SQLite persistence, migrations, Rapier3D WASM + scene colliders +
    // baked nav3D running INSIDE the authoritative room's buildApp, authenticated WS room admission,
    // SIGTERM drain, and configurable settlement timeout test hook.
    await Bun.write(
      join(project, "src/server/main.ts"),
      `import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import { documents, names, navigation3D } from "@project/documents";
import { migrations } from "@project/migrations.gen";
import { createApp, type Plugin } from "@takten/core";
import { NavAgent3D, navigation3DPlugin, setDestination3D } from "@takten/navigation/spatial";
import { replicationPlugin } from "@takten/net";
import { Collider3D, physics3dPlugin, RigidBody3D, Velocity3D } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { loadScene, scenesPlugin, spawnScene } from "@takten/scene/runtime";
import { createBundledServer, type BundledServer } from "@takten/server";
import { addTransform3D, Transform3D, transformPlugin } from "@takten/transform";
import { Effect, Redacted } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

const secret = (process.env.TICKET_SECRET ?? "").trim();
if (secret.length < 32) {
  console.error("[server] missing or short TICKET_SECRET (minimum 32 bytes required)");
  process.exit(1);
}

const rawDbUrl = (process.env.DATABASE_URL ?? "sqlite:///data/room.db").trim();
const dbPath = rawDbUrl.startsWith("sqlite://") ? rawDbUrl.slice("sqlite://".length) : rawDbUrl;

let db: Database;
try {
  db = new Database(dbPath, { create: true, readwrite: true });
  for (const m of migrations) {
    const sqlText = typeof m.sql === "string" ? m.sql : m.sql.sqlite;
    db.exec(sqlText);
  }
  // Verify the mount is actually writable before publishing readiness.
  db.exec("CREATE TABLE IF NOT EXISTS _startup_probe (id INTEGER PRIMARY KEY); DELETE FROM _startup_probe;");
} catch (cause) {
  console.error(\`[server] database path "\${dbPath}" is not writable: \${cause instanceof Error ? cause.message : String(cause)}\`);
  process.exit(1);
}

const navKeys = Object.keys(navigation3D);
const arenaNav = navigation3D.arena;
if (!arenaNav) throw new Error("[server] missing baked arena navigation3D asset");
const mainSceneDoc = documents["scenes/main.scene"];
if (!mainSceneDoc) throw new Error("[server] missing compiled scenes/main.scene document");
const readArtifact = (path: string) => Bun.file(resolve(import.meta.dir, path)).bytes();

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.HOST ?? "0.0.0.0";
const drainTimeoutMs = Number(process.env.DRAIN_TIMEOUT_MS ?? "210000");
const settleTimeoutMs = Number(process.env.SETTLE_TIMEOUT_MS ?? "5000");
const slowSettle = process.env.SIMULATE_SLOW_SETTLE === "1";

interface RoomStepSnapshot {
  readonly step: number;
  readonly stateHash: number;
  readonly crateY: number;
  readonly sceneEntities: number;
  readonly navStatus: string;
  readonly navDigest: string;
  readonly migrations: number;
}

interface RoomTelemetry {
  steps: number;
  step1: RoomStepSnapshot | null;
  latest: RoomStepSnapshot | null;
}

const roomTelemetry = new Map<string, RoomTelemetry>();
const sceneComponents = new Map<string, any>([
  [Transform3D.name, Transform3D],
  [RigidBody3D.name, RigidBody3D],
  [Collider3D.name, Collider3D],
  [Velocity3D.name, Velocity3D],
]);
const compiledMainScene = loadScene(mainSceneDoc, {
  components: sceneComponents,
  relations: new Map(),
  resolveAsset: () => 0,
  names,
});

function createSpatialRoomPlugin(roomId: string): Plugin {
  const telemetry: RoomTelemetry = { steps: 0, step1: null, latest: null };
  roomTelemetry.set(roomId, telemetry);
  return {
    name: "spatial-room-sim",
    requires: ["transform", "physics3d", "navigation3d"],
    build(b) {
      b.system("postUpdate", "spatial.telemetry", (app) => {
        const { world } = app;
        const spawned = spawnScene(world, compiledMainScene);
        const crateId = spawned.entities.get("crate");
        if (crateId === undefined) throw new Error("[server] missing crate entity in main.scene");

        const agentId = world.spawn();
        addTransform3D(world, agentId, { x: 0, y: 0.25, z: 0 });
        world.add(agentId, NavAgent3D, {
          drive: false,
          footOffset: 0.25,
          speed: 2,
          stopDistance: 0.1,
          turnRate: 0,
          horizon: 0.2,
        });
        setDestination3D(world, agentId, [2, 0.25, 0]);

        return () => {
          telemetry.steps += 1;
          const snap: RoomStepSnapshot = {
            step: telemetry.steps,
            stateHash: world.stateHash(),
            crateY: world.getField(crateId, Transform3D, "y"),
            sceneEntities: spawned.entities.size,
            navStatus: String(world.getField(agentId, NavAgent3D, "status")),
            navDigest: arenaNav.digest,
            migrations: migrations.length,
          };
          if (telemetry.steps === 1) telemetry.step1 = snap;
          telemetry.latest = snap;
        };
      });
    },
  };
}

let settleOutcome: { timedOut: boolean; reason?: string } = { timedOut: false };

const main = Effect.scoped(
  Effect.gen(function* () {
    let serverRef!: BundledServer;

    const apiLayer = HttpRouter.use((router) =>
      Effect.gen(function* () {
        yield* router.add("POST", "/api/rooms", () =>
          Effect.gen(function* () {
            const room = yield* serverRef.rooms.createRoom({
              ownerId: "p1",
              roomId: "match-1",
              seed: 42,
              maxPlayers: 2,
              autoStartAtPlayers: 2,
            });
            const t1 = yield* serverRef.rooms.issueJoinTicket({
              roomId: room.roomId,
              playerId: "p1",
            });
            const t2 = yield* serverRef.rooms.issueJoinTicket({
              roomId: room.roomId,
              playerId: "p2",
            });
            return HttpServerResponse.jsonUnsafe({
              roomId: room.roomId,
              tickets: { p1: t1.token, p2: t2.token },
            });
          }).pipe(
            Effect.catch((err) =>
              Effect.succeed(
                HttpServerResponse.jsonUnsafe(
                  { error: err instanceof Error ? err.message : String(err) },
                  { status: 503 },
                ),
              ),
            ),
          ),
        );
        yield* router.add("GET", "/api/rooms/:roomId/state", (req) =>
          Effect.sync(() => {
            const roomId = new URL(req.url, "http://localhost").pathname.split("/")[3] ?? "";
            const t = roomTelemetry.get(roomId);
            if (!t) {
              return HttpServerResponse.jsonUnsafe({ error: "room not found" }, { status: 404 });
            }
            return HttpServerResponse.jsonUnsafe({
              roomId,
              steps: t.steps,
              step1: t.step1,
              latest: t.latest,
            });
          }),
        );
        yield* router.add("GET", "/api/results", () =>
          Effect.sync(() => {
            const rows = db
              .query(
                "SELECT room_id, step_hash, committed_steps, nav_count, reason FROM match_results ORDER BY room_id",
              )
              .all();
            return HttpServerResponse.jsonUnsafe({ rows });
          }),
        );
      }),
    );

    const server = yield* createBundledServer({
      hostname,
      clientOrigin: ${JSON.stringify(clientOrigin)},
      port,
      apiLayer,
      rooms: {
        mode: "replication",
        ticketSecret: Redacted.make(secret),
        drainTimeoutMs,
        settleTimeoutMs,
        stepRate: 60,
        platformOptions: { readFile: readArtifact },
        buildApp: ({ roomId, seed, stepRate }) =>
          createApp({ seed, stepRate, deterministic: false, rollback: false })
            .use(scenesPlugin)
            .use(transformPlugin)
            .use(physics3dPlugin({ backend: rapierPhysics3d(), settings: { gravityY: -9.81 } }))
            .use(
              navigation3DPlugin(arenaNav, {
                capacity: 8,
                starts: 4,
                expansions: 16,
                frontier: 128,
              }),
            )
            .use(
              replicationPlugin({
                version: "spatial-room-1",
                components: [],
                messages: [],
              }),
            )
            .use(createSpatialRoomPlugin(roomId)),
        onDrainSnapshot: ({ roomId, app, reason }) =>
          Effect.promise(async () => {
            if (slowSettle) {
              // Deliberately exceed settleTimeoutMs to verify bounded timeout enforcement.
              await Bun.sleep(settleTimeoutMs * 5);
            }
            const t = roomTelemetry.get(roomId);
            if (!t?.latest || t.steps < 1) {
              throw new Error(\`room \${roomId} never committed a simulation step before settle\`);
            }
            const drainedHash = app.world.stateHash();
            db.query(
              "INSERT OR REPLACE INTO match_results (room_id, step_hash, committed_steps, nav_count, reason) VALUES (?, ?, ?, ?, ?)",
            ).run(roomId, drainedHash, t.steps, navKeys.length, reason);
            console.log(
              \`[server] settled \${JSON.stringify({ roomId, step: t.steps, stateHash: drainedHash, reason })}\`,
            );
          }),
      },
    });
    serverRef = server;

    // Wait for SIGTERM/SIGINT, drain cleanly, and inspect room close states for settlement timeouts.
    yield* Effect.callback<void>((resume) => {
      const onSignal = () => {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
        resume(Effect.void);
      };
      process.on("SIGTERM", onSignal);
      process.on("SIGINT", onSignal);
      return Effect.sync(() => {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
      });
    });

    const activeIds = server.rooms.listRooms().map((r) => r.roomId);
    yield* server.drain("server_drain");
    for (const id of activeIds) {
      const st = server.rooms.getRoomState(id);
      if (st?.phase === "closed" && (st.closeReason === "settle_timeout" || st.closeReason === "settle_failed")) {
        settleOutcome = { timedOut: true, reason: st.closeReason };
      }
    }
  }),
);

await Effect.runPromise(main);
db.close();
if (settleOutcome.timedOut) {
  console.error(\`[server] settlement failed: \${settleOutcome.reason}\`);
  process.exit(2);
}
process.exit(0);
`,
    );

    const openRoomWs = async (basePort: number, roomId: string, token: string) => {
      const app = buildTestApp(
        createApp({ stepRate: 60 }).use(
          replicationPlugin({ version: "spatial-room-1", components: [] }),
        ),
      );
      // With lib.dom enabled, Bun's global declaration omits the options overload.
      const BunWebSocket = WebSocket as typeof WebSocket & {
        new (url: string, options: Bun.WebSocketOptions): WebSocket;
      };
      const ws = new BunWebSocket(`ws://127.0.0.1:${basePort}/rooms/${roomId}/ws`, {
        protocols: ["takten.v1", `ticket.${token}`],
        headers: { Origin: clientOrigin },
      });
      const session = joinWorld(app, {
        clock: performance,
        transport: testSocketTransport(ws),
        roomId,
      });
      await new Promise<void>((resolve, reject) => {
        session.onEvent((event) => {
          if (event.type === "start") resolve();
          if (event.type === "lost") reject(new Error(event.reason));
        });
        ws.addEventListener("error", reject, { once: true });
      });
      return session;
    };

    interface Step1Snapshot {
      readonly step: number;
      readonly stateHash: number;
      readonly crateY: number;
      readonly sceneEntities: number;
      readonly navStatus: string;
      readonly navDigest: string;
      readonly migrations: number;
    }

    const waitForCommittedStep1 = async (
      basePort: number,
      roomId: string,
    ): Promise<Step1Snapshot> => {
      const deadline = Date.now() + 10_000;
      let last: unknown;
      while (Date.now() < deadline) {
        const res = await fetch(`http://127.0.0.1:${basePort}/api/rooms/${roomId}/state`);
        if (res.status === 200) {
          const data = (await res.json()) as { steps: number; step1: Step1Snapshot | null };
          last = data;
          if (data.steps >= 1 && data.step1 !== null) return data.step1;
        }
        await Bun.sleep(50);
      }
      throw new Error(`Room ${roomId} never committed step 1 (last: ${JSON.stringify(last)})`);
    };

    const waitForCommittedSteps = async (
      basePort: number,
      roomId: string,
      minSteps: number,
    ): Promise<Step1Snapshot> => {
      const deadline = Date.now() + 10_000;
      let last: unknown;
      while (Date.now() < deadline) {
        const res = await fetch(`http://127.0.0.1:${basePort}/api/rooms/${roomId}/state`);
        if (res.status === 200) {
          const data = (await res.json()) as { steps: number; latest: Step1Snapshot | null };
          last = data;
          if (data.steps >= minSteps && data.latest !== null) return data.latest;
        }
        await Bun.sleep(50);
      }
      throw new Error(
        `Room ${roomId} never reached ${minSteps} committed steps (last: ${JSON.stringify(last)})`,
      );
    };

    // 1. Build both ordinary server and room container context.
    const ordinaryOut = join(project, "dist/ordinary");
    await succeed("build", project, "--target", "server", "--out", ordinaryOut);
    await succeed("build", project, "--target", "server", "--room-container");

    // Start the ordinary bundle outside Docker, admit 2 real WS clients, and record its real live room step-1 state!
    const ordinaryPort = 14254;
    const ordinaryDb = join(temp, "ordinary-parity.db");
    const ordinaryProc = Bun.spawn([process.execPath, join(ordinaryOut, "server.js")], {
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(ordinaryPort),
        TICKET_SECRET: SECRET,
        DATABASE_URL: `sqlite://${ordinaryDb}`,
      },
      ...PIPES,
    });
    let ordinaryStep1: Step1Snapshot;
    try {
      await waitForHttp(`http://127.0.0.1:${ordinaryPort}/readyz`, 200);
      const ordCreate = await fetch(`http://127.0.0.1:${ordinaryPort}/api/rooms`, {
        method: "POST",
      });
      const ordCreateText = await ordCreate.text();
      expect(ordCreate.status, ordCreateText).toBe(200);
      const ordRoom = JSON.parse(ordCreateText) as {
        roomId: string;
        tickets: { p1: string; p2: string };
      };
      const ordWs1 = await openRoomWs(ordinaryPort, ordRoom.roomId, ordRoom.tickets.p1);
      const ordWs2 = await openRoomWs(ordinaryPort, ordRoom.roomId, ordRoom.tickets.p2);
      ordinaryStep1 = await waitForCommittedStep1(ordinaryPort, ordRoom.roomId);
      ordWs1.close();
      ordWs2.close();
      ordinaryProc.kill("SIGTERM");
      expect(await ordinaryProc.exited).toBe(0);
    } finally {
      ordinaryProc.kill("SIGKILL");
    }
    // Prove Rapier3D physics actually stepped the dynamic crate under gravity, loaded both scene entities, and resolved nav3D!
    expect(ordinaryStep1.step).toBe(1);
    expect(ordinaryStep1.crateY).toBeLessThan(2);
    expect(ordinaryStep1.sceneEntities).toBe(2);
    expect(ordinaryStep1.navDigest.length).toBeGreaterThan(0);
    expect(ordinaryStep1.navStatus).not.toBe("outside");
    expect(ordinaryStep1.migrations).toBe(1);

    // 2. Copy ONLY dist/server to an isolated directory and build the Docker image.
    const isolatedCtx = join(temp, "isolated-spatial-ctx");
    await cp(join(project, "dist/server"), isolatedCtx, { recursive: true });
    const manifest = JSON.parse(await Bun.file(join(isolatedCtx, "server.json")).text());
    const wasmFile = (manifest.roomContainer.files as Array<{ path: string; sha256: string }>).find(
      (f) => f.path.endsWith(".wasm"),
    );
    expect(wasmFile).toBeDefined();
    const ordinaryWasmBytes = await Bun.file(join(ordinaryOut, wasmFile!.path)).bytes();
    const expectedWasmSha256 = sha256Hex(ordinaryWasmBytes);
    expect(wasmFile!.sha256).toBe(expectedWasmSha256);

    const imageTag = `takten-room-spatial-test:${Date.now()}`;
    const c1 = `takten-spatial-run1-${Date.now()}`;
    const c2 = `takten-spatial-run2-${Date.now()}`;
    const cTimeout = `takten-spatial-timeout-${Date.now()}`;
    const writableDataDir = join(temp, "writable-data");
    const readOnlyDataDir = join(temp, "readonly-data");
    await mkdir(writableDataDir, { recursive: true });
    await mkdir(readOnlyDataDir, { recursive: true });
    // Ensure non-root uid=1000 inside container can write to host bind mount on Linux/macOS Docker Desktop.
    chmodSync(writableDataDir, 0o777);

    try {
      const buildRes = Bun.spawnSync(["docker", "build", "-t", imageTag, isolatedCtx], PIPES);
      expect(buildRes.exitCode, buildRes.stderr.toString()).toBe(0);

      // Verify image contains ONLY server.json, server.js, and pinned Rapier WASM (no assets/player.png, no workspace).
      const imageCheck = Bun.spawnSync(
        [
          "docker",
          "run",
          "--rm",
          "--network",
          "none",
          "--entrypoint",
          "sh",
          imageTag,
          "-c",
          `id -u; ls -A /app | sort; sha256sum /app/${wasmFile!.path}`,
        ],
        PIPES,
      );
      expect(imageCheck.exitCode, imageCheck.stderr.toString()).toBe(0);
      const checkLines = imageCheck.stdout.toString().trim().split("\n");
      expect(Number(checkLines[0])).toBeGreaterThan(0);
      expect(checkLines.slice(1, 4)).toEqual([wasmFile!.path, "server.js", "server.json"].sort());
      expect(checkLines[4]).toContain(expectedWasmSha256);

      // 3. Read-only /data mount fails before admission naming the failing DB path with zero credential leak.
      const roRun = Bun.spawnSync(
        [
          "docker",
          "run",
          "--rm",
          "--network",
          "none",
          "-v",
          `${readOnlyDataDir}:/data:ro`,
          "-e",
          `TICKET_SECRET=${SECRET}`,
          "-e",
          "DATABASE_URL=sqlite:///data/room.db",
          imageTag,
        ],
        PIPES,
      );
      expect(roRun.exitCode).not.toBe(0);
      expect(roRun.stderr.toString()).toContain("/data/room.db");
      expect(roRun.stderr.toString()).not.toContain(SECRET);

      // 4. Cold launch with writable /data on nondefault PORT=4255, admit 2 WS players, verify parity & SIGTERM drain!
      const hostPort = 14255;
      const start1 = Bun.spawnSync(
        [
          "docker",
          "run",
          "-d",
          "--name",
          c1,
          "-p",
          `127.0.0.1:${hostPort}:4255`,
          "-v",
          `${writableDataDir}:/data`,
          "-e",
          "PORT=4255",
          "-e",
          `TICKET_SECRET=${SECRET}`,
          "-e",
          "DATABASE_URL=sqlite:///data/room.db",
          "-e",
          "DRAIN_TIMEOUT_MS=5000",
          "-e",
          "SETTLE_TIMEOUT_MS=3000",
          imageTag,
        ],
        PIPES,
      );
      expect(start1.exitCode, start1.stderr.toString()).toBe(0);

      await waitForHttp(`http://127.0.0.1:${hostPort}/readyz`, 200);

      // Create room and admit 2 authenticated clients over real WebSocket upgrade!
      const createRes = await fetch(`http://127.0.0.1:${hostPort}/api/rooms`, { method: "POST" });
      expect(createRes.status).toBe(200);
      const { roomId, tickets } = (await createRes.json()) as {
        roomId: string;
        tickets: { p1: string; p2: string };
      };

      const ws1 = await openRoomWs(hostPort, roomId, tickets.p1);
      const ws2 = await openRoomWs(hostPort, roomId, tickets.p2);

      // Wait for the live room INSIDE the container to commit its real Rapier3D + nav3D step 1 and compare bit-for-bit!
      const dockerStep1 = await waitForCommittedStep1(hostPort, roomId);
      expect(dockerStep1).toEqual(ordinaryStep1);

      // Let the live room advance past step 1 before draining so settlement persists a later live stateHash!
      const progressed = await waitForCommittedSteps(hostPort, roomId, 3);
      expect(progressed.step).toBeGreaterThan(1);
      expect(progressed.crateY).toBeLessThan(dockerStep1.crateY);

      // Send real SIGTERM while the match is active!
      const killSig = Bun.spawnSync(["docker", "kill", "--signal=SIGTERM", c1], PIPES);
      expect(killSig.exitCode, killSig.stderr.toString()).toBe(0);

      // During drain: /readyz MUST return 503 while /healthz STILL returns 200 and new rooms are refused!
      const drainingReady = await waitForHttp(`http://127.0.0.1:${hostPort}/readyz`, 503, 5_000);
      expect(await drainingReady.json()).toMatchObject({ ready: false, status: "draining" });
      const drainingHealth = await fetch(`http://127.0.0.1:${hostPort}/healthz`);
      expect(drainingHealth.status).toBe(200);
      const refusedCreate = await fetch(`http://127.0.0.1:${hostPort}/api/rooms`, {
        method: "POST",
      });
      expect(refusedCreate.status).toBe(503);

      // Players finish and disconnect -> active room settles to SQLite and container exits cleanly (0).
      ws1.close();
      ws2.close();
      const wait1 = Bun.spawnSync(["docker", "wait", c1], PIPES);
      expect(wait1.exitCode).toBe(0);
      expect(Number(wait1.stdout.toString().trim())).toBe(0);

      // Read the exact live drained step & stateHash reported by onDrainSnapshot before removing c1!
      const c1Logs = Bun.spawnSync(["docker", "logs", c1], PIPES).stdout.toString();
      const settledMatch = c1Logs.match(/\[server\] settled (\{.*\})/);
      expect(settledMatch, `missing [server] settled log in:\n${c1Logs}`).not.toBeNull();
      const drainedSettlement = JSON.parse(settledMatch![1]!) as {
        readonly roomId: string;
        readonly step: number;
        readonly stateHash: number;
        readonly reason: string;
      };
      expect(drainedSettlement.roomId).toBe("match-1");
      expect(drainedSettlement.step).toBeGreaterThan(1);
      expect(drainedSettlement.stateHash).not.toBe(ordinaryStep1.stateHash);
      Bun.spawnSync(["docker", "rm", "-f", c1], PIPES);

      // 5. Restart a fresh container on the SAME host port and SAME /data volume -> port released & drained result persisted!
      const start2 = Bun.spawnSync(
        [
          "docker",
          "run",
          "-d",
          "--name",
          c2,
          "-p",
          `127.0.0.1:${hostPort}:4255`,
          "-v",
          `${writableDataDir}:/data`,
          "-e",
          "PORT=4255",
          "-e",
          `TICKET_SECRET=${SECRET}`,
          "-e",
          "DATABASE_URL=sqlite:///data/room.db",
          imageTag,
        ],
        PIPES,
      );
      expect(start2.exitCode, start2.stderr.toString()).toBe(0);
      await waitForHttp(`http://127.0.0.1:${hostPort}/readyz`, 200);
      const persisted = (await (
        await fetch(`http://127.0.0.1:${hostPort}/api/results`)
      ).json()) as {
        rows: Array<{
          room_id: string;
          step_hash: number;
          committed_steps: number;
          nav_count: number;
          reason: string;
        }>;
      };
      expect(persisted.rows).toHaveLength(1);
      expect(persisted.rows[0]).toMatchObject({
        room_id: "match-1",
        step_hash: drainedSettlement.stateHash,
        committed_steps: drainedSettlement.step,
        nav_count: 1,
        reason: "all_left",
      });
      expect(persisted.rows[0]!.committed_steps).toBeGreaterThan(1);
      expect(persisted.rows[0]!.step_hash).not.toBe(ordinaryStep1.stateHash);
      Bun.spawnSync(["docker", "stop", "-t", "5", c2], PIPES);
      Bun.spawnSync(["docker", "rm", "-f", c2], PIPES);

      // 6. Exceed settlement deadline -> owner reports settle_timeout within stop allowance and exits nonzero!
      const startTimeout = Bun.spawnSync(
        [
          "docker",
          "run",
          "-d",
          "--name",
          cTimeout,
          "-p",
          `127.0.0.1:${hostPort}:4255`,
          "-v",
          `${writableDataDir}:/data`,
          "-e",
          "PORT=4255",
          "-e",
          `TICKET_SECRET=${SECRET}`,
          "-e",
          "DATABASE_URL=sqlite:///data/room.db",
          "-e",
          "DRAIN_TIMEOUT_MS=400",
          "-e",
          "SETTLE_TIMEOUT_MS=400",
          "-e",
          "SIMULATE_SLOW_SETTLE=1",
          imageTag,
        ],
        PIPES,
      );
      expect(startTimeout.exitCode, startTimeout.stderr.toString()).toBe(0);
      await waitForHttp(`http://127.0.0.1:${hostPort}/readyz`, 200);
      const create2 = await fetch(`http://127.0.0.1:${hostPort}/api/rooms`, { method: "POST" });
      expect(create2.status).toBe(200);
      const { tickets: t2 } = (await create2.json()) as {
        roomId: string;
        tickets: { p1: string; p2: string };
      };
      const s1 = await openRoomWs(hostPort, roomId, t2.p1);
      const s2 = await openRoomWs(hostPort, roomId, t2.p2);
      await waitForCommittedStep1(hostPort, roomId);
      const sigStart = Date.now();
      Bun.spawnSync(["docker", "kill", "--signal=SIGTERM", cTimeout], PIPES);
      s1.close();
      s2.close();
      const waitTimeout = Bun.spawnSync(["docker", "wait", cTimeout], PIPES);
      const elapsedMs = Date.now() - sigStart;
      expect(elapsedMs).toBeLessThan(10_000);
      const timeoutExit = Number(waitTimeout.stdout.toString().trim());
      expect(timeoutExit).not.toBe(0);
      const timeoutLogs = Bun.spawnSync(["docker", "logs", cTimeout], PIPES);
      expect(timeoutLogs.stderr.toString()).toContain("settle_timeout");
      expect(existsSync(join(writableDataDir, "room.db"))).toBe(true);
    } finally {
      Bun.spawnSync(["docker", "rm", "-f", c1, c2, cTimeout], PIPES);
      Bun.spawnSync(["docker", "rmi", "-f", imageTag], PIPES);
    }
  });

  test("tree-shaken Config.Redacted(TICKET_SECRET) in a shared module is omitted and compose config succeeds without TICKET_SECRET", async () => {
    const project = await newProject("docker-tree-shaken-compose");
    await configure(project, { server: { entry: "src/server/main.ts" } });
    await Bun.write(
      join(project, "src/server/shared.ts"),
      `import { Config } from "effect";
export function readRegion() {
  return process.env.REGION ?? "local";
}
export function unused() {
  return Config.Redacted("TICKET_SECRET");
}
`,
    );
    await Bun.write(
      join(project, "src/server/main.ts"),
      `import { readRegion } from "./shared";
console.log(readRegion());
`,
    );

    await succeed("build", project, "--target", "server", "--room-container");
    const outDir = join(project, "dist/server");
    const composeText = await Bun.file(join(outDir, "compose.room.yaml")).text();
    const docText = await Bun.file(join(outDir, "ROOM_RUNTIME.md")).text();
    expect(composeText).toContain("REGION:");
    expect(composeText).not.toContain("TICKET_SECRET");
    expect(docText).toContain("`REGION`");
    expect(docText).not.toContain("`TICKET_SECRET`");

    const envWithoutTicket = { ...process.env };
    delete envWithoutTicket.TICKET_SECRET;
    const check = Bun.spawnSync(
      ["docker", "compose", "-f", join(outDir, "compose.room.yaml"), "config", "--quiet"],
      { cwd: outDir, env: envWithoutTicket, ...PIPES },
    );
    expect(check.exitCode, check.stderr.toString()).toBe(0);
    expect(check.stderr.toString()).not.toContain("TICKET_SECRET");
  });
});
