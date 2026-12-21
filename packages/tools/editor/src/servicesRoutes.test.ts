import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import {
  containerNameFor,
  DockerRunner,
  DockerUnavailableError,
  LABEL_CONFIG_HASH,
  LABEL_DAEMON_ID,
  LABEL_MANAGED,
  LABEL_PROJECT_DIR,
  LABEL_PROJECT_ID,
  LABEL_SERVICE,
  ProjectServiceKey,
  resolveProjectIdentity,
  ServerServiceKey,
  ServiceProber,
  volumeNameFor,
  type DockerRunnerShape,
  type InspectedContainer,
  type InspectedNetwork,
  type InspectedVolume,
  type ServiceProberShape,
} from "@takten/tools-host";
import { Effect, Fiber, Layer, Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  MAX_CONCURRENT_LOG_STREAMS,
  MAX_LOG_LINE_BYTES,
  mountServicesRoutes,
  SERVICES_WS_PROTOCOL,
  servicesWsProtocols,
} from "./servicesRoutes";

/**
 * Provides `@takten/tools-host`'s live `DockerRunner.live` backed by `BunChildProcessSpawner`,
 * redirecting the `"docker"` executable to a test script with an optional fast `forceKillAfter` window.
 */
function createFakeBinaryDockerRunnerLayer(options: {
  readonly dockerBinary: string;
  readonly forceKillAfterMs?: number;
}): Layer.Layer<DockerRunner> {
  const spawnerLayer = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const base = yield* ChildProcessSpawner.ChildProcessSpawner;
      return ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command) && command.command === "docker") {
          const rewritten = ChildProcess.make(options.dockerBinary, [...command.args], {
            ...command.options,
            ...(options.forceKillAfterMs !== undefined
              ? { forceKillAfter: `${options.forceKillAfterMs} millis` }
              : {}),
          });
          return base.spawn(rewritten);
        }
        return base.spawn(command);
      });
    }),
  ).pipe(Layer.provide(BunServices.layer));
  return DockerRunner.live.pipe(Layer.provide(spawnerLayer));
}
import { openEditor } from "./run";
import { createEditorTestHost, type EditorTestHost } from "./testing";

interface MockDockerState {
  readonly daemonId: string;
  readonly endpoint: string;
  readonly calls: string[][];
  readonly containers: Map<string, InspectedContainer>;
  readonly volumes: Map<string, InspectedVolume>;
  readonly networks: Map<string, InspectedNetwork>;
  readonly logLines: Map<string, string[]>;
  readonly streamEvents: string[];
  execOverride?: (args: readonly string[]) => ReturnType<DockerRunnerShape["exec"]> | undefined;
  streamOverride?: DockerRunnerShape["streamLogs"];
}

function parseFlagPairs(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] !== undefined) {
      out.push(args[i + 1]!);
      i++;
    }
  }
  return out;
}

function parseSingleFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function parseLabels(args: readonly string[]): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const item of parseFlagPairs(args, "--label")) {
    const eq = item.indexOf("=");
    if (eq > 0) labels[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return labels;
}

function createMockServicesLayer(): {
  readonly state: MockDockerState;
  readonly layer: Layer.Layer<DockerRunner | ServiceProber>;
} {
  const state: MockDockerState = {
    daemonId: "daemon-local-1111",
    endpoint: "unix:///var/run/docker.sock",
    calls: [],
    containers: new Map(),
    volumes: new Map(),
    networks: new Map(),
    logLines: new Map(),
    streamEvents: [],
  };

  const runner: DockerRunnerShape = {
    hostDockerEnv: () => Effect.succeed({ dockerHost: undefined, dockerContext: undefined }),
    realSocketPath: (socketPath) => Effect.succeed(socketPath),
    streamLogs: (approvedEndpoint, containerName, options) => {
      if (state.streamOverride) {
        return state.streamOverride(approvedEndpoint, containerName, options);
      }
      return Effect.sync(() => {
        state.streamEvents.push(
          `start:${containerName}:tail=${options.tail}:follow=${options.follow}`,
        );
        for (const line of state.logLines.get(containerName) ?? []) {
          options.onLine(line);
        }
      });
    },
    exec: (args) => {
      state.calls.push([...args]);
      if (state.execOverride) {
        const custom = state.execOverride(args);
        if (custom !== undefined) return custom;
      }
      let cmdArgs = [...args];
      if (cmdArgs[0] === "--host") cmdArgs = cmdArgs.slice(2);
      const [sub, sub2] = cmdArgs;

      if (sub === "context" && sub2 === "inspect") {
        return Effect.succeed({
          exitCode: 0,
          stdout: JSON.stringify([
            { Name: "default", Endpoints: { docker: { Host: state.endpoint } } },
          ]),
          stderr: "",
        });
      }
      if (sub === "info") {
        return Effect.succeed({ exitCode: 0, stdout: `${state.daemonId}\n`, stderr: "" });
      }
      if (sub === "network" && sub2 === "inspect") {
        const name = cmdArgs[2]!;
        const net = state.networks.get(name);
        return net
          ? Effect.succeed({ exitCode: 0, stdout: JSON.stringify([net]), stderr: "" })
          : Effect.succeed({ exitCode: 1, stdout: "", stderr: `No such network: ${name}` });
      }
      if (sub === "network" && sub2 === "create") {
        const name = cmdArgs[cmdArgs.length - 1]!;
        state.networks.set(name, { Name: name, Driver: "bridge", Labels: parseLabels(cmdArgs) });
        return Effect.succeed({ exitCode: 0, stdout: `${name}\n`, stderr: "" });
      }
      if (sub === "network" && sub2 === "rm") {
        const name = cmdArgs[2]!;
        state.networks.delete(name);
        return Effect.succeed({ exitCode: 0, stdout: `${name}\n`, stderr: "" });
      }
      if (sub === "volume" && sub2 === "inspect") {
        const name = cmdArgs[2]!;
        const vol = state.volumes.get(name);
        return vol
          ? Effect.succeed({ exitCode: 0, stdout: JSON.stringify([vol]), stderr: "" })
          : Effect.succeed({ exitCode: 1, stdout: "", stderr: `No such volume: ${name}` });
      }
      if (sub === "volume" && sub2 === "create") {
        const name = cmdArgs[cmdArgs.length - 1]!;
        state.volumes.set(name, {
          Name: name,
          Driver: "local",
          Labels: parseLabels(cmdArgs),
          Options: null,
        });
        return Effect.succeed({ exitCode: 0, stdout: `${name}\n`, stderr: "" });
      }
      if (sub === "volume" && sub2 === "rm") {
        const name = cmdArgs[2]!;
        state.volumes.delete(name);
        return Effect.succeed({ exitCode: 0, stdout: `${name}\n`, stderr: "" });
      }
      if (sub === "volume" && sub2 === "ls") {
        return Effect.succeed({
          exitCode: 0,
          stdout: [...state.volumes.keys()].join("\n"),
          stderr: "",
        });
      }
      if (sub === "inspect" && cmdArgs[1] === "--type" && cmdArgs[2] === "container") {
        const name = cmdArgs[3]!;
        const container = state.containers.get(name);
        return container
          ? Effect.succeed({ exitCode: 0, stdout: JSON.stringify([container]), stderr: "" })
          : Effect.succeed({ exitCode: 1, stdout: "", stderr: `No such container: ${name}` });
      }
      if (sub === "ps") {
        const filter = parseSingleFlag(cmdArgs, "--filter") ?? "";
        const prefix = filter.startsWith("label=") ? filter.slice("label=".length) : "";
        const [fKey, fVal] = prefix.split("=");
        const matching: string[] = [];
        for (const [name, c] of state.containers.entries()) {
          if (!fKey || c.Config?.Labels?.[fKey] === fVal) matching.push(name);
        }
        return Effect.succeed({ exitCode: 0, stdout: matching.join("\n"), stderr: "" });
      }
      if (sub === "rm") {
        const name = cmdArgs[cmdArgs.length - 1]!;
        state.containers.delete(name);
        return Effect.succeed({ exitCode: 0, stdout: `${name}\n`, stderr: "" });
      }
      if (sub === "run") {
        const name = parseSingleFlag(cmdArgs, "--name")!;
        const network = parseSingleFlag(cmdArgs, "--network") ?? "";
        const user = parseSingleFlag(cmdArgs, "--user");
        const labels = parseLabels(cmdArgs);
        const capDrop = parseFlagPairs(cmdArgs, "--cap-drop");
        const capAdd = parseFlagPairs(cmdArgs, "--cap-add");
        const secOpt = cmdArgs
          .filter((a) => a.startsWith("--security-opt="))
          .map((a) => a.slice("--security-opt=".length));
        const portBindings: Record<string, { HostIp: string; HostPort: string }[]> = {};
        for (const pSpec of parseFlagPairs(cmdArgs, "-p")) {
          const [hostIp, hostPort, cPort] = pSpec.split(":");
          portBindings[`${cPort}/tcp`] = [{ HostIp: hostIp!, HostPort: hostPort! }];
        }
        const mounts: {
          Type: string;
          Name?: string;
          Source?: string;
          Destination: string;
          RW: boolean;
        }[] = [];
        for (const mSpec of parseFlagPairs(cmdArgs, "--mount")) {
          const kv: Record<string, string> = {};
          let ro = false;
          for (const part of mSpec.split(",")) {
            const eq = part.indexOf("=");
            if (eq > 0) kv[part.slice(0, eq)] = part.slice(eq + 1);
            else if (part === "readonly" || part === "ro") ro = true;
          }
          if (kv.type === "volume") {
            mounts.push({
              Type: "volume",
              Name: kv.source ?? "",
              Destination: kv.target ?? "",
              RW: !ro,
            });
          }
        }
        let image = "";
        for (let i = 1; i < cmdArgs.length; i++) {
          const arg = cmdArgs[i]!;
          if (arg === "--") {
            image = cmdArgs[i + 1] ?? "";
            break;
          }
          if (
            arg === "-d" ||
            arg.startsWith("--security-opt=") ||
            arg.startsWith("--cap-drop=") ||
            arg.startsWith("--pids-limit=")
          ) {
            continue;
          }
          if (arg.startsWith("-")) {
            i++;
            continue;
          }
          image = arg;
          break;
        }
        state.containers.set(name, {
          Id: `cid-${name}`,
          Name: `/${name}`,
          State: { Running: true, Status: "running" },
          Config: { Image: image, Labels: labels, ...(user !== undefined ? { User: user } : {}) },
          HostConfig: {
            Privileged: false,
            NetworkMode: network,
            CapDrop: capDrop.length > 0 ? capDrop : ["ALL"],
            CapAdd: capAdd,
            SecurityOpt: secOpt,
            PortBindings: portBindings,
          },
          Mounts: mounts,
          NetworkSettings: { Ports: portBindings },
        });
        return Effect.succeed({ exitCode: 0, stdout: `cid-${name}\n`, stderr: "" });
      }
      return Effect.succeed({
        exitCode: 1,
        stdout: "",
        stderr: `Unsupported mock command: ${cmdArgs.join(" ")}`,
      });
    },
  };

  const prober: ServiceProberShape = {
    probeOnce: () => Effect.void,
  };

  return {
    state,
    layer: Layer.mergeAll(
      Layer.succeed(DockerRunner, runner),
      Layer.succeed(ServiceProber, prober),
    ),
  };
}

const tempDirs: string[] = [];
const hosts: EditorTestHost[] = [];

function createTempProject(taktenJson: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "takten-editor-svc-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "scenes"), { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "takten.json"), JSON.stringify(taktenJson, null, 2));
  writeFileSync(
    join(dir, "src/main.ts"),
    `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (o) => Effect.succeed(createApp(o));\n`,
  );
  writeFileSync(
    join(dir, "src/authoring.ts"),
    `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
  );
  writeFileSync(join(dir, "scenes/main.scene"), `{"entities":{}}\n`);
  return dir;
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("servicesRoutes: zero-config & authGuard boundary", () => {
  test("mounts zero routes (404) and makes zero docker calls when takten.json has no services", async () => {
    const dir = createTempProject({ name: "no-services" });
    const env = await createEditorTestHost(dir);
    hosts.push(env);
    const server = await env.listen(0, "127.0.0.1");
    const mock = createMockServicesLayer();
    const token = "tok-no-services";
    const origin = new URL(server.url).origin;

    await Effect.runPromise(
      Effect.gen(function* () {
        const projSvc = yield* ProjectServiceKey;
        const proj = yield* projSvc.current;
        yield* mountServicesRoutes({
          session: { url: server.url, token, project: proj } as never,
          servicesLayer: mock.layer,
        });
      }).pipe(
        Effect.provideService(ProjectServiceKey, env.host.project as never),
        Effect.provideService(ServerServiceKey, env.host.server),
        Effect.provideService(Scope.Scope, env.scope),
      ),
    );

    const headers = { Authorization: `Bearer ${token}`, Origin: origin };
    for (const [method, path] of [
      ["GET", "/api/services/status"],
      ["POST", "/api/services/start"],
      ["POST", "/api/services/stop"],
      ["POST", "/api/services/reset/confirm"],
      ["POST", "/api/services/reset"],
      ["GET", "/ws/services/logs?service=redis"],
    ] as const) {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers,
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(res.status).toBe(404);
    }
    expect(mock.state.calls).toHaveLength(0);
    expect(mock.state.streamEvents).toHaveLength(0);
  });

  test("enforces authGuard (Host, Origin, constant-time Bearer, WS subprotocol without query token)", async () => {
    const dir = createTempProject({ name: "with-redis", services: { redis: {} } });
    const env = await createEditorTestHost(dir);
    hosts.push(env);
    const server = await env.listen(0, "127.0.0.1");
    const mock = createMockServicesLayer();
    const token = "secret-services-token";
    const origin = new URL(server.url).origin;
    await Effect.runPromise(
      Effect.gen(function* () {
        const projSvc = yield* ProjectServiceKey;
        const proj = yield* projSvc.current;
        yield* mountServicesRoutes({
          session: { url: server.url, token, project: proj } as never,
          servicesLayer: mock.layer,
        });
      }).pipe(
        Effect.provideService(ProjectServiceKey, env.host.project as never),
        Effect.provideService(ServerServiceKey, env.host.server),
        Effect.provideService(Scope.Scope, env.scope),
      ),
    );

    // 1. Missing/wrong Bearer on GET & POST -> 403
    expect((await fetch(`${origin}/api/services/status`)).status).toBe(403);
    expect(
      (
        await fetch(`${origin}/api/services/status`, {
          headers: { Authorization: "Bearer wrong-token" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${origin}/api/services/start`, {
          method: "POST",
          headers: { Origin: origin, Authorization: "Bearer wrong-token" },
          body: "{}",
        })
      ).status,
    ).toBe(403);

    // 2. Wrong Origin on GET or missing/wrong Origin on POST -> 403
    expect(
      (
        await fetch(`${origin}/api/services/status`, {
          headers: { Origin: "http://evil.example", Authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${origin}/api/services/stop`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${origin}/api/services/stop`, {
          method: "POST",
          headers: { Origin: "http://evil.example", Authorization: `Bearer ${token}` },
          body: "{}",
        })
      ).status,
    ).toBe(403);

    // 3. Valid GET /api/services/status succeeds without exposing secrets
    const okStatus = await fetch(`${origin}/api/services/status`, {
      headers: { Authorization: `Bearer ${token}`, Origin: origin },
    });
    expect(okStatus.status).toBe(200);
    const statusJson = (await okStatus.json()) as {
      ok: boolean;
      configured: boolean;
      services: Array<{ name: string; status: string }>;
    };
    expect(statusJson.ok).toBe(true);
    expect(statusJson.configured).toBe(true);
    expect(statusJson.services.map((s) => s.name)).toEqual(["redis"]);

    // 4. WebSocket upgrade auth checks: reject missing subprotocol, wrong token, wrong Origin, query token
    const wsBase = origin.replace("http", "ws");
    const tryWs = (url: string, protocols?: readonly string[], wsOrigin = origin) =>
      new Promise<{ opened: boolean; protocol: string }>((resolve) => {
        let opened = false;
        const ws = new WebSocket(url, {
          ...(protocols ? { protocols: [...protocols] } : {}),
          headers: { origin: wsOrigin },
        } as never);
        ws.onopen = () => {
          opened = true;
          const protocol = ws.protocol;
          ws.close();
          resolve({ opened, protocol });
        };
        ws.onerror = () => resolve({ opened: false, protocol: "" });
        ws.onclose = () => {
          if (!opened) resolve({ opened: false, protocol: "" });
        };
      });

    expect((await tryWs(`${wsBase}/ws/services/logs?service=redis`)).opened).toBe(false);
    expect(
      (await tryWs(`${wsBase}/ws/services/logs?service=redis`, servicesWsProtocols("wrong")))
        .opened,
    ).toBe(false);
    expect(
      (
        await tryWs(
          `${wsBase}/ws/services/logs?service=redis`,
          servicesWsProtocols(token),
          "http://evil.example",
        )
      ).opened,
    ).toBe(false);
    // Reject token in query string even with valid subprotocol!
    expect(
      (
        await tryWs(
          `${wsBase}/ws/services/logs?service=redis&token=${token}`,
          servicesWsProtocols(token),
        )
      ).opened,
    ).toBe(false);

    // Valid WS subprotocol succeeds and echoes only SERVICES_WS_PROTOCOL
    const okWs = await tryWs(
      `${wsBase}/ws/services/logs?service=redis&tail=50`,
      servicesWsProtocols(token),
    );
    expect(okWs.opened).toBe(true);
    expect(okWs.protocol).toBe(SERVICES_WS_PROTOCOL);
  });
});

