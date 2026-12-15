import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Config, Deferred, Effect, Exit, Fiber, Layer, Redacted } from "effect";

import { loadProject, type Project } from "../project";
import { DockerRunner, type DockerRunnerShape, minimalToolEnv, resolveLocalDaemon } from "./docker";
import {
  CustomServicesDisabledError,
  DockerUnavailableError,
  ServicesApprovalRequiredError,
  ServicesProbeError,
  ServicesResetConfirmationError,
  ServicesSecurityError,
  ServicesStateError,
} from "./errors";
import {
  readServicesEnv,
  servicesConfigLayer,
  servicesConfigProvider,
  servicesDown,
  servicesLogs,
  servicesReset,
  servicesStatus,
  servicesUp,
} from "./manager";
import { ServiceProber, type ServiceProbeSpec, signS3Request, waitForServiceReady } from "./probes";
import {
  buildSafeDockerRunArgs,
  containerNameFor,
  deriveCandidatePort,
  type InspectedContainer,
  type InspectedNetwork,
  type InspectedVolume,
  LABEL_CONFIG_HASH,
  LABEL_DAEMON_ID,
  LABEL_MANAGED,
  LABEL_PROJECT_DIR,
  LABEL_PROJECT_ID,
  LABEL_SERVICE,
  POSTGRES_INIT_SQL_CONTAINER_PATH,
  verifyContainerForReuse,
  verifyInitSqlFile,
  volumeNameFor,
} from "./security";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `engine-services-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function makeProject(
  prefix: string,
  config: Record<string, unknown>,
): Promise<{ readonly dir: string; readonly realDir: string; readonly project: Project }> {
  const dir = await makeTempDir(prefix);
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(join(dir, "src/main.ts"), "export {};\n", "utf8");
  await writeFile(
    join(dir, "takten.json"),
    `${JSON.stringify({ name: "test-game", ...config }, null, 2)}\n`,
    "utf8",
  );
  const project = await loadProject(dir);
  const realDir = await realpath(dir);
  return { dir, realDir, project };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

interface MockDockerState {
  readonly daemonId: string;
  readonly endpoint: string;
  readonly contextName: string;
  readonly dockerHost?: string;
  readonly dockerContext?: string;
  readonly calls: string[][];
  readonly containers: Map<string, InspectedContainer>;
  readonly volumes: Map<string, InspectedVolume>;
  readonly networks: Map<string, InspectedNetwork>;
  readonly failBindAttempts: Map<string, number>;
  readonly logLines: Map<string, string[]>;
  readonly execOverride?: (
    args: readonly string[],
  ) =>
    | Effect.Effect<
        { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
        DockerUnavailableError
      >
    | undefined;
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

function createMockDocker(
  overrides: Partial<
    Pick<
      MockDockerState,
      "daemonId" | "endpoint" | "contextName" | "dockerHost" | "dockerContext" | "execOverride"
    >
  > = {},
): {
  readonly state: MockDockerState;
  readonly layer: Layer.Layer<DockerRunner>;
} {
  const state: MockDockerState = {
    daemonId: overrides.daemonId ?? "daemon-local-1111",
    endpoint: overrides.endpoint ?? "unix:///var/run/docker.sock",
    contextName: overrides.contextName ?? "default",
    ...(overrides.dockerHost !== undefined ? { dockerHost: overrides.dockerHost } : {}),
    ...(overrides.dockerContext !== undefined ? { dockerContext: overrides.dockerContext } : {}),
    calls: [],
    containers: new Map(),
    volumes: new Map(),
    networks: new Map(),
    failBindAttempts: new Map(),
    logLines: new Map(),
    ...(overrides.execOverride !== undefined ? { execOverride: overrides.execOverride } : {}),
  };

  const runner: DockerRunnerShape = {
    hostDockerEnv: () =>
      Effect.succeed({
        dockerHost: state.dockerHost,
        dockerContext: state.dockerContext,
      }),
    realSocketPath: (socketPath) => Effect.succeed(socketPath),
    streamLogs: (_approvedEndpoint, containerName, options) =>
      Effect.sync(() => {
        for (const line of state.logLines.get(containerName) ?? []) {
          options.onLine(line);
        }
      }),
    exec: (args) => {
      state.calls.push([...args]);
      if (state.execOverride !== undefined) {
        const custom = state.execOverride(args);
        if (custom !== undefined) return custom;
      }

      // Strip leading `--host <endpoint>` when dispatching mock commands.
      let cmdArgs = [...args];
      if (cmdArgs[0] === "--host") {
        cmdArgs = cmdArgs.slice(2);
      }

      const [sub, sub2] = cmdArgs;

      if (sub === "context" && sub2 === "inspect") {
        return Effect.succeed({
          exitCode: 0,
          stdout: JSON.stringify([
            {
              Name: state.contextName,
              Endpoints: { docker: { Host: state.endpoint } },
            },
          ]),
          stderr: "",
        });
      }

      if (sub === "info") {
        return Effect.succeed({
          exitCode: 0,
          stdout: `${state.daemonId}\n`,
          stderr: "",
        });
      }

      if (sub === "network" && sub2 === "inspect") {
        const name = cmdArgs[2]!;
        const net = state.networks.get(name);
        if (net === undefined) {
          return Effect.succeed({
            exitCode: 1,
            stdout: "",
            stderr: `Error: No such network: ${name}`,
          });
        }
        return Effect.succeed({ exitCode: 0, stdout: JSON.stringify([net]), stderr: "" });
      }

      if (sub === "network" && sub2 === "create") {
        const name = cmdArgs[cmdArgs.length - 1]!;
        const driver = parseSingleFlag(cmdArgs, "--driver") ?? "bridge";
        state.networks.set(name, { Name: name, Driver: driver, Labels: parseLabels(cmdArgs) });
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
        if (vol === undefined) {
          return Effect.succeed({
            exitCode: 1,
            stdout: "",
            stderr: `Error: No such volume: ${name}`,
          });
        }
        return Effect.succeed({ exitCode: 0, stdout: JSON.stringify([vol]), stderr: "" });
      }

      if (sub === "volume" && sub2 === "create") {
        const name = cmdArgs[cmdArgs.length - 1]!;
        const driver = parseSingleFlag(cmdArgs, "--driver") ?? "local";
        state.volumes.set(name, {
          Name: name,
          Driver: driver,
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
        const filter = parseSingleFlag(cmdArgs, "--filter") ?? "";
        const prefix = filter.startsWith("label=") ? filter.slice("label=".length) : "";
        const [fKey, fVal] = prefix.split("=");
        const matching: string[] = [];
        for (const [name, vol] of state.volumes.entries()) {
          if (!fKey || vol.Labels?.[fKey] === fVal) {
            matching.push(name);
          }
        }
        return Effect.succeed({ exitCode: 0, stdout: matching.join("\n"), stderr: "" });
      }

      if (sub === "inspect" && cmdArgs[1] === "--type" && cmdArgs[2] === "container") {
        const name = cmdArgs[3]!;
        const container = state.containers.get(name);
        if (container === undefined) {
          return Effect.succeed({
            exitCode: 1,
            stdout: "",
            stderr: `Error: No such container: ${name}`,
          });
        }
        return Effect.succeed({ exitCode: 0, stdout: JSON.stringify([container]), stderr: "" });
      }

      if (sub === "ps") {
        const filter = parseSingleFlag(cmdArgs, "--filter") ?? "";
        const prefix = filter.startsWith("label=") ? filter.slice("label=".length) : "";
        const [fKey, fVal] = prefix.split("=");
        const matching: string[] = [];
        for (const [name, c] of state.containers.entries()) {
          if (!fKey || c.Config?.Labels?.[fKey] === fVal) {
            matching.push(name);
          }
        }
        return Effect.succeed({ exitCode: 0, stdout: matching.join("\n"), stderr: "" });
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
          const parts = pSpec.split(":");
          const hostIp = parts[0]!;
          const hostPort = parts[1]!;
          const containerPort = `${parts[2]!}/tcp`;
          portBindings[containerPort] = [{ HostIp: hostIp, HostPort: hostPort }];
        }
        const mounts: {
          Type: string;
          Name?: string;
          Source?: string;
          Destination: string;
          RW: boolean;
        }[] = [];
        for (const vSpec of parseFlagPairs(cmdArgs, "-v")) {
          const parts = vSpec.split(":");
          const src = parts[0]!;
          const dest = parts[1]!;
          const ro = parts[2] === "ro";
          if (src.startsWith("/")) {
            mounts.push({ Type: "bind", Source: src, Destination: dest, RW: !ro });
          } else {
            mounts.push({ Type: "volume", Name: src, Destination: dest, RW: !ro });
          }
        }
        for (const mSpec of parseFlagPairs(cmdArgs, "--mount")) {
          const kv: Record<string, string> = {};
          let ro = false;
          for (const part of mSpec.split(",")) {
            const eq = part.indexOf("=");
            if (eq > 0) {
              kv[part.slice(0, eq)] = part.slice(eq + 1);
            } else if (part === "readonly" || part === "ro") {
              ro = true;
            }
          }
          if (kv.type === "bind") {
            mounts.push({
              Type: "bind",
              Source: kv.source ?? "",
              Destination: kv.target ?? "",
              RW: !ro,
            });
          } else if (kv.type === "volume") {
            mounts.push({
              Type: "volume",
              Name: kv.source ?? "",
              Destination: kv.target ?? "",
              RW: !ro,
            });
          }
        }
        // Locate image (first positional argument after flags or immediately after `--`).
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

        const remainingFails = state.failBindAttempts.get(name) ?? 0;
        if (remainingFails > 0) {
          state.failBindAttempts.set(name, remainingFails - 1);
          // Simulate Docker leaving behind a created-but-stopped container on port bind failure.
          state.containers.set(name, {
            Id: `cid-${name}`,
            Name: `/${name}`,
            State: { Running: false, Status: "created" },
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
          });
          return Effect.succeed({
            exitCode: 125,
            stdout: "",
            stderr:
              "docker: Error response from daemon: Bind for 127.0.0.1:12345 failed: port is already allocated.",
          });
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
          NetworkSettings: {
            Ports: portBindings,
          },
          Mounts: mounts,
        });
        return Effect.succeed({ exitCode: 0, stdout: `cid-${name}\n`, stderr: "" });
      }

      if (sub === "start") {
        const name = cmdArgs[1]!;
        const c = state.containers.get(name);
        if (c === undefined) {
          return Effect.succeed({ exitCode: 1, stdout: "", stderr: `No such container: ${name}` });
        }
        state.containers.set(name, { ...c, State: { Running: true, Status: "running" } });
        return Effect.succeed({ exitCode: 0, stdout: `${name}\n`, stderr: "" });
      }

      if (sub === "rm") {
        const name = cmdArgs[cmdArgs.length - 1]!;
        state.containers.delete(name);
        return Effect.succeed({ exitCode: 0, stdout: `${name}\n`, stderr: "" });
      }

      if (sub === "logs") {
        const name = cmdArgs[cmdArgs.length - 1]!;
        return Effect.succeed({
          exitCode: 0,
          stdout: (state.logLines.get(name) ?? []).join("\n"),
          stderr: "",
        });
      }

      return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
    },
  };

  return { state, layer: Layer.succeed(DockerRunner, runner) };
}

function createMockProber(handler?: (spec: ServiceProbeSpec) => Effect.Effect<void, string>): {
  readonly probed: ServiceProbeSpec[];
  readonly layer: Layer.Layer<ServiceProber>;
} {
  const probed: ServiceProbeSpec[] = [];
  const layer = Layer.succeed(ServiceProber, {
    probeOnce: (spec) => {
      probed.push(spec);
      return handler ? handler(spec) : Effect.void;
    },
  });
  return { probed, layer };
}

describe("takten.json services & server schema", () => {
  test("accepts valid server + preset/custom services and fills pinned defaults", async () => {
    const { project } = await makeProject("schema-ok", {
      server: { entry: "src/server/index.ts" },
      services: {
        postgres: { initSql: "sql/init.sql" },
        redis: {},
        rustfs: { buckets: ["saves", "replays"] },
        custom: {
          mailpit: {
            image: "axllent/mailpit:v1.22.3",
            ports: { smtp: 1025, ui: 8025 },
            injectEnv: { SMTP_URL: "smtp://{{HOST}}:{{PORT_SMTP}}" },
            probe: { kind: "http", portKey: "ui", path: "/livez" },
          },
        },
      },
    });
    expect(project.config.server).toEqual({
      entry: "src/server/index.ts",
      migrationsDir: "db/migrations",
      apiPrefix: "/api",
      rpcPrefix: "/rpc",
      wsPrefix: "/rooms",
      watchDirs: ["src/server", "src/api", "src/shared"],
    });
    expect(project.config.services?.postgres?.version).toBe("17-alpine");
    expect(project.config.services?.redis?.version).toBe("7.4-alpine");
    expect(project.config.services?.rustfs?.version).toBe("1.0.4");
    expect(project.config.services?.custom?.mailpit?.probe).toEqual({
      kind: "http",
      portKey: "ui",
      path: "/livez",
      expectedStatus: 200,
    });
  });

  test("rejects :latest tags, protected injectEnv keys, and preset name collisions", async () => {
    const latestDir = await makeTempDir("latest");
    await writeFile(
      join(latestDir, "takten.json"),
      JSON.stringify({ name: "test-game", services: { postgres: { version: "latest" } } }),
    );
    await expect(loadProject(latestDir)).rejects.toThrow(":latest");

    const envDir = await makeTempDir("forbidden-env");
    await writeFile(
      join(envDir, "takten.json"),
      JSON.stringify({
        name: "test-game",
        services: {
          custom: {
            helper: {
              image: "alpine:3.21",
              ports: { web: 8080 },
              injectEnv: { LD_PRELOAD: "/tmp/evil.so" },
              probe: { kind: "tcp", portKey: "web" },
            },
          },
        },
      }),
    );
    await expect(loadProject(envDir)).rejects.toThrow("protected host environment variable");

    const collideDir = await makeTempDir("preset-collide");
    await writeFile(
      join(collideDir, "takten.json"),
      JSON.stringify({
        name: "test-game",
        services: {
          custom: {
            rustfs: {
              image: "rustfs/rustfs:1.0.4",
              ports: { api: 9000 },
              probe: { kind: "tcp", portKey: "api" },
            },
          },
        },
      }),
    );
    await expect(loadProject(collideDir)).rejects.toThrow("built-in service preset");

    const legacyMinioDir = await makeTempDir("legacy-minio");
    await writeFile(
      join(legacyMinioDir, "takten.json"),
      JSON.stringify({
        name: "test-game",
        services: {
          minio: { buckets: ["assets"] },
        },
      }),
    );
    await expect(loadProject(legacyMinioDir)).rejects.toThrow("takten.json is invalid");
  });
});

describe("zero-Docker silence & minimalToolEnv", () => {
  test("project without services executes zero docker commands", async () => {
    const { project } = await makeProject("no-services", {});
    const docker = createMockDocker();
    const prober = createMockProber();
    const envLayer = Layer.mergeAll(docker.layer, prober.layer);

    const up = await Effect.runPromise(servicesUp(project).pipe(Effect.provide(envLayer)));
    const status = await Effect.runPromise(
      servicesStatus(project).pipe(Effect.provide(docker.layer)),
    );
    const down = await Effect.runPromise(servicesDown(project).pipe(Effect.provide(docker.layer)));
    const reset = await Effect.runPromise(
      servicesReset(project).pipe(Effect.provide(docker.layer)),
    );
    const provider = await Effect.runPromise(servicesConfigProvider(project));

    expect(up.configured).toBe(false);
    expect(status.configured).toBe(false);
    expect(down.configured).toBe(false);
    expect(reset.configured).toBe(false);
    expect(provider).toBeDefined();
    expect(docker.state.calls).toHaveLength(0);
    expect(prober.probed).toHaveLength(0);
  });

  test("minimalToolEnv strictly allowlists host variables and drops secrets", () => {
    const env = minimalToolEnv({
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/Users/dev",
      DOCKER_CONFIG: "/Users/dev/.docker",
      DOCKER_HOST: "tcp://remote:2375",
      OPENAI_API_KEY: "sk-secret",
      DATABASE_URL: "postgres://prod:secret@db/prod",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
    });
    expect(env).toEqual({
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/Users/dev",
      DOCKER_CONFIG: "/Users/dev/.docker",
    });
  });
});

describe("local-only Docker daemon enforcement & diagnostics", () => {
  test("rejects remote DOCKER_HOST and remote docker context", async () => {
    const remoteHost = createMockDocker({ dockerHost: "tcp://10.0.0.42:2375" });
    const exit1 = await Effect.runPromiseExit(
      resolveLocalDaemon().pipe(Effect.provide(remoteHost.layer)),
    );
    expect(Exit.isFailure(exit1)).toBe(true);
    const err1 = Exit.isFailure(exit1)
      ? (exit1.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(err1).toBeInstanceOf(DockerUnavailableError);
    expect((err1 as DockerUnavailableError).reason).toBe("remote-daemon");

    const remoteCtx = createMockDocker({
      contextName: "prod-ssh",
      endpoint: "ssh://deploy@prod.example.com",
    });
    const exit2 = await Effect.runPromiseExit(
      resolveLocalDaemon().pipe(Effect.provide(remoteCtx.layer)),
    );
    expect(Exit.isFailure(exit2)).toBe(true);
    const err2 = Exit.isFailure(exit2)
      ? (exit2.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(err2).toBeInstanceOf(DockerUnavailableError);
    expect((err2 as DockerUnavailableError).reason).toBe("remote-daemon");
  });

  test("classifies unreachable daemon and permission denied with actionable guidance", async () => {
    const unreachable = createMockDocker({
      execOverride: (args) =>
        args.includes("info")
          ? Effect.succeed({
              exitCode: 1,
              stdout: "",
              stderr:
                "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
            })
          : undefined,
    });
    const exit1 = await Effect.runPromiseExit(
      resolveLocalDaemon().pipe(Effect.provide(unreachable.layer)),
    );
    expect(Exit.isFailure(exit1)).toBe(true);
    const err1 = Exit.isFailure(exit1)
      ? (exit1.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect((err1 as DockerUnavailableError).reason).toBe("daemon-unreachable");

    const permDenied = createMockDocker({
      execOverride: (args) =>
        args.includes("info")
          ? Effect.succeed({
              exitCode: 1,
              stdout: "",
              stderr: "permission denied while trying to connect to the Docker daemon socket",
            })
          : undefined,
    });
    const exit2 = await Effect.runPromiseExit(
      resolveLocalDaemon().pipe(Effect.provide(permDenied.layer)),
    );
    expect(Exit.isFailure(exit2)).toBe(true);
    const err2 = Exit.isFailure(exit2)
      ? (exit2.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect((err2 as DockerUnavailableError).reason).toBe("permission-denied");
  });
});

describe("approval, credential-first persistence, port retry, & ConfigProvider", () => {
  test("requires first-run approval, persists 0o600 secrets before containers, strips secrets from state/status, and feeds ConfigProvider", async () => {
    const { realDir, project } = await makeProject("full-flow", {
      services: {
        postgres: { version: "17-alpine" },
        redis: { version: "7.4-alpine" },
        rustfs: { version: "1.0.4", buckets: ["assets"] },
      },
    });
    const approvalFile = join(await makeTempDir("approvals"), "approvals.json");
    const docker = createMockDocker();
    const prober = createMockProber();
    const envLayer = Layer.mergeAll(docker.layer, prober.layer);

    // 1. Blocked before explicit approval (zero containers created).
    const denied = await Effect.runPromiseExit(
      servicesUp(project, { approvalFile }).pipe(Effect.provide(envLayer)),
    );
    expect(Exit.isFailure(denied)).toBe(true);
    const deniedErr = Exit.isFailure(denied)
      ? (denied.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(deniedErr).toBeInstanceOf(ServicesApprovalRequiredError);
    expect(docker.state.containers.size).toBe(0);

    // 2. Approved run succeeds; every docker command carries explicit `--host <approvedEndpoint>`.
    const report = await Effect.runPromise(
      servicesUp(project, {
        approve: true,
        approvalFile,
        hostEnv: { REDIS_URL: "redis://custom-override:6379" },
      }).pipe(Effect.provide(envLayer)),
    );
    expect(report.configured).toBe(true);
    expect(report.services.map((s) => s.name)).toEqual(["postgres", "redis", "rustfs"]);
    expect(report.overriddenEnvKeys).toEqual(["REDIS_URL"]);
    expect(prober.probed.map((p) => p.kind)).toEqual(["postgres", "redis", "rustfs"]);

    const runCalls = docker.state.calls.filter((c) => c.includes("run"));
    expect(runCalls).toHaveLength(3);
    for (const call of runCalls) {
      expect(call[0]).toBe("--host");
      expect(call[1]).toBe(docker.state.endpoint);
      expect(call).toContain("--cap-drop=ALL");
      expect(call).toContain("--security-opt=no-new-privileges:true");
      expect(call).toContain("--pids-limit=256");
    }
    const rustfsRunCall = runCalls.find((call) => call.includes("rustfs/rustfs:1.0.4"));
    expect(rustfsRunCall).toBeDefined();
    expect(parseSingleFlag(rustfsRunCall!, "--user")).toBe("10001:10001");
    expect(parseFlagPairs(rustfsRunCall!, "--cap-add")).toEqual([]);
    expect(rustfsRunCall).not.toContain("--privileged");

    // 3. Check 0o600 permissions on secrets & env files and ZERO plaintext secrets in state & status.
    const secretsPath = join(realDir, ".takten", "services.secrets.json");
    const envPath = join(realDir, ".takten", "services.env");
    const statePath = join(realDir, ".takten", "services.state.json");
    const secretsJson = JSON.parse(await readFile(secretsPath, "utf8")) as {
      postgres: { password: string };
      redis: { password: string };
      rustfs: { accessKey: string; secretKey: string };
    };
    const stateText = await readFile(statePath, "utf8");
    const status = await Effect.runPromise(
      servicesStatus(project).pipe(Effect.provide(docker.layer)),
    );
    const statusText = JSON.stringify(status);

    expect((await stat(secretsPath)).mode & 0o777).toBe(0o600);
    expect((await stat(envPath)).mode & 0o777).toBe(0o600);
    for (const secret of [
      secretsJson.postgres.password,
      secretsJson.redis.password,
      secretsJson.rustfs.secretKey,
    ]) {
      expect(stateText).not.toContain(secret);
      expect(statusText).not.toContain(secret);
    }

    // 4. Subsequent `up` without `--approve` reuses persisted approval & running containers.
    const report2 = await Effect.runPromise(
      servicesUp(project, { approvalFile }).pipe(Effect.provide(envLayer)),
    );
    expect(report2.services.every((s) => s.action === "reused")).toBe(true);

    // 5. `servicesConfigProvider` feeds `Config.Redacted` and respects host env precedence.
    const layer = servicesConfigLayer(project, {
      hostEnv: { REDIS_URL: "redis://override-host:6379" },
    });
    const loaded = await Effect.runPromise(
      Effect.gen(function* () {
        const dbUrl = yield* Config.Redacted("DATABASE_URL");
        const redisUrl = yield* Config.Redacted("REDIS_URL");
        const s3Secret = yield* Config.Redacted("S3_SECRET_KEY");
        return {
          dbUrl: Redacted.value(dbUrl),
          redisUrl: Redacted.value(redisUrl),
          s3Secret: Redacted.value(s3Secret),
        };
      }).pipe(Effect.provide(layer)),
    );
    expect(loaded.dbUrl).toContain(encodeURIComponent(secretsJson.postgres.password));
    expect(loaded.redisUrl).toBe("redis://override-host:6379");
    expect(loaded.s3Secret).toBe(secretsJson.rustfs.secretKey);
  });

  test("credential-first: probe failure cleans up container while preserving identical persisted secrets for retry", async () => {
    const { realDir, project } = await makeProject("probe-retry", {
      services: { redis: {} },
    });
    const approvalFile = join(await makeTempDir("approvals-retry"), "approvals.json");
    const docker = createMockDocker();
    let shouldFail = true;
    const prober = createMockProber(() =>
      shouldFail ? Effect.fail("still booting") : Effect.void,
    );
    const envLayer = Layer.mergeAll(docker.layer, prober.layer);

    const first = await Effect.runPromiseExit(
      servicesUp(project, {
        approve: true,
        approvalFile,
        probeTimeoutMs: 250,
      }).pipe(Effect.provide(envLayer)),
    );
    expect(Exit.isFailure(first)).toBe(true);
    const err = Exit.isFailure(first)
      ? (first.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(err).toBeInstanceOf(ServicesProbeError);
    // Container cleaned up, but secrets file already persisted!
    expect(docker.state.containers.size).toBe(0);
    const firstSecrets = await readFile(join(realDir, ".takten", "services.secrets.json"), "utf8");

    shouldFail = false;
    await Effect.runPromise(servicesUp(project, { approvalFile }).pipe(Effect.provide(envLayer)));
    const secondSecrets = await readFile(join(realDir, ".takten", "services.secrets.json"), "utf8");
    expect(secondSecrets).toBe(firstSecrets);
  });

  test("deterministic non-colliding ports across projects and bind-conflict retry", async () => {
    const { project: p1 } = await makeProject("proj-a", { services: { redis: {} } });
    const { project: p2 } = await makeProject("proj-b", { services: { redis: {} } });
    const port1 = deriveCandidatePort(p1.root, "redis", "redis", 0);
    const port2 = deriveCandidatePort(p2.root, "redis", "redis", 0);
    expect(port1).toBeGreaterThanOrEqual(20_000);
    expect(port1).toBeLessThan(60_000);
    expect(port1).not.toBe(port2);

    const approvalFile = join(await makeTempDir("approvals-bind"), "approvals.json");
    const docker = createMockDocker();
    const prober = createMockProber();
    const envLayer = Layer.mergeAll(docker.layer, prober.layer);

    const id1 = (await Effect.runPromise(servicesStatus(p1).pipe(Effect.provide(docker.layer))))
      .projectId!;
    const cName = containerNameFor(
      { projectRealPath: p1.root, projectId: id1, shortId: id1.slice(0, 12), networkName: "" },
      "redis",
    );
    // Fail first 2 daemon bind attempts with `port is already allocated`.
    docker.state.failBindAttempts.set(cName, 2);

    const report = await Effect.runPromise(
      servicesUp(p1, { approve: true, approvalFile }).pipe(Effect.provide(envLayer)),
    );
    expect(report.services[0]?.ports.redis).toBe(deriveCandidatePort(id1, "redis", "redis", 2));
  });

  test("blocks custom services without --allow-custom-services", async () => {
    const { project } = await makeProject("custom-gate", {
      services: {
        custom: {
          nats: {
            image: "nats:2.10-alpine",
            ports: { client: 4222 },
            probe: { kind: "tcp", portKey: "client" },
          },
        },
      },
    });
    const docker = createMockDocker();
    const prober = createMockProber();
    const exit = await Effect.runPromiseExit(
      servicesUp(project, { approve: true }).pipe(
        Effect.provide(Layer.mergeAll(docker.layer, prober.layer)),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const err = Exit.isFailure(exit)
      ? (exit.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(err).toBeInstanceOf(CustomServicesDisabledError);
    expect(docker.state.calls).toHaveLength(0);
  });
});

describe("security boundaries: symlinks, initSql, git-tracked secrets, & tamper checks", () => {
  test("rejects symlinked .takten/ directory and symlinked/directory initSql", async () => {
    const outsideDir = await makeTempDir("outside-engine");
    const { dir, project } = await makeProject("symlink-engine", { services: { redis: {} } });
    await symlink(outsideDir, join(dir, ".takten"));
    const approvalFile = join(await makeTempDir("approvals-sym"), "approvals.json");
    const docker = createMockDocker();
    const prober = createMockProber();

    const exit = await Effect.runPromiseExit(
      servicesUp(project, { approve: true, approvalFile }).pipe(
        Effect.provide(Layer.mergeAll(docker.layer, prober.layer)),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const err = Exit.isFailure(exit)
      ? (exit.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(err).toBeInstanceOf(ServicesSecurityError);
    expect((err as ServicesSecurityError).reason).toBe("symlink-path");

    // Symlinked initSql pointing outside project is rejected before any Docker call.
    const outsideSql = join(outsideDir, "evil.sql");
    await writeFile(outsideSql, "SELECT 1;\n");
    const { dir: pgDir, project: pgProject } = await makeProject("symlink-sql", {
      services: { postgres: { initSql: "sql/init.sql" } },
    });
    await mkdir(join(pgDir, "sql"));
    await symlink(outsideSql, join(pgDir, "sql/init.sql"));
    const docker2 = createMockDocker();
    const exit2 = await Effect.runPromiseExit(
      servicesUp(pgProject, { approve: true, approvalFile }).pipe(
        Effect.provide(Layer.mergeAll(docker2.layer, prober.layer)),
      ),
    );
    expect(Exit.isFailure(exit2)).toBe(true);
    const err2 = Exit.isFailure(exit2)
      ? (exit2.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(err2).toBeInstanceOf(ServicesSecurityError);
    expect((err2 as ServicesSecurityError).reason).toBe("symlink-path");
    expect(docker2.state.calls).toHaveLength(0);
  });

  test("rejects Git-tracked .takten/services.secrets.json", async () => {
    const { dir, project } = await makeProject("git-tracked", { services: { redis: {} } });
    await mkdir(join(dir, ".takten"));
    await writeFile(join(dir, ".takten/services.secrets.json"), "{}\n");
    // Initialize a temporary git repo and force-add the secrets file to index.
    const runGit = async (args: string[]) => {
      const proc = Bun.spawn(["git", "-C", dir, ...args], {
        env: minimalToolEnv(),
        stdout: "pipe",
        stderr: "pipe",
      });
      await proc.exited;
    };
    await runGit(["init"]);
    await runGit(["add", "-f", ".takten/services.secrets.json"]);

    const approvalFile = join(await makeTempDir("approvals-git"), "approvals.json");
    const docker = createMockDocker();
    const prober = createMockProber();
    const exit = await Effect.runPromiseExit(
      servicesUp(project, { approve: true, approvalFile }).pipe(
        Effect.provide(Layer.mergeAll(docker.layer, prober.layer)),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const err = Exit.isFailure(exit)
      ? (exit.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(err).toBeInstanceOf(ServicesSecurityError);
    expect((err as ServicesSecurityError).reason).toBe("git-tracked-secrets");
  });

  test("refuses tampered containers/volumes and enforces reset --volume --yes", async () => {
    const { realDir, project } = await makeProject("tamper-and-reset", {
      services: { redis: {} },
    });
    const approvalFile = join(await makeTempDir("approvals-tamper"), "approvals.json");
    const docker = createMockDocker();
    const prober = createMockProber();
    const envLayer = Layer.mergeAll(docker.layer, prober.layer);

    const up = await Effect.runPromise(
      servicesUp(project, { approve: true, approvalFile }).pipe(Effect.provide(envLayer)),
    );
    const cName = up.services[0]!.containerName;
    const vName = up.services[0]!.volumeName!;

    // Reset with --volume without --yes must fail before touching Docker.
    const callCountBefore = docker.state.calls.length;
    const resetDenied = await Effect.runPromiseExit(
      servicesReset(project, { volume: true, yes: false }).pipe(Effect.provide(docker.layer)),
    );
    expect(Exit.isFailure(resetDenied)).toBe(true);
    const resetErr = Exit.isFailure(resetDenied)
      ? (resetDenied.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(resetErr).toBeInstanceOf(ServicesResetConfirmationError);
    expect(docker.state.calls.length).toBe(callCountBefore);

    // Logs stream redacts persisted Redis password.
    const secrets = JSON.parse(
      await readFile(join(realDir, ".takten/services.secrets.json"), "utf8"),
    ) as { redis: { password: string } };
    docker.state.logLines.set(cName, [
      `booted with token ${secrets.redis.password}`,
      `url redis://user:${secrets.redis.password}@127.0.0.1:6379`,
    ]);
    const collectedLogs: string[] = [];
    await Effect.runPromise(
      servicesLogs(project, "redis", { onLine: (line) => collectedLogs.push(line) }).pipe(
        Effect.provide(docker.layer),
      ),
    );
    expect(collectedLogs.join("\n")).not.toContain(secrets.redis.password);
    expect(collectedLogs[0]).toContain("<redacted>");

    // Down removes container & unused network while preserving volume.
    const down = await Effect.runPromise(servicesDown(project).pipe(Effect.provide(docker.layer)));
    expect(down.removedContainers).toEqual([cName]);
    expect(down.networkRemoved).toBe(true);
    expect(docker.state.volumes.has(vName)).toBe(true);

    // Tampered container (Privileged: true) is refused by `up` and flagged `tampered` by `status`.
    const identity = await Effect.runPromise(
      servicesStatus(project).pipe(Effect.provide(docker.layer)),
    );
    docker.state.containers.set(cName, {
      Id: "evil",
      Name: `/${cName}`,
      State: { Running: true, Status: "running" },
      Config: {
        Image: "redis:7.4-alpine",
        Labels: {
          [LABEL_MANAGED]: "true",
          [LABEL_PROJECT_ID]: identity.projectId!,
          [LABEL_PROJECT_DIR]: realDir,
          [LABEL_DAEMON_ID]: docker.state.daemonId,
          [LABEL_SERVICE]: "redis",
          [LABEL_CONFIG_HASH]: "any",
        },
      },
      HostConfig: {
        Privileged: true,
        NetworkMode: `takten-${identity.projectId!.slice(0, 12)}`,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges:true"],
        PortBindings: { "6379/tcp": [{ HostIp: "127.0.0.1", HostPort: "25000" }] },
      },
      Mounts: [{ Type: "volume", Name: vName, Destination: "/data", RW: true }],
    });

    const statusTampered = await Effect.runPromise(
      servicesStatus(project).pipe(Effect.provide(docker.layer)),
    );
    expect(statusTampered.services[0]?.status).toBe("tampered");

    const upTampered = await Effect.runPromiseExit(
      servicesUp(project, { approvalFile }).pipe(Effect.provide(envLayer)),
    );
    expect(Exit.isFailure(upTampered)).toBe(true);
    const tamperErr = Exit.isFailure(upTampered)
      ? (upTampered.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(tamperErr).toBeInstanceOf(ServicesSecurityError);
    expect((tamperErr as ServicesSecurityError).reason).toBe("tampered-resource");

    // Clean up tampered container from mock and verify `reset --volume --yes` deletes owned volume.
    docker.state.containers.delete(cName);
    // Add an orphan volume to verify `status` detects it.
    const orphanVol = volumeNameFor(
      {
        projectRealPath: realDir,
        projectId: identity.projectId!,
        shortId: identity.projectId!.slice(0, 12),
        networkName: "",
      },
      "old-service",
    );
    docker.state.volumes.set(orphanVol, {
      Name: orphanVol,
      Driver: "local",
      Labels: {
        [LABEL_MANAGED]: "true",
        [LABEL_PROJECT_ID]: identity.projectId!,
        [LABEL_PROJECT_DIR]: realDir,
        [LABEL_DAEMON_ID]: docker.state.daemonId,
        [LABEL_SERVICE]: "old-service",
      },
      Options: null,
    });
    const statusWithOrphan = await Effect.runPromise(
      servicesStatus(project).pipe(Effect.provide(docker.layer)),
    );
    expect(statusWithOrphan.orphanVolumes).toEqual([orphanVol]);

    const resetDone = await Effect.runPromise(
      servicesReset(project, { volume: true, yes: true }).pipe(Effect.provide(docker.layer)),
    );
    expect(resetDone.removedVolumes).toEqual([vName, orphanVol]);
    expect(docker.state.volumes.size).toBe(0);
  });
});

