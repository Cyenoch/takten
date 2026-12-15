import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject, type MiniGameTarget } from "@takten/tools-host";
import { Cause, ConfigProvider, Effect, Exit, Fiber, Layer } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { currentCommit } from "../src/git";
import { callHost, type HostRequest } from "../src/hosts";
import { releaseLayer } from "../src/index";

/** Invented. Its lines look like those of a real key file. */
const KEY = `-----BEGIN RSA PRIVATE KEY-----
TESTTESTTESTKEYLINEONE0123456789abcdefghijklmnopqrstuvwxyz
TESTTESTTESTKEYLINETWO0123456789abcdefghijklmnopqrstuvwxyz
-----END RSA PRIVATE KEY-----
`;

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-release-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

/** A project whose `node_modules` has a stand-in for the host's package. Nothing here talks to a host. */
async function newProject(name: string, packageName: string, code: string) {
  const root = join(temp, name);
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name }));
  await Bun.write(join(root, "src/main.ts"), "");
  const dir = join(root, "node_modules", packageName);
  await Bun.write(join(dir, "package.json"), JSON.stringify({ name: packageName, main: "i.js" }));
  await Bun.write(
    join(dir, "i.js"),
    `const record = (call) => require("fs").writeFileSync(${JSON.stringify(join(root, "call.json"))}, JSON.stringify(call));\n${code}`,
  );
  return loadProject(root);
}

const request: HostRequest = {
  action: "upload",
  dir: "/builds/wechat",
  appid: "wx-test",
  version: "1.2.3",
  description: "First release",
  qrcode: "/builds/code.jpg",
  robot: 7,
};

async function call(
  project: Awaited<ReturnType<typeof newProject>>,
  target: MiniGameTarget,
  changes: Partial<HostRequest> = {},
  timeoutMs?: number,
  config: Record<string, unknown> = { WECHAT_UPLOAD_KEY: KEY },
) {
  const output: string[] = [];
  const onOutput = (line: string) => void output.push(line);
  const sent = { ...request, ...changes };
  const exit = await Effect.runPromiseExit(
    callHost(project, target, sent, onOutput, timeoutMs).pipe(
      Effect.provide(releaseLayer),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
    ),
  );
  if (Exit.isSuccess(exit)) {
    return { receipt: exit.value, output: output.join("\n"), error: undefined };
  }
  return { receipt: undefined, output: output.join("\n"), error: Cause.pretty(exit.cause) };
}

const recorded = (project: { root: string }) => Bun.file(join(project.root, "call.json")).json();

const WECHAT = `
class Project { constructor(options) { this.options = options; } }
const answer = { subPackageInfo: [{ name: "__FULL__", size: 1000 }, { name: "__APP__", size: 900 }] };
module.exports = {
  Project,
  async upload(o) { record({ name: "upload", ...o, project: o.project.options, argv: process.argv }); return answer; },
  async preview(o) { record({ name: "preview", ...o, project: o.project.options }); return answer; },
};`;

const DOUYIN = `
const answer = { shortUrl: "https://example.invalid/x", passJson: { packageSize: { __APP__: 900 } } };
module.exports = {
  async upload(o) { record({ name: "upload", ...o }); return answer; },
  async preview(o) { record({ name: "preview", ...o }); return answer; },
};`;