async function setupMountedServices(
  taktenJson: Record<string, unknown>,
  options: {
    readonly servicesLayer?: Layer.Layer<DockerRunner | ServiceProber>;
    readonly nowMs?: () => number;
    readonly resetTokenTtlMs?: number;
  } = {},
) {
  const dir = createTempProject(taktenJson);
  const approvalDir = mkdtempSync(join(tmpdir(), "takten-editor-svc-appr-"));
  tempDirs.push(approvalDir);
  const approvalFile = join(approvalDir, "approvals.json");
  const env = await createEditorTestHost(dir);
  hosts.push(env);
  const server = await env.listen(0, "127.0.0.1");
  const mock = createMockServicesLayer();
  const token = "svc-test-token";
  const origin = new URL(server.url).origin;

  await Effect.runPromise(
    Effect.gen(function* () {
      const projSvc = yield* ProjectServiceKey;
      const proj = yield* projSvc.current;
      yield* mountServicesRoutes({
        session: { url: server.url, token, project: proj } as never,
        servicesLayer: options.servicesLayer ?? mock.layer,
        approvalFile,
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
        ...(options.resetTokenTtlMs !== undefined
          ? { resetTokenTtlMs: options.resetTokenTtlMs }
          : {}),
      });
    }).pipe(
      Effect.provideService(ProjectServiceKey, env.host.project as never),
      Effect.provideService(ServerServiceKey, env.host.server),
      Effect.provideService(Scope.Scope, env.scope),
    ),
  );

  const post = (path: string, body: unknown) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        Origin: origin,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  return { dir, env, server, mock, token, origin, post };
}