describe("Wave C-2 review regression suite (#1, #5, #8, #9, #10, #11)", () => {
  test("#1: rejects leading-dash OCI image refs, terminates docker run options with --, and rejects mount delimiter chars in initSql", async () => {
    const dashDir = await makeTempDir("dash-img");
    await mkdir(join(dashDir, "src"), { recursive: true });
    await mkdir(join(dashDir, "assets"), { recursive: true });
    await writeFile(join(dashDir, "src/main.ts"), "export {};\n");
    await writeFile(
      join(dashDir, "takten.json"),
      JSON.stringify({
        name: "test-game",
        services: {
          custom: {
            evil: {
              image: "--privileged:1.0",
              ports: { web: 8080 },
              probe: { kind: "tcp", portKey: "web" },
            },
          },
        },
      }),
    );
    await expect(loadProject(dashDir)).rejects.toThrow('cannot start with "-"');

    const args = buildSafeDockerRunArgs({
      containerName: "c1",
      image: "ghcr.io/org/app:1.2.3",
      networkName: "net1",
      memoryLimit: "256m",
      labels: { [LABEL_MANAGED]: "true" },
      ports: [{ hostPort: 25000, containerPort: 8080 }],
      volume: { name: "vol1", containerPath: "/data" },
      initSql: { hostPath: "/tmp/safe/init.sql", containerPath: POSTGRES_INIT_SQL_CONTAINER_PATH },
      env: { FOO: "bar" },
      command: ["--flag-for-app"],
    });
    const termIdx = args.indexOf("--");
    expect(termIdx).toBeGreaterThan(0);
    expect(args[termIdx + 1]).toBe("ghcr.io/org/app:1.2.3");
    expect(args[termIdx + 2]).toBe("--flag-for-app");
    expect(args).toContain(
      `type=bind,source=/tmp/safe/init.sql,target=${POSTGRES_INIT_SQL_CONTAINER_PATH},readonly`,
    );

    const { dir, realDir } = await makeProject("comma-sql", {});
    await mkdir(join(dir, "sql"), { recursive: true });
    await writeFile(join(dir, "sql/a,readonly=false.sql"), "SELECT 1;\n");
    const badSql = await Effect.runPromiseExit(
      verifyInitSqlFile(realDir, "sql/a,readonly=false.sql"),
    );
    expect(Exit.isFailure(badSql)).toBe(true);
    const sqlErr = Exit.isFailure(badSql)
      ? (badSql.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(sqlErr).toBeInstanceOf(ServicesSecurityError);
    expect((sqlErr as ServicesSecurityError).reason).toBe("unsafe-mount");
  });

  test("#5: Postgres 17 mounts /var/lib/postgresql/data, Postgres 18 mounts /var/lib/postgresql, and unsupported majors are rejected", async () => {
    const approvalFile = join(await makeTempDir("approvals-pg"), "approvals.json");
    const { project: pg17 } = await makeProject("pg17", {
      services: { postgres: { version: "17-alpine" } },
    });
    const docker17 = createMockDocker();
    const prober17 = createMockProber();
    const up17 = await Effect.runPromise(
      servicesUp(pg17, { approve: true, approvalFile }).pipe(
        Effect.provide(Layer.mergeAll(docker17.layer, prober17.layer)),
      ),
    );
    const c17 = docker17.state.containers.get(up17.services[0]!.containerName)!;
    expect(c17.Mounts).toEqual([
      expect.objectContaining({
        Type: "volume",
        Destination: "/var/lib/postgresql/data",
      }),
    ]);

    const { project: pg18 } = await makeProject("pg18", {
      services: { postgres: { version: "18-alpine" } },
    });
    const docker18 = createMockDocker();
    const prober18 = createMockProber();
    const up18 = await Effect.runPromise(
      servicesUp(pg18, { approve: true, approvalFile }).pipe(
        Effect.provide(Layer.mergeAll(docker18.layer, prober18.layer)),
      ),
    );
    const c18 = docker18.state.containers.get(up18.services[0]!.containerName)!;
    expect(c18.Mounts).toEqual([
      expect.objectContaining({
        Type: "volume",
        Destination: "/var/lib/postgresql",
      }),
    ]);

    const pg19Dir = await makeTempDir("pg19");
    await mkdir(join(pg19Dir, "src"), { recursive: true });
    await mkdir(join(pg19Dir, "assets"), { recursive: true });
    await writeFile(join(pg19Dir, "src/main.ts"), "export {};\n");
    await writeFile(
      join(pg19Dir, "takten.json"),
      JSON.stringify({ name: "test-game", services: { postgres: { version: "19-alpine" } } }),
    );
    await expect(loadProject(pg19Dir)).rejects.toThrow("supported Postgres major versions");
  });

  test("#8: interrupting servicesUp mid-readiness rolls back the newly created container and network", async () => {
    const { project } = await makeProject("interrupt-rollback", {
      services: { redis: {} },
    });
    const approvalFile = join(await makeTempDir("approvals-int"), "approvals.json");
    const docker = createMockDocker();

    await Effect.runPromise(
      Effect.gen(function* () {
        const probeStarted = yield* Deferred.make<void>();
        const holdProbe = yield* Deferred.make<void>();
        const prober = Layer.succeed(ServiceProber, {
          probeOnce: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(probeStarted, undefined);
              yield* Deferred.await(holdProbe);
            }),
        });

        const fiber = yield* servicesUp(project, { approve: true, approvalFile }).pipe(
          Effect.provide(Layer.mergeAll(docker.layer, prober)),
          Effect.forkChild,
        );
        yield* Deferred.await(probeStarted);
        expect(docker.state.containers.size).toBe(1);

        yield* Fiber.interrupt(fiber);
      }),
    );

    expect(docker.state.containers.size).toBe(0);
    expect(docker.state.networks.size).toBe(0);
    expect(docker.state.calls.some((args) => args.includes("rm"))).toBe(true);
  });

  test("#8b: state.json publish failure rolls back containers, network, and removes/restores services.env", async () => {
    const approvalFile = join(await makeTempDir("approvals-env-rb"), "approvals.json");
    const outsideTarget = join(await makeTempDir("outside-state"), "state.json");
    await writeFile(outsideTarget, "{}\n");

    // Case A: fresh start with no prior services.env — state.json write fails -> removes newly written services.env.
    const { dir, realDir, project } = await makeProject("state-fail-fresh", {
      services: { redis: {} },
    });
    const docker = createMockDocker();
    const prober = createMockProber(() =>
      // Plant a symlink at `.takten/services.state.json` during readiness so env writes first and state fails.
      Effect.promise(async () => {
        await symlink(outsideTarget, join(dir, ".takten", "services.state.json"));
      }),
    );

    const exit = await Effect.runPromiseExit(
      servicesUp(project, { approve: true, approvalFile }).pipe(
        Effect.provide(Layer.mergeAll(docker.layer, prober.layer)),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const err = Exit.isFailure(exit)
      ? (exit.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(err).toBeInstanceOf(ServicesSecurityError);
    expect(docker.state.containers.size).toBe(0);
    expect(docker.state.networks.size).toBe(0);
    expect(await Bun.file(join(realDir, ".takten", "services.env")).exists()).toBe(false);

    // Case B: prior services.env exists — second service fails at state.json write -> restores prior services.env.
    const {
      dir: dirB,
      realDir: realDirB,
      project: projectB,
    } = await makeProject("state-fail-restore", {
      services: { redis: {}, postgres: {} },
    });
    const dockerB = createMockDocker();
    const okProber = createMockProber();
    await Effect.runPromise(
      servicesUp(projectB, { service: "redis", approve: true, approvalFile }).pipe(
        Effect.provide(Layer.mergeAll(dockerB.layer, okProber.layer)),
      ),
    );
    const envBefore = await readFile(join(realDirB, ".takten", "services.env"), "utf8");
    expect(envBefore).toContain("REDIS_URL=");
    expect(envBefore).not.toContain("DATABASE_URL=");

    const sabotageProber = createMockProber(() =>
      Effect.promise(async () => {
        await rm(join(dirB, ".takten", "services.state.json"), { force: true });
        await symlink(outsideTarget, join(dirB, ".takten", "services.state.json"));
      }),
    );
    const exitB = await Effect.runPromiseExit(
      servicesUp(projectB, { service: "postgres", approvalFile }).pipe(
        Effect.provide(Layer.mergeAll(dockerB.layer, sabotageProber.layer)),
      ),
    );
    expect(Exit.isFailure(exitB)).toBe(true);
    // Postgres container rolled back, Redis container kept, and services.env restored to exact prior contents!
    expect(dockerB.state.containers.size).toBe(1);
    const envAfter = await readFile(join(realDirB, ".takten", "services.env"), "utf8");
    expect(envAfter).toBe(envBefore);
  });

  test("#8c: interrupting servicesUp right at the env/state publish boundary never leaves split-brain services.env", async () => {
    const approvalFile = join(await makeTempDir("approvals-env-int"), "approvals.json");
    const { realDir, project } = await makeProject("publish-boundary-int", {
      services: { redis: {} },
    });
    const docker = createMockDocker();

    await Effect.runPromise(
      Effect.gen(function* () {
        const probeReturned = yield* Deferred.make<void>();
        const prober = Layer.succeed(ServiceProber, {
          probeOnce: () => Deferred.succeed(probeReturned, undefined).pipe(Effect.asVoid),
        });

        const fiber = yield* servicesUp(project, { approve: true, approvalFile }).pipe(
          Effect.provide(Layer.mergeAll(docker.layer, prober)),
          Effect.forkChild,
        );
        yield* Deferred.await(probeReturned);
        // Interrupt right as servicesUp transitions from readiness probe into env/state publication.
        yield* Fiber.interrupt(fiber);
      }),
    );

    // Wait briefly so any orphaned async rename (if the bug existed) would have landed.
    await Bun.sleep(50);

    const envExists = await Bun.file(join(realDir, ".takten", "services.env")).exists();
    const stateExists = await Bun.file(join(realDir, ".takten", "services.state.json")).exists();
    const containersRunning = docker.state.containers.size;

    // Must be either cleanly rolled back (0 containers, no env/state) OR cleanly committed (1 container, both env & state).
    if (containersRunning === 0) {
      expect(envExists).toBe(false);
      expect(stateExists).toBe(false);
    } else {
      expect(containersRunning).toBe(1);
      expect(envExists).toBe(true);
      expect(stateExists).toBe(true);
    }
  });

  test("#9: Git guard fails closed on broken .git (exit 128) and empty .takten/.gitignore", async () => {
    const approvalFile = join(await makeTempDir("approvals-git9"), "approvals.json");
    const prober = createMockProber();

    // Case A: corrupted .git file causes `git ls-files` to exit 128 -> must fail closed.
    const { dir: brokenDir, project: brokenProject } = await makeProject("broken-git", {
      services: { redis: {} },
    });
    await writeFile(join(brokenDir, ".git"), "gitdir: /nonexistent/broken/gitdir\n");
    const dockerA = createMockDocker();
    const exitA = await Effect.runPromiseExit(
      servicesUp(brokenProject, { approve: true, approvalFile }).pipe(
        Effect.provide(Layer.mergeAll(dockerA.layer, prober.layer)),
      ),
    );
    expect(Exit.isFailure(exitA)).toBe(true);
    const errA = Exit.isFailure(exitA)
      ? (exitA.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(errA).toBeInstanceOf(ServicesSecurityError);
    expect((errA as ServicesSecurityError).reason).toBe("git-tracked-secrets");

    // Case B: valid git repo with empty `.takten/.gitignore` (secrets NOT ignored) -> must fail closed.
    const { dir: unignoredDir, project: unignoredProject } = await makeProject("empty-gitignore", {
      services: { redis: {} },
    });
    const proc = Bun.spawn(["git", "-C", unignoredDir, "init"], {
      env: minimalToolEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.exited;
    await mkdir(join(unignoredDir, ".takten"), { recursive: true });
    await writeFile(join(unignoredDir, ".takten/.gitignore"), "");
    const dockerB = createMockDocker();
    const exitB = await Effect.runPromiseExit(
      servicesUp(unignoredProject, { approve: true, approvalFile }).pipe(
        Effect.provide(Layer.mergeAll(dockerB.layer, prober.layer)),
      ),
    );
    expect(Exit.isFailure(exitB)).toBe(true);
    const errB = Exit.isFailure(exitB)
      ? (exitB.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(errB).toBeInstanceOf(ServicesSecurityError);
    expect((errB as ServicesSecurityError).reason).toBe("git-tracked-secrets");
  });

  test("#10: rejects host PID/IPC/Devices/extra CapAdd/no-new-privileges:false, while allowing initSql change to recreate via config_drifted", async () => {
    const baseExpected = {
      containerName: "c",
      image: "redis:7.4-alpine",
      networkName: "net",
      projectRealPath: "/tmp/proj",
      expectedCapAdd: [] as readonly string[],
      expectedContainerPorts: [6379],
      volumeName: "vol",
      volumeDestination: "/data",
      ownership: {
        projectId: "a".repeat(64),
        projectDir: "/tmp/proj",
        daemonId: "d1",
        service: "redis",
      },
      configHash: "h1",
    };
    const makeSafeContainer = (): InspectedContainer => ({
      State: { Running: true, Status: "running" },
      Config: {
        Image: "redis:7.4-alpine",
        Labels: {
          [LABEL_MANAGED]: "true",
          [LABEL_PROJECT_ID]: "a".repeat(64),
          [LABEL_PROJECT_DIR]: "/tmp/proj",
          [LABEL_DAEMON_ID]: "d1",
          [LABEL_SERVICE]: "redis",
          [LABEL_CONFIG_HASH]: "h1",
        },
      },
      HostConfig: {
        Privileged: false,
        NetworkMode: "net",
        CapDrop: ["ALL"],
        CapAdd: [],
        SecurityOpt: ["no-new-privileges:true"],
        PortBindings: { "6379/tcp": [{ HostIp: "127.0.0.1", HostPort: "25000" }] },
      },
      NetworkSettings: {
        Ports: { "6379/tcp": [{ HostIp: "127.0.0.1", HostPort: "25000" }] },
      },
      Mounts: [{ Type: "volume", Name: "vol", Destination: "/data", RW: true }],
    });

    expect(verifyContainerForReuse(makeSafeContainer(), baseExpected).status).toBe("valid");

    const tamperVariants: InspectedContainer[] = [
      {
        ...makeSafeContainer(),
        HostConfig: { ...makeSafeContainer().HostConfig, PidMode: "host" },
      },
      {
        ...makeSafeContainer(),
        HostConfig: { ...makeSafeContainer().HostConfig, IpcMode: "host" },
      },
      {
        ...makeSafeContainer(),
        HostConfig: { ...makeSafeContainer().HostConfig, Devices: [{ PathOnHost: "/dev/kmsg" }] },
      },
      {
        ...makeSafeContainer(),
        HostConfig: { ...makeSafeContainer().HostConfig, CapAdd: ["SYS_ADMIN"] },
      },
      {
        ...makeSafeContainer(),
        HostConfig: { ...makeSafeContainer().HostConfig, SecurityOpt: ["no-new-privileges:false"] },
      },
      {
        ...makeSafeContainer(),
        NetworkSettings: {
          Ports: { "6379/tcp": [{ HostIp: "0.0.0.0", HostPort: "25000" }] },
        },
      },
      {
        ...makeSafeContainer(),
        Mounts: [{ Type: "volume", Name: "vol", Destination: "/wrong", RW: true }],
      },
    ];
    for (const variant of tamperVariants) {
      expect(verifyContainerForReuse(variant, baseExpected).status).toBe("tampered");
    }

    // Legitimate config change: changing/removing postgres.initSql recreates via config_drifted (NOT tampered).
    const approvalFile = join(await makeTempDir("approvals-initsql"), "approvals.json");
    const { dir, project } = await makeProject("initsql-drift", {
      services: { postgres: { version: "17-alpine", initSql: "sql/v1.sql" } },
    });
    await mkdir(join(dir, "sql"), { recursive: true });
    await writeFile(join(dir, "sql/v1.sql"), "SELECT 1;\n");
    await writeFile(join(dir, "sql/v2.sql"), "SELECT 2;\n");

    const docker = createMockDocker();
    const prober = createMockProber();
    const envLayer = Layer.mergeAll(docker.layer, prober.layer);

    await Effect.runPromise(
      servicesUp(project, { approve: true, approvalFile }).pipe(Effect.provide(envLayer)),
    );

    // Update takten.json to point to sql/v2.sql (and then remove initSql altogether).
    await writeFile(
      join(dir, "takten.json"),
      JSON.stringify({
        name: "test-game",
        services: { postgres: { version: "17-alpine", initSql: "sql/v2.sql" } },
      }),
    );
    const projectV2 = await loadProject(dir);
    const statusDrift = await Effect.runPromise(
      servicesStatus(projectV2).pipe(Effect.provide(docker.layer)),
    );
    expect(statusDrift.services[0]?.status).toBe("config_drifted");

    const upV2 = await Effect.runPromise(
      servicesUp(projectV2, { approve: true, approvalFile }).pipe(Effect.provide(envLayer)),
    );
    expect(upV2.services[0]?.action).toBe("recreated");

    await writeFile(
      join(dir, "takten.json"),
      JSON.stringify({
        name: "test-game",
        services: { postgres: { version: "17-alpine" } },
      }),
    );
    const projectNoSql = await loadProject(dir);
    const upNoSql = await Effect.runPromise(
      servicesUp(projectNoSql, { approve: true, approvalFile }).pipe(Effect.provide(envLayer)),
    );
    expect(upNoSql.services[0]?.action).toBe("recreated");
  });

  test("#11: cleans up owned containers & orphan volumes after services removed from takten.json and syncs services.env on selective reset", async () => {
    const approvalFile = join(await makeTempDir("approvals-11"), "approvals.json");
    const { dir, realDir, project } = await makeProject("cleanup-11", {
      services: { postgres: {}, redis: {} },
    });
    const docker = createMockDocker();
    const prober = createMockProber();
    const envLayer = Layer.mergeAll(docker.layer, prober.layer);

    await Effect.runPromise(
      servicesUp(project, { approve: true, approvalFile }).pipe(Effect.provide(envLayer)),
    );

    // Selective reset of `redis` while `postgres` keeps running MUST update BOTH state.json AND services.env!
    await Effect.runPromise(
      servicesReset(project, { service: "redis", volume: true, yes: true }).pipe(
        Effect.provide(docker.layer),
      ),
    );
    const envAfterReset = await readFile(join(realDir, ".takten/services.env"), "utf8");
    expect(envAfterReset).toContain("DATABASE_URL=");
    expect(envAfterReset).not.toContain("REDIS_URL=");

    // Now remove ALL services from takten.json: status, down, and reset --volume --yes must still clean up!
    await writeFile(join(dir, "takten.json"), JSON.stringify({ name: "test-game" }));
    const emptyProject = await loadProject(dir);

    const statusLeftover = await Effect.runPromise(
      servicesStatus(emptyProject).pipe(Effect.provide(docker.layer)),
    );
    expect(statusLeftover.configured).toBe(false);
    expect(statusLeftover.services.map((s) => s.name)).toEqual(["postgres"]);
    expect(statusLeftover.orphanVolumes).toHaveLength(1);

    const downLeftover = await Effect.runPromise(
      servicesDown(emptyProject).pipe(Effect.provide(docker.layer)),
    );
    expect(downLeftover.removedContainers).toHaveLength(1);
    expect(downLeftover.networkRemoved).toBe(true);

    // Target orphan volume explicitly via `--service postgres --volume --yes`.
    const resetOrphan = await Effect.runPromise(
      servicesReset(emptyProject, { service: "postgres", volume: true, yes: true }).pipe(
        Effect.provide(docker.layer),
      ),
    );
    expect(resetOrphan.removedVolumes).toHaveLength(1);
    expect(docker.state.volumes.size).toBe(0);
  });
});

describe("S3b-1 secrets/state schema hardening & zero-leak error redaction", () => {
  test("redacts pasted secret used as unknown JSON property name to ['<redacted-excess-key>'] with zero key/value leak", async () => {
    const { dir, project } = await makeProject("secret-excess-key", {
      services: { rustfs: {} },
    });
    const approvalFile = join(await makeTempDir("approvals-excess"), "approvals.json");
    const docker = createMockDocker();
    const prober = createMockProber();
    const envLayer = Layer.mergeAll(docker.layer, prober.layer);

    await mkdir(join(dir, ".takten"), { recursive: true });
    await writeFile(join(dir, ".takten/.gitignore"), "*\n", "utf8");

    // Case 1: simulated secret pasted as top-level unknown property name
    const topSecretKey = "sk_live_pasted_top_secret_key_987654";
    const topSecretVal = "raw_secret_value_top_111111";
    await writeFile(
      join(dir, ".takten/services.secrets.json"),
      JSON.stringify({ [topSecretKey]: topSecretVal }),
      "utf8",
    );

    const exitTop = await Effect.runPromiseExit(
      servicesUp(project, { approve: true, approvalFile }).pipe(Effect.provide(envLayer)),
    );
    expect(Exit.isFailure(exitTop)).toBe(true);
    const errTop = Exit.isFailure(exitTop)
      ? (exitTop.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(errTop).toBeInstanceOf(ServicesStateError);
    const stateErrTop = errTop as ServicesStateError;
    expect(stateErrTop.reason).toBe("invalid-schema");
    expect(stateErrTop.file).toBe(".takten/services.secrets.json");
    expect(stateErrTop.issues).toEqual([
      { path: ["<redacted-excess-key>"], code: "UnexpectedKey" },
    ]);
    expect(stateErrTop.message).toContain('["<redacted-excess-key>"]');
    const serializedTop = JSON.stringify(stateErrTop);
    expect(serializedTop).not.toContain(topSecretKey);
    expect(serializedTop).not.toContain(topSecretVal);

    // Case 2: simulated secret pasted as nested unknown property under `rustfs`
    const nestedSecretKey = "sk_live_pasted_nested_secret_555555";
    const nestedSecretVal = "raw_secret_value_nested_222222";
    const validAk = "takten_valid_ak_123456";
    const validSk = "takten_valid_sk_654321";
    await writeFile(
      join(dir, ".takten/services.secrets.json"),
      JSON.stringify({
        rustfs: {
          accessKey: validAk,
          secretKey: validSk,
          [nestedSecretKey]: nestedSecretVal,
        },
      }),
      "utf8",
    );

    const exitNested = await Effect.runPromiseExit(
      servicesUp(project, { approvalFile }).pipe(Effect.provide(envLayer)),
    );
    expect(Exit.isFailure(exitNested)).toBe(true);
    const errNested = Exit.isFailure(exitNested)
      ? (exitNested.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(errNested).toBeInstanceOf(ServicesStateError);
    const stateErrNested = errNested as ServicesStateError;
    expect(stateErrNested.reason).toBe("invalid-schema");
    expect(stateErrNested.issues).toEqual([
      { path: ["rustfs", "<redacted-excess-key>"], code: "UnexpectedKey" },
    ]);
    expect(stateErrNested.message).toContain('["rustfs","<redacted-excess-key>"]');
    const serializedNested = JSON.stringify(stateErrNested);
    expect(serializedNested).not.toContain(nestedSecretKey);
    expect(serializedNested).not.toContain(nestedSecretVal);
    expect(serializedNested).not.toContain(validAk);
    expect(serializedNested).not.toContain(validSk);

    // Case 3: allowlisted field name placed in an unexpected position is still redacted on UnexpectedKey
    await writeFile(
      join(dir, ".takten/services.secrets.json"),
      JSON.stringify({
        rustfs: {
          accessKey: validAk,
          secretKey: validSk,
          password: "wrong_field_secret_333333",
        },
      }),
      "utf8",
    );
    const exitWrongPos = await Effect.runPromiseExit(
      servicesUp(project, { approvalFile }).pipe(Effect.provide(envLayer)),
    );
    expect(Exit.isFailure(exitWrongPos)).toBe(true);
    const stateErrWrongPos = (
      Exit.isFailure(exitWrongPos)
        ? (exitWrongPos.cause.reasons[0] as { error?: unknown })?.error
        : undefined
    ) as ServicesStateError;
    expect(stateErrWrongPos).toBeInstanceOf(ServicesStateError);
    expect(stateErrWrongPos.issues).toEqual([
      { path: ["rustfs", "<redacted-excess-key>"], code: "UnexpectedKey" },
    ]);
    expect(JSON.stringify(stateErrWrongPos)).not.toContain("wrong_field_secret_333333");
  });

  test("rejects legacy minio key in services.secrets.json and services.state.json with removed-service and zero subkey/value leak", async () => {
    const { dir, project } = await makeProject("legacy-minio-files", {
      services: { rustfs: {} },
    });
    const approvalFile = join(await makeTempDir("approvals-legacy"), "approvals.json");
    const docker = createMockDocker();
    const prober = createMockProber();
    const envLayer = Layer.mergeAll(docker.layer, prober.layer);

    await mkdir(join(dir, ".takten"), { recursive: true });
    await writeFile(join(dir, ".takten/.gitignore"), "*\n", "utf8");

    const oldAk = "ak_legacy_minio_secret_111";
    const oldSk = "sk_legacy_minio_secret_222";
    const extraNested = "sk_legacy_extra_nested_key_333";
    await writeFile(
      join(dir, ".takten/services.secrets.json"),
      JSON.stringify({
        minio: {
          accessKey: oldAk,
          secretKey: oldSk,
          [extraNested]: "should_never_leak",
        },
      }),
      "utf8",
    );

    const exitSecrets = await Effect.runPromiseExit(
      servicesUp(project, { approve: true, approvalFile }).pipe(Effect.provide(envLayer)),
    );
    expect(Exit.isFailure(exitSecrets)).toBe(true);
    const errSecrets = (
      Exit.isFailure(exitSecrets)
        ? (exitSecrets.cause.reasons[0] as { error?: unknown })?.error
        : undefined
    ) as ServicesStateError;
    expect(errSecrets).toBeInstanceOf(ServicesStateError);
    expect(errSecrets.reason).toBe("removed-service");
    expect(errSecrets.file).toBe(".takten/services.secrets.json");
    expect(errSecrets.issues).toEqual([{ path: ["minio"], code: "removed-service" }]);
    expect(errSecrets.message.toLowerCase()).toContain("rustfs");
    const serializedSecrets = JSON.stringify(errSecrets);
    expect(serializedSecrets).not.toContain(oldAk);
    expect(serializedSecrets).not.toContain(oldSk);
    expect(serializedSecrets).not.toContain(extraNested);
    expect(serializedSecrets).not.toContain("should_never_leak");

    // Legacy minio in services.state.json is also rejected explicitly by readServicesEnv / servicesDown.
    await writeFile(join(dir, ".takten/services.secrets.json"), "{}\n", "utf8");
    await writeFile(
      join(dir, ".takten/services.state.json"),
      JSON.stringify({
        version: 1,
        projectId: "a".repeat(64),
        projectRealPath: dir,
        daemonId: "d1",
        approvedEndpoint: "unix:///var/run/docker.sock",
        updatedAt: "2026-01-01T00:00:00.000Z",
        services: {
          minio: {
            name: "minio",
            kind: "minio",
            image: "minio/minio:RELEASE.2025-02-28T09-55-16Z",
            containerName: "takten-aaa-minio",
            configHash: "h1",
            ports: { api: 25000 },
            envKeys: ["S3_ENDPOINT"],
          },
        },
      }),
      "utf8",
    );

    const exitState = await Effect.runPromiseExit(readServicesEnv(project));
    expect(Exit.isFailure(exitState)).toBe(true);
    const errState = (
      Exit.isFailure(exitState)
        ? (exitState.cause.reasons[0] as { error?: unknown })?.error
        : undefined
    ) as ServicesStateError;
    expect(errState).toBeInstanceOf(ServicesStateError);
    expect(errState.reason).toBe("removed-service");
    expect(errState.file).toBe(".takten/services.state.json");
    expect(errState.issues).toEqual([{ path: ["services", "minio"], code: "removed-service" }]);
  });

  test("rejects corrupt JSON and invalid field types without echoing raw syntax tokens or secret values", async () => {
    const { dir, project } = await makeProject("corrupt-secrets", {
      services: { rustfs: {} },
    });
    await mkdir(join(dir, ".takten"), { recursive: true });
    await writeFile(join(dir, ".takten/.gitignore"), "*\n", "utf8");

    // Valid state file so readServicesEnv reaches readSecrets.
    await writeFile(
      join(dir, ".takten/services.state.json"),
      JSON.stringify({
        version: 1,
        projectId: "a".repeat(64),
        projectRealPath: dir,
        daemonId: "d1",
        approvedEndpoint: "unix:///var/run/docker.sock",
        updatedAt: "2026-01-01T00:00:00.000Z",
        services: {},
      }),
      "utf8",
    );

    const corruptSecret = "sk_live_broken_json_secret_777888";
    await writeFile(
      join(dir, ".takten/services.secrets.json"),
      `{ "rustfs": { "secretKey": "${corruptSecret}" `,
      "utf8",
    );

    const exitCorrupt = await Effect.runPromiseExit(readServicesEnv(project));
    expect(Exit.isFailure(exitCorrupt)).toBe(true);
    const errCorrupt = (
      Exit.isFailure(exitCorrupt)
        ? (exitCorrupt.cause.reasons[0] as { error?: unknown })?.error
        : undefined
    ) as ServicesStateError;
    expect(errCorrupt).toBeInstanceOf(ServicesStateError);
    expect(errCorrupt.reason).toBe("corrupt-file");
    expect(errCorrupt.file).toBe(".takten/services.secrets.json");
    expect(errCorrupt.detail).toBe("invalid JSON syntax");
    expect(JSON.stringify(errCorrupt)).not.toContain(corruptSecret);

    // Invalid types / empty strings preserve allowlisted field names without echoing raw values.
    await writeFile(
      join(dir, ".takten/services.secrets.json"),
      JSON.stringify({
        rustfs: {
          accessKey: "",
          secretKey: 987654321,
        },
      }),
      "utf8",
    );
    const exitTypes = await Effect.runPromiseExit(readServicesEnv(project));
    expect(Exit.isFailure(exitTypes)).toBe(true);
    const errTypes = (
      Exit.isFailure(exitTypes)
        ? (exitTypes.cause.reasons[0] as { error?: unknown })?.error
        : undefined
    ) as ServicesStateError;
    expect(errTypes).toBeInstanceOf(ServicesStateError);
    expect(errTypes.reason).toBe("invalid-schema");
    expect(errTypes.issues).toEqual([
      { path: ["rustfs", "accessKey"], code: "InvalidValue" },
      { path: ["rustfs", "secretKey"], code: "InvalidType" },
    ]);
    expect(JSON.stringify(errTypes)).not.toContain("987654321");

    // Excess unknown property in services.state.json is also rejected & redacted.
    const stateSecretKey = "sk_live_state_excess_secret_666";
    await writeFile(
      join(dir, ".takten/services.state.json"),
      JSON.stringify({
        version: 1,
        projectId: "a".repeat(64),
        projectRealPath: dir,
        daemonId: "d1",
        approvedEndpoint: "unix:///var/run/docker.sock",
        updatedAt: "2026-01-01T00:00:00.000Z",
        services: {},
        [stateSecretKey]: "state_secret_val_999",
      }),
      "utf8",
    );
    const exitStateExcess = await Effect.runPromiseExit(readServicesEnv(project));
    expect(Exit.isFailure(exitStateExcess)).toBe(true);
    const errStateExcess = (
      Exit.isFailure(exitStateExcess)
        ? (exitStateExcess.cause.reasons[0] as { error?: unknown })?.error
        : undefined
    ) as ServicesStateError;
    expect(errStateExcess).toBeInstanceOf(ServicesStateError);
    expect(errStateExcess.reason).toBe("invalid-schema");
    expect(errStateExcess.file).toBe(".takten/services.state.json");
    expect(errStateExcess.issues).toEqual([
      { path: ["<redacted-excess-key>"], code: "UnexpectedKey" },
    ]);
    expect(JSON.stringify(errStateExcess)).not.toContain(stateSecretKey);
    expect(JSON.stringify(errStateExcess)).not.toContain("state_secret_val_999");
  });

  test("verifyContainerForReuse rejects tampered RustFS container running as root", () => {
    const expected = {
      containerName: "takten-aaa-rustfs",
      image: "rustfs/rustfs:1.0.4",
      networkName: "takten-aaa",
      projectRealPath: "/tmp/proj",
      expectedCapAdd: [] as readonly string[],
      expectedUser: "10001:10001",
      expectedContainerPorts: [9000, 9001],
      volumeName: "takten-aaa-rustfs",
      volumeDestination: "/data",
      ownership: {
        projectId: "a".repeat(64),
        projectDir: "/tmp/proj",
        daemonId: "d1",
        service: "rustfs",
      },
      configHash: "h1",
    };
    const baseContainer: InspectedContainer = {
      State: { Running: true, Status: "running" },
      Config: {
        Image: "rustfs/rustfs:1.0.4",
        User: "10001:10001",
        Labels: {
          [LABEL_MANAGED]: "true",
          [LABEL_PROJECT_ID]: "a".repeat(64),
          [LABEL_PROJECT_DIR]: "/tmp/proj",
          [LABEL_DAEMON_ID]: "d1",
          [LABEL_SERVICE]: "rustfs",
          [LABEL_CONFIG_HASH]: "h1",
        },
      },
      HostConfig: {
        Privileged: false,
        NetworkMode: "takten-aaa",
        CapDrop: ["ALL"],
        CapAdd: [],
        SecurityOpt: ["no-new-privileges:true"],
        PortBindings: {
          "9000/tcp": [{ HostIp: "127.0.0.1", HostPort: "25000" }],
          "9001/tcp": [{ HostIp: "127.0.0.1", HostPort: "25001" }],
        },
      },
      NetworkSettings: {
        Ports: {
          "9000/tcp": [{ HostIp: "127.0.0.1", HostPort: "25000" }],
          "9001/tcp": [{ HostIp: "127.0.0.1", HostPort: "25001" }],
        },
      },
      Mounts: [{ Type: "volume", Name: "takten-aaa-rustfs", Destination: "/data", RW: true }],
    };

    expect(verifyContainerForReuse(baseContainer, expected).status).toBe("valid");
    expect(
      verifyContainerForReuse(
        { ...baseContainer, Config: { ...baseContainer.Config, User: "0:0" } },
        expected,
      ).status,
    ).toBe("tampered");
    expect(
      verifyContainerForReuse(
        { ...baseContainer, Config: { ...baseContainer.Config, User: "" } },
        expected,
      ).status,
    ).toBe("tampered");
  });

  test("R1 #1a: full servicesDown cleans up state.json and services.env even when secrets.json has legacy minio or excess key", async () => {
    const approvalFile = join(await makeTempDir("approvals-r1-1a"), "approvals.json");
    const { dir, realDir, project } = await makeProject("r1-down-invalid-secrets", {
      services: { redis: {}, rustfs: {} },
    });
    const docker = createMockDocker();
    const prober = createMockProber();
    const envLayer = Layer.mergeAll(docker.layer, prober.layer);

    await Effect.runPromise(
      servicesUp(project, { approve: true, approvalFile }).pipe(Effect.provide(envLayer)),
    );
    expect(docker.state.containers.size).toBe(2);
    expect(await Bun.file(join(realDir, ".takten/services.state.json")).exists()).toBe(true);
    expect(await Bun.file(join(realDir, ".takten/services.env")).exists()).toBe(true);

    // Corrupt secrets.json with legacy `minio` key + excess secret key.
    await writeFile(
      join(dir, ".takten/services.secrets.json"),
      JSON.stringify({ minio: { accessKey: "old_ak", secretKey: "old_sk" } }),
      "utf8",
    );

    const down = await Effect.runPromise(servicesDown(project).pipe(Effect.provide(docker.layer)));
    expect(down.removedContainers).toHaveLength(2);
    expect(down.networkRemoved).toBe(true);
    expect(await Bun.file(join(realDir, ".takten/services.state.json")).exists()).toBe(false);
    expect(await Bun.file(join(realDir, ".takten/services.env")).exists()).toBe(false);
  });

  test("R1 #1b: selective servicesDown and servicesReset fail closed BEFORE any Docker rm/volume rm when state.json or secrets.json is invalid", async () => {
    const approvalFile = join(await makeTempDir("approvals-r1-1b"), "approvals.json");
    const { dir, project } = await makeProject("r1-selective-fail-closed", {
      services: { redis: {}, rustfs: {} },
    });
    const docker = createMockDocker();
    const prober = createMockProber();
    const envLayer = Layer.mergeAll(docker.layer, prober.layer);

    await Effect.runPromise(
      servicesUp(project, { approve: true, approvalFile }).pipe(Effect.provide(envLayer)),
    );
    const validState = await readFile(join(dir, ".takten/services.state.json"), "utf8");
    const validSecrets = await readFile(join(dir, ".takten/services.secrets.json"), "utf8");

    // Case 1: invalid secrets.json -> selective servicesDown(rustfs) while redis remains MUST fail with zero docker rm calls.
    await writeFile(
      join(dir, ".takten/services.secrets.json"),
      JSON.stringify({ sk_live_excess_before_down: "secret_val" }),
      "utf8",
    );
    const callsBeforeDown = docker.state.calls.length;
    const downExit = await Effect.runPromiseExit(
      servicesDown(project, { service: "rustfs" }).pipe(Effect.provide(docker.layer)),
    );
    expect(Exit.isFailure(downExit)).toBe(true);
    const downErr = Exit.isFailure(downExit)
      ? (downExit.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(downErr).toBeInstanceOf(ServicesStateError);
    expect(docker.state.containers.size).toBe(2);
    expect(docker.state.calls.slice(callsBeforeDown).some((args) => args.includes("rm"))).toBe(
      false,
    );

    // Case 2: invalid secrets.json -> selective servicesReset(rustfs, --volume --yes) MUST fail with zero docker rm / volume rm calls.
    const callsBeforeResetSecrets = docker.state.calls.length;
    const resetSecretsExit = await Effect.runPromiseExit(
      servicesReset(project, { service: "rustfs", volume: true, yes: true }).pipe(
        Effect.provide(docker.layer),
      ),
    );
    expect(Exit.isFailure(resetSecretsExit)).toBe(true);
    const resetSecretsErr = Exit.isFailure(resetSecretsExit)
      ? (resetSecretsExit.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(resetSecretsErr).toBeInstanceOf(ServicesStateError);
    expect(docker.state.containers.size).toBe(2);
    expect(docker.state.volumes.size).toBe(2);
    expect(
      docker.state.calls.slice(callsBeforeResetSecrets).some((args) => args.includes("rm")),
    ).toBe(false);

    // Case 3: valid secrets.json but invalid state.json -> selective servicesReset(rustfs, --volume --yes) MUST fail with zero docker rm / volume rm calls.
    await writeFile(join(dir, ".takten/services.secrets.json"), validSecrets, "utf8");
    await writeFile(join(dir, ".takten/services.state.json"), "{ invalid-json", "utf8");
    const callsBeforeResetState = docker.state.calls.length;
    const resetStateExit = await Effect.runPromiseExit(
      servicesReset(project, { service: "rustfs", volume: true, yes: true }).pipe(
        Effect.provide(docker.layer),
      ),
    );
    expect(Exit.isFailure(resetStateExit)).toBe(true);
    const resetStateErr = Exit.isFailure(resetStateExit)
      ? (resetStateExit.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(resetStateErr).toBeInstanceOf(ServicesStateError);
    expect(docker.state.containers.size).toBe(2);
    expect(docker.state.volumes.size).toBe(2);
    expect(
      docker.state.calls.slice(callsBeforeResetState).some((args) => args.includes("rm")),
    ).toBe(false);

    // Restore valid state so subsequent assertions stay well-formed if extended.
    await writeFile(join(dir, ".takten/services.state.json"), validState, "utf8");
  });

  test("R1 #1c: servicesUp validates state.json BEFORE writing services.secrets.json or creating Docker network", async () => {
    const approvalFile = join(await makeTempDir("approvals-r1-1c"), "approvals.json");
    const { dir, realDir, project } = await makeProject("r1-up-state-before-secrets", {
      services: { rustfs: {} },
    });
    await mkdir(join(dir, ".takten"), { recursive: true });
    await writeFile(join(dir, ".takten/.gitignore"), "*\n", "utf8");
    await writeFile(
      join(dir, ".takten/services.state.json"),
      JSON.stringify({
        version: 1,
        projectId: "a".repeat(64),
        projectRealPath: realDir,
        daemonId: "d1",
        approvedEndpoint: "unix:///var/run/docker.sock",
        updatedAt: "2026-01-01T00:00:00.000Z",
        services: {
          minio: {
            name: "minio",
            kind: "minio",
            image: "minio/minio:RELEASE.2025-02-28T09-55-16Z",
            containerName: "takten-aaa-minio",
            configHash: "h1",
            ports: { api: 25000 },
            envKeys: ["S3_ENDPOINT"],
          },
        },
      }),
      "utf8",
    );

    const docker = createMockDocker();
    const prober = createMockProber();
    const exit = await Effect.runPromiseExit(
      servicesUp(project, { approve: true, approvalFile }).pipe(
        Effect.provide(Layer.mergeAll(docker.layer, prober.layer)),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const err = Exit.isFailure(exit)
      ? (exit.cause.reasons[0] as { error?: unknown })?.error
      : undefined;
    expect(err).toBeInstanceOf(ServicesStateError);
    expect((err as ServicesStateError).reason).toBe("removed-service");
    expect(await Bun.file(join(realDir, ".takten/services.secrets.json")).exists()).toBe(false);
    expect(docker.state.networks.size).toBe(0);
  });
});

describe("S3b-1 three-stage RustFS live probe & SigV4 signer", () => {
  test("executes /health -> /health/ready -> SigV4 ListBuckets -> buckets HEAD/PUT -> first-bucket write/stat/delete round-trip", async () => {
    const requests: Array<{
      readonly method: string;
      readonly pathname: string;
      readonly auth: string | null;
      readonly contentSha256: string | null;
      readonly body: string;
    }> = [];
    let healthStatus = 503;
    let readyStatus = 503;
    let listStatus = 403;
    let statObjectFail = false;
    const buckets = new Set<string>(["ugc"]);
    const objects = new Map<string, Uint8Array>();

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const bodyBytes = new Uint8Array(await req.arrayBuffer());
        const bodyText = new TextDecoder().decode(bodyBytes);
        requests.push({
          method: req.method,
          pathname: url.pathname,
          auth: req.headers.get("authorization"),
          contentSha256: req.headers.get("x-amz-content-sha256"),
          body: bodyText,
        });

        if (req.method === "GET" && url.pathname === "/health") {
          return new Response(healthStatus === 200 ? "ok" : "unhealthy", { status: healthStatus });
        }
        if (req.method === "GET" && url.pathname === "/health/ready") {
          return new Response(readyStatus === 200 ? "ready" : "not ready", { status: readyStatus });
        }

        const auth = req.headers.get("authorization") ?? "";
        if (!auth.startsWith("AWS4-HMAC-SHA256 Credential=ak_probe/")) {
          return new Response("Forbidden", { status: 403 });
        }

        if (req.method === "GET" && url.pathname === "/") {
          return new Response("<ListAllMyBucketsResult/>", { status: listStatus });
        }

        const segments = url.pathname.split("/").filter(Boolean);
        if (segments.length === 1) {
          const bucket = decodeURIComponent(segments[0]!);
          if (req.method === "HEAD") {
            return new Response(null, { status: buckets.has(bucket) ? 200 : 404 });
          }
          if (req.method === "PUT") {
            buckets.add(bucket);
            return new Response(null, { status: 200 });
          }
        }

        if (segments.length === 2) {
          const key = `${decodeURIComponent(segments[0]!)}/${decodeURIComponent(segments[1]!)}`;
          if (req.method === "PUT") {
            objects.set(key, bodyBytes);
            return new Response(null, { status: 200 });
          }
          if (req.method === "HEAD") {
            if (statObjectFail) {
              return new Response(null, { status: 500 });
            }
            const stored = objects.get(key);
            if (stored === undefined) return new Response(null, { status: 404 });
            return new Response(null, {
              status: 200,
              headers: { "content-length": String(stored.byteLength) },
            });
          }
          if (req.method === "DELETE") {
            objects.delete(key);
            return new Response(null, { status: 204 });
          }
        }

        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const docker = createMockDocker();
      const layer = Layer.mergeAll(docker.layer, ServiceProber.live);
      const runProbe = (bucketsList: readonly string[]) =>
        Effect.runPromiseExit(
          Effect.gen(function* () {
            const prober = yield* ServiceProber;
            return yield* prober.probeOnce({
              kind: "rustfs",
              service: "rustfs",
              hostPort: server.port!,
              accessKey: "ak_probe",
              secretKey: "sk_probe_secret_value",
              buckets: bucketsList,
            });
          }).pipe(Effect.provide(layer)),
        );

      // 1) Stage 1 failure stops at /health.
      const s1 = await runProbe([]);
      expect(Exit.isFailure(s1)).toBe(true);
      expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual(["GET /health"]);

      // 2) Stage 2 failure stops at /health/ready.
      requests.length = 0;
      healthStatus = 200;
      const s2 = await runProbe([]);
      expect(Exit.isFailure(s2)).toBe(true);
      expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
        "GET /health",
        "GET /health/ready",
      ]);

      // 3) Stage 3 auth failure stops at ListBuckets.
      requests.length = 0;
      readyStatus = 200;
      const s3AuthFail = await runProbe(["replays"]);
      expect(Exit.isFailure(s3AuthFail)).toBe(true);
      expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
        "GET /health",
        "GET /health/ready",
        "GET /",
      ]);

      // 4) buckets: [] succeeds right after ListBuckets 200 (zero bucket/object ops).
      requests.length = 0;
      listStatus = 200;
      const s3Empty = await runProbe([]);
      expect(Exit.isSuccess(s3Empty)).toBe(true);
      expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
        "GET /health",
        "GET /health/ready",
        "GET /",
      ]);

      // 5) Non-empty buckets: HEAD/PUT missing bucket, skip PUT for existing, then PUT->HEAD->DELETE on first bucket.
      requests.length = 0;
      const s3Full = await runProbe(["replays", "ugc"]);
      expect(Exit.isSuccess(s3Full)).toBe(true);
      expect(buckets.has("replays")).toBe(true);
      expect(objects.size).toBe(0);
      const trace = requests.map((r) => `${r.method} ${r.pathname}`);
      expect(trace.slice(0, 6)).toEqual([
        "GET /health",
        "GET /health/ready",
        "GET /",
        "HEAD /replays",
        "PUT /replays",
        "HEAD /ugc",
      ]);
      expect(trace).toHaveLength(9);
      expect(trace[6]).toMatch(/^PUT \/replays\/\.takten-probe-/);
      expect(trace[7]).toBe(`HEAD ${requests[6]!.pathname}`);
      expect(trace[8]).toBe(`DELETE ${requests[6]!.pathname}`);
      expect(requests[6]!.body.length).toBeGreaterThan(0);

      // 6) If HEAD stat fails after PUT, best-effort DELETE still cleans up probe object.
      requests.length = 0;
      statObjectFail = true;
      const s3Cleanup = await runProbe(["replays"]);
      expect(Exit.isFailure(s3Cleanup)).toBe(true);
      expect(objects.size).toBe(0);
      expect(requests.some((r) => r.method === "DELETE")).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("signS3Request canonicalizes query strings, hashes payloads, and signs custom x-amz-* headers", () => {
    const now = new Date("2026-12-06T00:00:00.000Z");
    const headersRecordQuery = signS3Request({
      method: "POST",
      host: "127.0.0.1:9000",
      path: "/replays/match%201.bin",
      query: { uploads: "", prefix: "a/b c" },
      payload: "hello-rustfs",
      extraHeaders: {
        "Content-Type": "application/octet-stream",
        "X-Amz-Meta-Game": "takten",
      },
      accessKey: "ak_test",
      secretKey: "sk_test",
      region: "us-east-1",
      now,
    });
    const headersStringQuery = signS3Request({
      method: "POST",
      host: "127.0.0.1:9000",
      path: "/replays/match%201.bin",
      query: "uploads=&prefix=a%2Fb%20c",
      payload: new TextEncoder().encode("hello-rustfs"),
      extraHeaders: {
        "content-type": "application/octet-stream",
        "x-amz-meta-game": "takten",
      },
      accessKey: "ak_test",
      secretKey: "sk_test",
      region: "us-east-1",
      now,
    });
    expect(headersRecordQuery.Authorization).toBe(headersStringQuery.Authorization);
    expect(headersRecordQuery["x-amz-content-sha256"]).toBe(
      headersStringQuery["x-amz-content-sha256"],
    );
    expect(headersRecordQuery["x-amz-meta-game"]).toBe("takten");
    expect(headersRecordQuery["content-type"]).toBe("application/octet-stream");
    expect(headersRecordQuery.Authorization).toContain(
      "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-meta-game",
    );

    const unsigned = signS3Request({
      method: "PUT",
      host: "127.0.0.1:9000",
      path: "/replays/chunk",
      payloadHash: "UNSIGNED-PAYLOAD",
      accessKey: "ak_test",
      secretKey: "sk_test",
      region: "us-east-1",
      now,
    });
    expect(unsigned["x-amz-content-sha256"]).toBe("UNSIGNED-PAYLOAD");
  });

  test("R1 #2: signS3Request blocks extraHeaders override of x-amz-content-sha256/x-amz-date and rejects CR/LF or invalid header names without leaking credentials", () => {
    const now = new Date("2026-12-06T00:00:00.000Z");
    const accessKey = "ak_sigv4_must_not_leak";
    const secretKey = "sk_sigv4_must_not_leak";

    // Authoritative baseline vs attempted override of protected SigV4 headers
    const baseline = signS3Request({
      method: "PUT",
      host: "127.0.0.1:9000",
      path: "/replays/item.bin",
      payload: "canonical-body",
      accessKey,
      secretKey,
      region: "us-east-1",
      now,
    });
    const withProtectedOverrides = signS3Request({
      method: "PUT",
      host: "127.0.0.1:9000",
      path: "/replays/item.bin",
      payload: "canonical-body",
      extraHeaders: {
        Host: "evil.example.com",
        Authorization: "AWS4-HMAC-SHA256 forged",
        "X-Amz-Content-Sha256": "0".repeat(64),
        "X-Amz-Date": "19990101T000000Z",
        "X-Amz-Security-Token": "forged-token",
      },
      accessKey,
      secretKey,
      region: "us-east-1",
      now,
    });
    expect(withProtectedOverrides).toEqual(baseline);

    const withSessionToken = signS3Request({
      method: "PUT",
      host: "127.0.0.1:9000",
      path: "/replays/item.bin",
      payload: "canonical-body",
      accessKey,
      secretKey,
      sessionToken: "sts_token_valid_123",
      region: "us-east-1",
      now,
    });
    expect(withSessionToken["x-amz-security-token"]).toBe("sts_token_valid_123");
    expect(withSessionToken.Authorization).toContain("x-amz-security-token");

    expect(() =>
      signS3Request({
        method: "PUT",
        host: "127.0.0.1:9000",
        path: "/replays/item.bin",
        accessKey,
        secretKey,
        sessionToken: "bad_secret_token\r\nEvil: 1",
        region: "us-east-1",
        now,
      }),
    ).toThrow(/invalid sessionToken/);

    const expectRejectedWithoutSecrets = (fn: () => unknown, expectedField: string) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const msg = (caught as Error).message;
      expect(msg).toContain(expectedField);
      expect(msg).not.toContain(accessKey);
      expect(msg).not.toContain(secretKey);
    };

    // Host injection (CR/LF or whitespace)
    expectRejectedWithoutSecrets(
      () =>
        signS3Request({
          method: "GET",
          host: "127.0.0.1:9000\r\nX-Injected: 1",
          path: "/",
          accessKey,
          secretKey,
          region: "us-east-1",
          now,
        }),
      "host",
    );

    // Path injection (CR/LF or missing leading slash)
    expectRejectedWithoutSecrets(
      () =>
        signS3Request({
          method: "GET",
          host: "127.0.0.1:9000",
          path: "/replays/a\r\nb",
          accessKey,
          secretKey,
          region: "us-east-1",
          now,
        }),
      "path",
    );

    // Invalid extraHeaders name (colon / space / control char)
    for (const badName of ["bad:header", "bad header", "bad\r\nheader", ""]) {
      expectRejectedWithoutSecrets(
        () =>
          signS3Request({
            method: "GET",
            host: "127.0.0.1:9000",
            path: "/",
            extraHeaders: { [badName]: "ok" },
            accessKey,
            secretKey,
            region: "us-east-1",
            now,
          }),
        "extraHeaders",
      );
    }

    // CR/LF/NUL in extraHeaders value
    for (const badVal of ["val\r\nx-evil: 1", "val\nnext", "val\0nul"]) {
      expectRejectedWithoutSecrets(
        () =>
          signS3Request({
            method: "GET",
            host: "127.0.0.1:9000",
            path: "/",
            extraHeaders: { "x-amz-meta-test": badVal },
            accessKey,
            secretKey,
            region: "us-east-1",
            now,
          }),
        "extraHeaders",
      );
    }
  });

  test("R1 #3a: probeRustfsLive bounds each fetch with a per-request timeout so hanging attempts retry and recover", async () => {
    let healthCalls = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/health") {
          healthCalls++;
          if (healthCalls === 1) {
            // Simulate a stalled half-open socket on attempt #1 until client aborts.
            return new Promise<Response>(() => {});
          }
          return new Response("ok", { status: 200 });
        }
        if (req.method === "GET" && url.pathname === "/health/ready") {
          return new Response("ready", { status: 200 });
        }
        if (req.method === "GET" && url.pathname === "/") {
          return new Response("<ListAllMyBucketsResult/>", { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const docker = createMockDocker();
      const layer = Layer.mergeAll(docker.layer, ServiceProber.live);
      const exit = await Effect.runPromiseExit(
        waitForServiceReady(
          {
            kind: "rustfs",
            service: "rustfs",
            hostPort: server.port!,
            accessKey: "ak_retry",
            secretKey: "sk_retry",
            buckets: [],
            requestTimeoutMs: 120,
          },
          {
            approvedEndpoint: docker.state.endpoint,
            containerName: "takten-test-rustfs",
            secretValues: ["sk_retry"],
            timeoutMs: 1_500,
          },
        ).pipe(Effect.provide(layer)),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(healthCalls).toBe(2);
    } finally {
      await server.stop(true);
    }
  });

  test("R1 #3b: probeRustfsLive finally cleanup uses an independent timeout signal and sends DELETE even when outer signal aborts during HEAD", async () => {
    const objects = new Map<string, string>();
    let resolveHeadStarted!: () => void;
    const headStarted = new Promise<void>((resolve) => {
      resolveHeadStarted = resolve;
    });
    let resolveDeleteReceived!: (path: string) => void;
    const deleteReceived = new Promise<string>((resolve) => {
      resolveDeleteReceived = resolve;
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/health") {
          return new Response("ok", { status: 200 });
        }
        if (req.method === "GET" && url.pathname === "/health/ready") {
          return new Response("ready", { status: 200 });
        }
        if (req.method === "GET" && url.pathname === "/") {
          return new Response("<ListAllMyBucketsResult/>", { status: 200 });
        }
        if (req.method === "HEAD" && url.pathname === "/replays") {
          return new Response(null, { status: 200 });
        }
        if (req.method === "PUT" && url.pathname.startsWith("/replays/.takten-probe-")) {
          objects.set(url.pathname, await req.text());
          return new Response(null, { status: 200 });
        }
        if (req.method === "HEAD" && url.pathname.startsWith("/replays/.takten-probe-")) {
          resolveHeadStarted();
          // Hang until the outer fiber interrupt aborts this request.
          return new Promise<Response>(() => {});
        }
        if (req.method === "DELETE" && url.pathname.startsWith("/replays/.takten-probe-")) {
          objects.delete(url.pathname);
          resolveDeleteReceived(url.pathname);
          return new Response(null, { status: 204 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const docker = createMockDocker();
      const layer = Layer.mergeAll(docker.layer, ServiceProber.live);

      await Effect.runPromise(
        Effect.gen(function* () {
          const prober = yield* ServiceProber;
          const fiber = yield* prober
            .probeOnce({
              kind: "rustfs",
              service: "rustfs",
              hostPort: server.port!,
              accessKey: "ak_abort",
              secretKey: "sk_abort",
              buckets: ["replays"],
              requestTimeoutMs: 5_000,
            })
            .pipe(Effect.forkChild);

          yield* Effect.promise(() => headStarted);
          expect(objects.size).toBe(1);

          // Interrupt the probe fiber -> aborts the outer signal while HEAD is in flight.
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(layer)),
      );

      // Independent cleanup signal in `finally` MUST still deliver DELETE to the server.
      const deletedPath = await Promise.race([
        deleteReceived,
        Bun.sleep(1_000).then(() => undefined),
      ]);
      expect(deletedPath).toMatch(/^\/replays\/\.takten-probe-/);
      expect(objects.size).toBe(0);
    } finally {
      await server.stop(true);
    }
  });
});

describe("live local Docker daemon read-only check", () => {
  test("resolveLocalDaemon succeeds read-only when local Docker daemon is running", async () => {
    if (process.env.DOCKER_HOST && !process.env.DOCKER_HOST.startsWith("unix://")) {
      return;
    }
    const exit = await Effect.runPromiseExit(
      resolveLocalDaemon().pipe(
        Effect.provide(DockerRunner.live),
        Effect.provide(BunServices.layer),
      ),
    );
    if (Exit.isSuccess(exit)) {
      expect(
        exit.value.approvedEndpoint.startsWith("unix://") ||
          exit.value.approvedEndpoint.startsWith("npipe://"),
      ).toBe(true);
      expect(exit.value.daemonId.length).toBeGreaterThan(0);
    } else {
      // If local daemon is stopped in CI/host, verify diagnostic is structured DockerUnavailableError.
      const err = (exit.cause.reasons[0] as { error?: unknown })?.error;
      expect(err).toBeInstanceOf(DockerUnavailableError);
    }
  }, 15_000);
});