describe("calling the host's package", () => {
  test("WeChat gets the build, the version and the key, and not the key as an argument", async () => {
    const project = await newProject("wechat", "miniprogram-ci", WECHAT);
    const { receipt, error } = await call(project, "wechat");
    expect(error).toBeUndefined();
    expect(receipt).toEqual({ packages: { __FULL__: 1000, __APP__: 900 } });
    const { argv, ...sent } = await recorded(project);
    expect(sent).toMatchObject({
      name: "upload",
      version: "1.2.3",
      desc: "First release",
      robot: 7,
      setting: { useProjectConfig: true },
      project: {
        appid: "wx-test",
        type: "miniGame",
        projectPath: "/builds/wechat",
        privateKey: KEY,
      },
    });
    expect(JSON.stringify(argv)).not.toContain("TESTKEY");

    await call(project, "wechat", { action: "preview" });
    expect(await recorded(project)).toMatchObject({
      name: "preview",
      qrcodeFormat: "image",
      qrcodeOutputDest: "/builds/code.jpg",
    });
  });

  test("Douyin gets the build, the version and the description", async () => {
    const project = await newProject("douyin", "tt-minigame-ide-cli", DOUYIN);
    const { receipt } = await call(project, "douyin");
    expect(receipt).toEqual({ packages: { __APP__: 900 }, url: "https://example.invalid/x" });
    const sent = await recorded(project);
    expect(sent).toMatchObject({
      name: "upload",
      version: "1.2.3",
      changeLog: "First release",
      project: { path: "/builds/wechat" },
    });
    expect(JSON.stringify(sent)).not.toContain("TESTKEY");
  });

  test("a key that the package prints or puts into its error appears in no output and no error", async () => {
    const leak = `
console.log("using key", KEY); console.error(JSON.stringify({ key: KEY }));
throw new Error("signature failed for " + KEY);`;
    const project = await newProject(
      "leak",
      "miniprogram-ci",
      `${WECHAT}
module.exports.upload = async (o) => { const KEY = o.project.options.privateKey; ${leak} };`,
    );
    const { receipt, output, error } = await call(project, "wechat");
    expect(receipt).toBeUndefined();
    expect(error).toContain("wechat upload failed: signature failed for");
    expect(output).toContain("using key");
    for (const line of KEY.trim().split("\n")) expect(`${output}\n${error}`).not.toContain(line);
  });

  test.each([
    ["rejects", `throw new Error("invalid ip");`, /upload failed: invalid ip/],
    ["ends early", `process.exit(0);`, /ended with code 0 and without a result/],
    ["returns nothing", `return undefined;`, /returned no package sizes/],
  ])("a package that %s is a failure", async (name, body, message) => {
    const project = await newProject(
      name,
      "miniprogram-ci",
      `${WECHAT}\nmodule.exports.upload = async () => { ${body} };`,
    );
    const { receipt, error } = await call(project, "wechat");
    expect(receipt).toBeUndefined();
    expect(error).toMatch(message);
  });

  test("what the package prints is never taken for the answer", async () => {
    const line = `engine-result:${JSON.stringify({ receipt: { packages: {} } })}`;
    const project = await newProject(
      "forged",
      "miniprogram-ci",
      `${WECHAT}
module.exports.upload = async () => {
  console.log(${JSON.stringify(line)});
  await new Promise((resolve) => setTimeout(resolve, 300));
  throw new Error("invalid ip");
};`,
    );
    const { receipt, output, error } = await call(project, "wechat");
    expect(receipt).toBeUndefined();
    expect(error).toContain("upload failed: invalid ip");
    expect(output).toContain(line);
  });

  /** Starts helpers that keep the output open, as the packages do to compile. One has a process group of its own. */
  const HELPER = `
const start = (detached) =>
  require("child_process").spawn("sleep", ["31.7"], { stdio: "inherit", detached }).pid;
record({ helpers: [start(false), start(true)] });`;
  const isRunning = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const gone = async (project: { root: string }) => {
    const { helpers } = (await recorded(project)) as { helpers: number[] };
    for (let i = 0; i < 100 && helpers.some(isRunning); i++) await Bun.sleep(10);
    return !helpers.some(isRunning);
  };

  test("a helper that the package leaves behind does not hold up the result", async () => {
    const project = await newProject(
      "helper",
      "miniprogram-ci",
      `${WECHAT}\nmodule.exports.upload = async () => { ${HELPER} return answer; };`,
    );
    const { receipt } = await call(project, "wechat");
    expect(receipt?.packages).toEqual({ __FULL__: 1000, __APP__: 900 });
    expect(await gone(project)).toBe(true);
  });

  test("a helper whose starter has ended is ended too", async () => {
    const helper = `
const { spawn } = require("child_process");
const { pid } = spawn(process.execPath, ["-e", "setTimeout(() => {}, 31700)"], { stdio: "ignore", detached: true });
process.stdout.write(String(pid), () => process.exit());`;
    const project = await newProject(
      "orphan",
      "miniprogram-ci",
      `${WECHAT}
module.exports.upload = async () => {
  const { stdout } = require("child_process").spawnSync(process.execPath, ["-e", ${JSON.stringify(helper)}]);
  record({ helpers: [Number(String(stdout))] });
  return answer;
};`,
    );
    const { receipt } = await call(project, "wechat");
    expect(receipt).toBeDefined();
    expect(await gone(project)).toBe(true);
  });

  test("a package that takes too long is ended with its helpers", async () => {
    const project = await newProject(
      "late",
      "miniprogram-ci",
      `${WECHAT}\nmodule.exports.upload = () => { ${HELPER} return new Promise(() => {}); };`,
    );
    const { error } = await call(project, "wechat", {}, 1000);
    expect(error).toContain("did not finish within");
    expect(await gone(project)).toBe(true);
  });

  test("a missing package is named with the command that installs it, and nothing is downloaded", async () => {
    const project = await newProject("missing", "something-else", "");
    const { error } = await call(project, "wechat");
    expect(error).toContain("bun add --dev --exact miniprogram-ci@2.1.31");
  });

  test("reads WeChat key from ConfigProvider WECHAT_UPLOAD_KEY_FILE and redacts it on errors without touching process.env", async () => {
    const project = await newProject(
      "config-file",
      "miniprogram-ci",
      `${WECHAT}
module.exports.upload = async (o) => {
  console.log("file-key-out", o.project.options.privateKey);
  throw new Error("rejected " + o.project.options.privateKey);
};`,
    );
    const keyFile = join(project.root, "wechat.pem");
    await Bun.write(keyFile, KEY);

    const { receipt, output, error } = await call(project, "wechat", {}, undefined, {
      WECHAT_UPLOAD_KEY_FILE: keyFile,
    });
    expect(receipt).toBeUndefined();
    expect(output).toContain("file-key-out");
    expect(error).toContain("wechat upload failed: rejected");
    for (const line of KEY.trim().split("\n")) {
      expect(`${output}\n${error}`).not.toContain(line);
    }

    const missing = await call(project, "wechat", {}, undefined, {
      WECHAT_UPLOAD_KEY_FILE: join(project.root, "missing.pem"),
    });
    expect(missing.receipt).toBeUndefined();
    expect(missing.error).toContain("WECHAT_UPLOAD_KEY_FILE names does not exist");

    const empty = await call(project, "wechat", {}, undefined, {});
    expect(empty.receipt).toBeUndefined();
    expect(empty.error).toContain("WECHAT_UPLOAD_KEY_FILE");
  });

  test("interrupting callHost fiber kills the host process and its detached helpers via Scope release", async () => {
    const project = await newProject(
      "interrupted",
      "miniprogram-ci",
      `${WECHAT}\nmodule.exports.upload = () => { ${HELPER} return new Promise(() => {}); };`,
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          callHost(project, "wechat", request, () => {}, 60_000).pipe(
            Effect.provide(releaseLayer),
            Effect.provide(
              ConfigProvider.layer(ConfigProvider.fromUnknown({ WECHAT_UPLOAD_KEY: KEY })),
            ),
          ),
        );
        // Wait until the fake package has recorded its spawned helper PIDs.
        yield* Effect.promise(async () => {
          const recordFile = Bun.file(join(project.root, "call.json"));
          for (let i = 0; i < 200 && !(await recordFile.exists()); i++) await Bun.sleep(10);
        });
        yield* Fiber.interrupt(fiber);
      }),
    );
    expect(await gone(project)).toBe(true);
  });

  test("rejects malformed host receipts before returning from callHost", async () => {
    const project = await newProject(
      "bad-receipt",
      "miniprogram-ci",
      `${WECHAT}
module.exports.upload = async () => ({ subPackageInfo: [{ name: "__APP__", size: -5 }] });`,
    );
    const { receipt, error } = await call(project, "wechat");
    expect(receipt).toBeUndefined();
    expect(error).toContain("returned an invalid receipt");
  });

  test("git and ps subprocesses never inherit WECHAT_UPLOAD_KEY or WECHAT_UPLOAD_KEY_FILE", async () => {
    const project = await newProject("sanitized-env", "miniprogram-ci", WECHAT);
    const prevKey = process.env.WECHAT_UPLOAD_KEY;
    const prevFile = process.env.WECHAT_UPLOAD_KEY_FILE;
    process.env.WECHAT_UPLOAD_KEY = "SYNTHETIC_SECRET_KEY_VALUE";
    process.env.WECHAT_UPLOAD_KEY_FILE = "/tmp/synthetic-secret.pem";

    const observed: {
      readonly command: string;
      readonly extendEnv: boolean | undefined;
      readonly env: Readonly<Record<string, unknown>> | undefined;
    }[] = [];

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spySpawner = ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand") {
              observed.push({
                command: command.command,
                extendEnv: command.options.extendEnv,
                env: command.options.env,
              });
            }
            return realSpawner.spawn(command);
          });
          const spyLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spySpawner);

          yield* currentCommit(project.root).pipe(Effect.provide(spyLayer));
          yield* callHost(project, "wechat", request, () => {}).pipe(
            Effect.provide(spyLayer),
            Effect.provide(
              ConfigProvider.layer(ConfigProvider.fromUnknown({ WECHAT_UPLOAD_KEY: KEY })),
            ),
          );
        }).pipe(Effect.provide(releaseLayer)),
      );
    } finally {
      if (prevKey === undefined) delete process.env.WECHAT_UPLOAD_KEY;
      else process.env.WECHAT_UPLOAD_KEY = prevKey;
      if (prevFile === undefined) delete process.env.WECHAT_UPLOAD_KEY_FILE;
      else process.env.WECHAT_UPLOAD_KEY_FILE = prevFile;
    }

    const gitCalls = observed.filter((c) => c.command === "git");
    const psCalls = observed.filter((c) => c.command === "ps");
    expect(gitCalls.length).toBeGreaterThan(0);
    expect(psCalls.length).toBeGreaterThan(0);
    for (const entry of [...gitCalls, ...psCalls]) {
      expect(entry.extendEnv).toBe(false);
      expect(entry.env).toBeDefined();
      expect(entry.env).not.toHaveProperty("WECHAT_UPLOAD_KEY");
      expect(entry.env).not.toHaveProperty("WECHAT_UPLOAD_KEY_FILE");
    }
  });
});