describe("servicesRoutes: validation, lifecycle, double-guardrail reset & WS log process cleanup", () => {
  test("rejects undeclared services, injection payloads, excess properties, and out-of-bounds tail before calling Docker", async () => {
    const { mock, origin, token, post } = await setupMountedServices({
      name: "svc-val",
      services: { redis: {} },
    });

    // Undeclared service & shell-injection attempts rejected BEFORE Docker calls
    for (const badService of ["postgres", "--all", "../etc/passwd", "redis;rm -rf /", ""]) {
      for (const path of [
        "/api/services/start",
        "/api/services/stop",
        "/api/services/reset/confirm",
      ]) {
        const res = await post(path, { service: badService });
        expect(res.status).toBe(400);
      }
      const resetRes = await post("/api/services/reset", {
        service: badService,
        confirmToken: "tok",
      });
      expect(resetRes.status).toBe(400);
    }

    // Excess properties rejected (400)
    expect((await post("/api/services/start", { service: "redis", extra: 1 })).status).toBe(400);
    expect(
      (await post("/api/services/reset/confirm", { service: "redis", nope: true })).status,
    ).toBe(400);

    // Invalid WS query parameters rejected at upgrade (400)
    const wsBase = origin.replace("http", "ws");
    const tryWsStatus = (query: string) =>
      new Promise<boolean>((resolve) => {
        let opened = false;
        const ws = new WebSocket(`${wsBase}/ws/services/logs?${query}`, {
          protocols: [...servicesWsProtocols(token)],
          headers: { origin },
        } as never);
        ws.onopen = () => {
          opened = true;
          ws.close();
          resolve(true);
        };
        ws.onerror = () => resolve(false);
        ws.onclose = () => {
          if (!opened) resolve(false);
        };
      });

    for (const badQuery of [
      "service=postgres",
      "service=redis&tail=0",
      "service=redis&tail=-5",
      "service=redis&tail=10001",
      "service=redis&tail=10;id",
      "service=redis&tail=1.5",
      "service=redis&service=redis",
      "service=redis&extra=1",
      "service=redis&__proto__=x",
    ]) {
      expect(await tryWsStatus(badQuery)).toBe(false);
    }

    const protoRes = await fetch(`${origin}/ws/services/logs?service=redis&__proto__=x`, {
      headers: {
        Origin: origin,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Protocol": servicesWsProtocols(token).join(", "),
      },
    });
    expect(protoRes.status).toBe(400);

    // Zero Docker commands executed across all rejected requests
    expect(mock.state.calls).toHaveLength(0);
  });

  test("executes start (with explicit approval), status, stop, and safe two-phase reset", async () => {
    const { dir, mock, origin, token, post } = await setupMountedServices({
      name: "svc-life",
      services: { redis: {}, postgres: {} },
    });

    // 1. First start without approval returns 409 ServicesApprovalRequiredError
    const needApproval = await post("/api/services/start", { service: "redis" });
    expect(needApproval.status).toBe(409);
    const approvalBody = (await needApproval.json()) as {
      ok: boolean;
      errorTag: string;
      approval: { pinnedImages: Record<string, string> };
    };
    expect(approvalBody.ok).toBe(false);
    expect(approvalBody.errorTag).toBe("ServicesApprovalRequiredError");
    expect(approvalBody.approval.pinnedImages.redis).toContain("redis:");

    // 2. Start with approve: true creates owned container & volume
    const started = await post("/api/services/start", { service: "redis", approve: true });
    expect(started.status).toBe(200);
    const startJson = (await started.json()) as {
      ok: boolean;
      report: { services: Array<{ name: string; ports: Record<string, number> }> };
    };
    expect(startJson.ok).toBe(true);
    expect(startJson.report.services[0]?.name).toBe("redis");

    // 3. Status shows redis running & postgres missing, without secrets
    const statusRes = await fetch(`${origin}/api/services/status`, {
      headers: { Authorization: `Bearer ${token}`, Origin: origin },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      services: Array<{ name: string; status: string; volumePresent: boolean }>;
    };
    expect(statusJson.services.find((s) => s.name === "redis")?.status).toBe("running");
    expect(statusJson.services.find((s) => s.name === "postgres")?.status).toBe("missing");

    // 4. Stop removes container while preserving volume
    const stopped = await post("/api/services/stop", { service: "redis" });
    expect(stopped.status).toBe(200);
    const identity = await Effect.runPromise(resolveProjectIdentity(dir));
    const redisContainer = containerNameFor(identity, "redis");
    const redisVolume = volumeNameFor(identity, "redis");
    expect(mock.state.containers.has(redisContainer)).toBe(false);
    expect(mock.state.volumes.has(redisVolume)).toBe(true);

    // 5. Two-phase reset removes container & volume after valid token
    const confirmRes = await post("/api/services/reset/confirm", {
      service: "redis",
      volume: true,
    });
    expect(confirmRes.status).toBe(200);
    const { confirmToken } = (await confirmRes.json()) as { confirmToken: string };
    expect(confirmToken.length).toBeGreaterThan(20);

    const resetRes = await post("/api/services/reset", {
      service: "redis",
      volume: true,
      confirmToken,
    });
    expect(resetRes.status).toBe(200);
    expect(mock.state.volumes.has(redisVolume)).toBe(false);
  });

  test("enforces reset token single-use, service/operation binding, expiry, and container/volume label ownership", async () => {
    let now = 1_000_000;
    const { dir, mock, post } = await setupMountedServices(
      { name: "svc-guard", services: { redis: {}, postgres: {} } },
      { nowMs: () => now, resetTokenTtlMs: 10_000 },
    );

    const identity = await Effect.runPromise(resolveProjectIdentity(dir));
    const redisContainer = containerNameFor(identity, "redis");
    const redisVolume = volumeNameFor(identity, "redis");

    // Seed an unowned / foreign-project container & volume
    mock.state.containers.set(redisContainer, {
      Id: "foreign-cid",
      Name: `/${redisContainer}`,
      State: { Running: true, Status: "running" },
      Config: {
        Image: "redis:7.4-alpine",
        Labels: {
          [LABEL_MANAGED]: "true",
          [LABEL_PROJECT_ID]: "other-project-id",
          [LABEL_PROJECT_DIR]: "/tmp/other-project",
          [LABEL_DAEMON_ID]: mock.state.daemonId,
          [LABEL_SERVICE]: "redis",
          [LABEL_CONFIG_HASH]: "abc",
        },
      },
    });
    mock.state.volumes.set(redisVolume, {
      Name: redisVolume,
      Driver: "local",
      Labels: {
        [LABEL_MANAGED]: "true",
        [LABEL_PROJECT_ID]: "other-project-id",
        [LABEL_PROJECT_DIR]: "/tmp/other-project",
        [LABEL_DAEMON_ID]: mock.state.daemonId,
        [LABEL_SERVICE]: "redis",
      },
      Options: null,
    });

    // 1. Missing confirmToken -> 400; invalid token -> 403
    expect((await post("/api/services/reset", { service: "redis" })).status).toBe(400);
    expect(
      (
        await post("/api/services/reset", {
          service: "redis",
          volume: true,
          confirmToken: "forged-token",
        })
      ).status,
    ).toBe(403);
    expect(mock.state.calls).toHaveLength(0);

    // 2. Cross-service / volume-flag mismatch consumes & rejects without touching Docker
    const c1 = (await (
      await post("/api/services/reset/confirm", { service: "redis", volume: true })
    ).json()) as { confirmToken: string };
    const crossSvc = await post("/api/services/reset", {
      service: "postgres",
      volume: true,
      confirmToken: c1.confirmToken,
    });
    expect(crossSvc.status).toBe(403);
    // Replay of consumed token even with original service is rejected!
    const replayConsumed = await post("/api/services/reset", {
      service: "redis",
      volume: true,
      confirmToken: c1.confirmToken,
    });
    expect(replayConsumed.status).toBe(403);
    expect(mock.state.calls).toHaveLength(0);

    // Volume-flag mismatch rejected without touching Docker
    const cVol = (await (
      await post("/api/services/reset/confirm", { service: "redis", volume: false })
    ).json()) as { confirmToken: string };
    expect(
      (
        await post("/api/services/reset", {
          service: "redis",
          volume: true,
          confirmToken: cVol.confirmToken,
        })
      ).status,
    ).toBe(403);
    expect(mock.state.calls).toHaveLength(0);

    // 3. Expired token rejected without touching Docker
    const cExp = (await (
      await post("/api/services/reset/confirm", { service: "redis", volume: true })
    ).json()) as { confirmToken: string };
    now += 10_001;
    const expiredRes = await post("/api/services/reset", {
      service: "redis",
      volume: true,
      confirmToken: cExp.confirmToken,
    });
    expect(expiredRes.status).toBe(403);
    expect((await expiredRes.json()) as { code: string }).toMatchObject({
      code: "RESET_TOKEN_EXPIRED",
    });
    expect(mock.state.calls).toHaveLength(0);

    // 4. Valid token against foreign-labeled container is blocked by label ownership check (403), zero `rm`!
    const cValid = (await (
      await post("/api/services/reset/confirm", { service: "redis", volume: true })
    ).json()) as { confirmToken: string };
    const labelBlocked = await post("/api/services/reset", {
      service: "redis",
      volume: true,
      confirmToken: cValid.confirmToken,
    });
    expect(labelBlocked.status).toBe(403);
    expect((await labelBlocked.json()) as { errorTag: string }).toMatchObject({
      errorTag: "ServicesSecurityError",
    });
    expect(mock.state.containers.has(redisContainer)).toBe(true);
    expect(mock.state.volumes.has(redisVolume)).toBe(true);
    expect(mock.state.calls.some((args) => args.includes("rm"))).toBe(false);

    // 5. Same token cannot be replayed a second time after failure
    expect(
      (
        await post("/api/services/reset", {
          service: "redis",
          volume: true,
          confirmToken: cValid.confirmToken,
        })
      ).status,
    ).toBe(403);
  });

  test("returns explicit typed error when Docker runner fails instead of faking success", async () => {
    const { origin, token, mock } = await setupMountedServices({
      name: "svc-err",
      services: { redis: {} },
    });
    mock.state.execOverride = () =>
      Effect.fail(
        new DockerUnavailableError({
          reason: "daemon-unreachable",
          guidance: "Start local Docker daemon",
          message: "[services] Local Docker daemon is unreachable",
        }),
      );

    const res = await fetch(`${origin}/api/services/status`, {
      headers: { Authorization: `Bearer ${token}`, Origin: origin },
    });
    expect(res.status).toBe(503);
    const json = (await res.json()) as { ok: boolean; errorTag: string; reason: string };
    expect(json.ok).toBe(false);
    expect(json.errorTag).toBe("DockerUnavailableError");
    expect(json.reason).toBe("daemon-unreachable");
  });

  test("streams redacted logs over WS and immediately kills real child process on WS close and Scope close", async () => {
    const scriptDir = mkdtempSync(join(tmpdir(), "takten-fake-docker-"));
    tempDirs.push(scriptDir);
    const pidFile = join(scriptDir, "stream.pid");
    const fakeDocker = join(scriptDir, "fake-docker.sh");
    const projectDir = createTempProject({ name: "svc-ws-kill", services: { redis: {} } });
    const identity = await Effect.runPromise(resolveProjectIdentity(projectDir));
    const cName = containerNameFor(identity, "redis");
    const daemonId = "daemon-real-proc-1";

    // Fake docker CLI: returns valid inspect metadata with ownership labels, and for `logs -f`
    // traps SIGTERM (to prove SIGKILL escalation works too!) and streams lines until killed.
    const inspectedPayload = JSON.stringify([
      {
        Id: "cid-ws-1",
        Name: `/${cName}`,
        State: { Running: true, Status: "running" },
        Config: {
          Image: "redis:7.4-alpine",
          Labels: {
            [LABEL_MANAGED]: "true",
            [LABEL_PROJECT_ID]: identity.projectId,
            [LABEL_PROJECT_DIR]: identity.projectRealPath,
            [LABEL_DAEMON_ID]: daemonId,
            [LABEL_SERVICE]: "redis",
          },
        },
      },
    ]);
    writeFileSync(
      fakeDocker,
      `#!/bin/sh
if [ "$1" = "--host" ]; then shift 2; fi
if [ "$1" = "context" ] && [ "$2" = "inspect" ]; then
  printf '%s\n' '[{"Name":"default","Endpoints":{"docker":{"Host":"unix:///var/run/docker.sock"}}}]'
  exit 0
fi
if [ "$1" = "info" ]; then
  printf '%s\n' '${daemonId}'
  exit 0
fi
if [ "$1" = "inspect" ]; then
  printf '%s\n' '${inspectedPayload}'
  exit 0
fi
if [ "$1" = "logs" ]; then
  trap '' TERM
  printf '%s\n' "$$" > "${pidFile}"
  printf '%s\n' 'ready to accept connections'
  printf '%s\n' 'token=super-secret-redis-pass'
  while true; do sleep 1; done
fi
exit 1
`,
    );
    chmodSync(fakeDocker, 0o755);

    // Write a secret so servicesLogs proves secret redaction on streamed lines too
    mkdirSync(join(identity.projectRealPath, ".takten"), { recursive: true });
    writeFileSync(
      join(identity.projectRealPath, ".takten/services.secrets.json"),
      JSON.stringify({ redis: { password: "super-secret-redis-pass" } }),
    );

    const runnerLayer = Layer.mergeAll(
      createFakeBinaryDockerRunnerLayer({ dockerBinary: fakeDocker, forceKillAfterMs: 80 }),
      Layer.succeed(ServiceProber, { probeOnce: () => Effect.void }),
    );
    const env = await createEditorTestHost(projectDir);
    hosts.push(env);
    const server = await env.listen(0, "127.0.0.1");
    const token = "ws-logs-tok";
    const origin = new URL(server.url).origin;
    const wsBase = origin.replace("http", "ws");

    await Effect.runPromise(
      Effect.gen(function* () {
        const projSvc = yield* ProjectServiceKey;
        const proj = yield* projSvc.current;
        yield* mountServicesRoutes({
          session: { url: server.url, token, project: proj } as never,
          servicesLayer: runnerLayer,
        });
      }).pipe(
        Effect.provideService(ProjectServiceKey, env.host.project as never),
        Effect.provideService(ServerServiceKey, env.host.server),
        Effect.provideService(Scope.Scope, env.scope),
      ),
    );

    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    // 1. Connect WS, observe streamed & redacted lines, then close WS and assert child dies immediately
    const lines1: string[] = [];
    const ws1 = new WebSocket(`${wsBase}/ws/services/logs?service=redis&tail=20`, {
      protocols: [...servicesWsProtocols(token)],
      headers: { origin },
    } as never);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for WS log lines")), 5000);
      ws1.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type: string; line?: string };
        if (msg.type === "line" && msg.line !== undefined) lines1.push(msg.line);
        if (lines1.length >= 2) {
          clearTimeout(timer);
          resolve();
        }
      };
      ws1.onerror = () => {
        clearTimeout(timer);
        reject(new Error("ws1 error"));
      };
    });

    expect(lines1).toEqual(["ready to accept connections", "token=<redacted>"]);
    const pid1 = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(pid1) && pid1 > 0).toBe(true);
    expect(isPidAlive(pid1)).toBe(true);

    ws1.close();
    const deadline1 = Date.now() + 10_000;
    while (isPidAlive(pid1) && Date.now() < deadline1) {
      await Bun.sleep(20);
    }
    expect(isPidAlive(pid1)).toBe(false);

    // 2. Reconnect WS while still open and close server Scope -> child dies BEFORE dispose() finishes
    rmSync(pidFile, { force: true });
    const lines2: string[] = [];
    const ws2 = new WebSocket(`${wsBase}/ws/services/logs?service=redis&tail=20`, {
      protocols: [...servicesWsProtocols(token)],
      headers: { origin },
    } as never);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for ws2 lines")), 5000);
      ws2.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type: string; line?: string };
        if (msg.type === "line" && msg.line !== undefined) lines2.push(msg.line);
        if (lines2.length >= 1) {
          clearTimeout(timer);
          resolve();
        }
      };
      ws2.onerror = () => {
        clearTimeout(timer);
        reject(new Error("ws2 error"));
      };
    });
    const pid2 = Number(readFileSync(pidFile, "utf8").trim());
    expect(isPidAlive(pid2)).toBe(true);

    // Close server Scope WITHOUT closing ws2 first
    await env.dispose();
    expect(isPidAlive(pid2)).toBe(false);
    ws2.close();
  }, 15_000);

  test("rejects non-loopback Host headers, missing-label containers on reset, and reports WS error when container is missing", async () => {
    const { dir, mock, origin, token, post } = await setupMountedServices({
      name: "svc-extra-sec",
      services: { redis: {} },
    });
    const identity = await Effect.runPromise(resolveProjectIdentity(dir));
    const redisContainer = containerNameFor(identity, "redis");

    // 1. Non-loopback / mismatched Host header rejected (403)
    for (const badHost of ["evil.com:4310", "127.0.0.1:9999", "localhost.:4310"]) {
      expect(
        (
          await fetch(`${origin}/api/services/status`, {
            headers: { Host: badHost, Authorization: `Bearer ${token}`, Origin: origin },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${origin}/api/services/start`, {
            method: "POST",
            headers: { Host: badHost, Authorization: `Bearer ${token}`, Origin: origin },
            body: "{}",
          })
        ).status,
      ).toBe(403);
    }

    // 2. Container with missing ownership labels rejected on reset
    mock.state.containers.set(redisContainer, {
      Id: "unlabeled-cid",
      Name: `/${redisContainer}`,
      State: { Running: true, Status: "running" },
      Config: { Image: "redis:7.4-alpine", Labels: null },
    });
    const cRes = (await (
      await post("/api/services/reset/confirm", { service: "redis", volume: true })
    ).json()) as { confirmToken: string };
    const missingLabelReset = await post("/api/services/reset", {
      service: "redis",
      volume: true,
      confirmToken: cRes.confirmToken,
    });
    expect(missingLabelReset.status).toBe(403);
    expect((await missingLabelReset.json()) as { errorTag: string }).toMatchObject({
      errorTag: "ServicesSecurityError",
    });
    expect(mock.state.containers.has(redisContainer)).toBe(true);

    // 3. WS logs on missing container emits typed error frame (never fake empty end)
    mock.state.containers.delete(redisContainer);
    const wsBase = origin.replace("http", "ws");
    const wsMsgs: Array<{ type: string; errorTag?: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for WS error")), 5000);
      const ws = new WebSocket(`${wsBase}/ws/services/logs?service=redis&tail=10`, {
        protocols: [...servicesWsProtocols(token)],
        headers: { origin },
      } as never);
      ws.onmessage = (ev) => {
        wsMsgs.push(JSON.parse(String(ev.data)) as { type: string; errorTag?: string });
      };
      ws.onclose = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    expect(wsMsgs.some((m) => m.type === "error" && m.errorTag === "DockerUnavailableError")).toBe(
      true,
    );
    expect(wsMsgs.some((m) => m.type === "end")).toBe(false);
  });

  test("openEditor mounts /api/services* only when takten.json configures services and passes service names to client", async () => {
    const plainDir = createTempProject({ name: "plain-editor" });
    const plainEnv = await createEditorTestHost(plainDir);
    hosts.push(plainEnv);
    const plainEd = await openEditor(plainEnv.host, 0);
    try {
      const plainOrigin = new URL(plainEd.url).origin;
      expect(
        (
          await fetch(`${plainOrigin}/api/services/status`, {
            headers: { Authorization: `Bearer ${plainEd.token}`, Origin: plainOrigin },
          })
        ).status,
      ).toBe(404);
      const html = await (await fetch(plainOrigin)).text();
      const [, script] = /src="(\/code\/[^"]+)"/.exec(html) ?? [];
      const bundleText = await (await fetch(`${plainOrigin}${script}`)).text();
      expect(bundleText).toMatch(/services:\s*\[\]/);
    } finally {
      await plainEd.stop?.();
    }

    const svcDir = createTempProject({ name: "svc-editor", services: { redis: {} } });
    const svcEnv = await createEditorTestHost(svcDir);
    hosts.push(svcEnv);
    const svcEd = await openEditor(svcEnv.host, 0);
    try {
      const svcOrigin = new URL(svcEd.url).origin;
      // Mounted and protected by authGuard (missing Bearer -> 403, not 404!)
      expect((await fetch(`${svcOrigin}/api/services/status`)).status).toBe(403);
      const html = await (await fetch(svcOrigin)).text();
      const [, script] = /src="(\/code\/[^"]+)"/.exec(html) ?? [];
      const bundleText = await (await fetch(`${svcOrigin}${script}`)).text();
      expect(bundleText).toMatch(/services:\s*\[\s*"redis"\s*\]/);
    } finally {
      await svcEd.stop?.();
    }
  }, 30_000);

  test("bounds single-line log buffer to MAX_LOG_LINE_BYTES during multi-MiB streams without newlines and recovers on next line", async () => {
    const scriptDir = mkdtempSync(join(tmpdir(), "takten-fake-docker-bigline-"));
    tempDirs.push(scriptDir);
    const fakeDocker = join(scriptDir, "fake-docker.sh");
    writeFileSync(
      fakeDocker,
      `#!/bin/sh
if [ "$1" = "--host" ]; then shift 2; fi
if [ "$1" = "logs" ]; then
  dd if=/dev/zero bs=65536 count=48 2>/dev/null | tr '\\0' 'a'
  printf '\\nafter-overflow-line\\n'
  exit 0
fi
exit 1
`,
    );
    chmodSync(fakeDocker, 0o755);

    const layer = createFakeBinaryDockerRunnerLayer({ dockerBinary: fakeDocker });
    const lines: string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* DockerRunner;
        yield* runner.streamLogs("unix:///var/run/docker.sock", "cid-big", {
          tail: 10,
          follow: false,
          onLine: (line) => lines.push(line),
        });
      }).pipe(Effect.provide(layer)),
    );

    expect(lines).toHaveLength(2);
    expect(lines[0]!.length).toBeGreaterThan(MAX_LOG_LINE_BYTES);
    expect(lines[1]).toBe("after-overflow-line");
  });

  test("caps concurrent /ws/services/logs streams at MAX_CONCURRENT_LOG_STREAMS with 429 and releases slots on abort and close", async () => {
    const { mock, origin, token, post } = await setupMountedServices({
      name: "svc-ws-cap",
      services: { redis: {} },
    });
    expect((await post("/api/services/start", { service: "redis", approve: true })).status).toBe(
      200,
    );

    let cleanedUpCount = 0;
    const cleanupWaiters: Array<() => void> = [];
    mock.state.streamOverride = (_ep, _cname, options) =>
      Effect.sync(() => {
        options.onLine("ready");
      }).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(
          Effect.sync(() => {
            cleanedUpCount += 1;
            cleanupWaiters.shift()?.();
          }),
        ),
      );

    // Aborted non-WS upgrades that pass auth/schema must still release reserved slots (zero leak).
    for (let i = 0; i < MAX_CONCURRENT_LOG_STREAMS + 2; i++) {
      const nonWsRes = await fetch(`${origin}/ws/services/logs?service=redis&tail=10`, {
        headers: {
          Origin: origin,
          "Sec-WebSocket-Protocol": servicesWsProtocols(token).join(", "),
        },
      });
      expect(nonWsRes.status).toBe(426);
    }

    const wsBase = origin.replace("http", "ws");
    const openLogWs = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/ws/services/logs?service=redis&tail=10`, {
          protocols: [...servicesWsProtocols(token)],
          headers: { origin },
        } as never);
        const timer = setTimeout(() => reject(new Error("timeout waiting for ws line")), 3000);
        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as { type: string };
          if (msg.type === "line") {
            clearTimeout(timer);
            resolve(ws);
          }
        };
        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error("ws failed to open"));
        };
      });

    const sockets = await Promise.all(
      Array.from({ length: MAX_CONCURRENT_LOG_STREAMS }, () => openLogWs()),
    );
    expect(sockets).toHaveLength(MAX_CONCURRENT_LOG_STREAMS);

    // (N+1)-th upgrade returns 429 Too Many Requests with Cache-Control: no-store
    const overLimitRes = await fetch(`${origin}/ws/services/logs?service=redis&tail=10`, {
      headers: {
        Origin: origin,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Protocol": servicesWsProtocols(token).join(", "),
      },
    });
    expect(overLimitRes.status).toBe(429);
    expect(overLimitRes.headers.get("cache-control")).toBe("no-store");

    // Closing one stream immediately frees a slot for a new connection
    const waitCleanup = new Promise<void>((resolve) => cleanupWaiters.push(resolve));
    sockets[0]!.close();
    await waitCleanup;
    expect(cleanedUpCount).toBe(1);

    const replacement = await openLogWs();
    sockets[0] = replacement;

    for (const ws of sockets) {
      ws.close();
    }
  });

  test("clears buildingLayerEnv after transient Layer build failure so subsequent requests recover", async () => {
    const baseMock = createMockServicesLayer();
    let buildAttempts = 0;
    const flakyRunnerLayer = Layer.effect(
      DockerRunner,
      Effect.gen(function* () {
        buildAttempts += 1;
        if (buildAttempts === 1) {
          return yield* Effect.die(new Error("transient layer init error"));
        }
        return yield* DockerRunner;
      }),
    ).pipe(Layer.provide(baseMock.layer));
    const flakyLayer = Layer.mergeAll(flakyRunnerLayer, ServiceProber.live);

    const { origin, token } = await setupMountedServices(
      { name: "svc-flaky-layer", services: { redis: {} } },
      { servicesLayer: flakyLayer },
    );

    const first = await fetch(`${origin}/api/services/status`, {
      headers: { Authorization: `Bearer ${token}`, Origin: origin },
    });
    expect(first.status).toBe(500);
    expect(buildAttempts).toBe(1);

    const second = await fetch(`${origin}/api/services/status`, {
      headers: { Authorization: `Bearer ${token}`, Origin: origin },
    });
    expect(second.status).toBe(200);
    expect(buildAttempts).toBe(2);
  });

  test("sets stopped and cancels readers before SIGTERM/SIGKILL wait so no onLine fires during kill window", async () => {
    const scriptDir = mkdtempSync(join(tmpdir(), "takten-fake-docker-lifo-"));
    tempDirs.push(scriptDir);
    const fakeDocker = join(scriptDir, "fake-docker.sh");
    writeFileSync(
      fakeDocker,
      `#!/bin/sh
if [ "$1" = "--host" ]; then shift 2; fi
if [ "$1" = "logs" ]; then
  trap '' TERM
  printf 'before-interrupt\\n'
  while true; do
    sleep 0.02
    printf 'during-kill-window\\n'
  done
fi
exit 1
`,
    );
    chmodSync(fakeDocker, 0o755);

    const layer = createFakeBinaryDockerRunnerLayer({
      dockerBinary: fakeDocker,
      forceKillAfterMs: 160,
    });
    const linesBefore: string[] = [];
    const linesAfter: string[] = [];
    let interrupted = false;
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* DockerRunner;
        const fiber = yield* Effect.forkChild(
          runner.streamLogs("unix:///var/run/docker.sock", "cid-lifo", {
            tail: 10,
            follow: true,
            onLine: (line) => {
              if (interrupted) {
                linesAfter.push(line);
              } else {
                linesBefore.push(line);
                if (line === "before-interrupt") resolveReady();
              }
            },
          }),
        );
        yield* Effect.promise(() => ready);
        interrupted = true;
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(layer)),
    );

    expect(linesBefore).toContain("before-interrupt");
    expect(linesAfter).toEqual([]);
  });
});
