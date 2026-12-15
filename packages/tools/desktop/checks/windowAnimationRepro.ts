// Minimal reproducer for the Electrobun 2.0.8 macOS 90th-window stall (docs/plans/electrobun.md §14).
// Run: `bun packages/tools/desktop/checks/windowAnimationRepro.ts`
//
// Without disabling automatic window animations, each `BrowserWindow` opened on macOS with default
// `NSWindow.animationBehavior` spawns an `_NSWindowTransformAnimation` thread (`-[NSAnimation _runBlocking]`
// on `com.apple.root.user-interactive-qos`). When the macOS console session is locked or display-asleep,
// those threads never exit; after 90 windows, libdispatch hits `Dispatch Thread Soft Limit: 90` and
// starves WebKit so the 90th webview hangs before sending its HTTP request.
import { homedir } from "node:os";

import { BunRuntime } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";

import { CACHE } from "../src/toolchain/cache";
import { build, setup } from "../src/toolchain/hutch";
import { checkFolder, runProgram, services } from "./support";

const REPRO_APP = `import { BrowserWindow } from "electrobun/main/browser-window";
import { quit } from "electrobun/main/utils";

let loaded: (() => void) | undefined;
let requests = 0;

const server = Bun.serve({
  hostname: "localhost",
  port: 0,
  fetch: (req) => {
    requests++;
    if (new URL(req.url).pathname === "/ping") {
      loaded?.();
      loaded = undefined;
      return new Response("ok");
    }
    return new Response("<!doctype html><script>fetch('/ping', { mode: 'no-cors' });</script>", {
      headers: { "content-type": "text/html" },
    });
  },
});

const origin = \`http://localhost:\${server.port}\`;
const base = new BrowserWindow({
  title: "repro-base",
  frame: { x: 40, y: 60, width: 200, height: 150 },
  url: null,
  sandbox: true,
  allowedProtocols: { views: false, appData: false },
  navigationRules: null,
});
base.webview.loadURL(\`\${origin}/\`);
await Bun.sleep(200);

let completed = 0;
for (let i = 1; i <= 100; i++) {
  const win = new BrowserWindow({
    title: \`repro-\${i}\`,
    frame: { x: 40, y: 60, width: 200, height: 150 },
    url: null,
    sandbox: true,
    allowedProtocols: { views: false, appData: false },
    navigationRules: null,
  });
  const ok = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      loaded = undefined;
      resolve(false);
    }, 3000);
    loaded = () => {
      clearTimeout(timer);
      resolve(true);
    };
    win.webview.loadURL(\`\${origin}/?i=\${i}\`);
  });
  if (!ok) {
    const sample = Bun.spawnSync(["sample", String(process.pid), "1", "-mayDie"]).stdout.toString();
    const head = sample.split("Total number in stack")[0] ?? sample;
    const animThreads = (head.match(/\\[NSAnimation _runBlocking\\]/g) ?? []).length;
    const hitSoftLimit = sample.includes("Dispatch Thread Soft Limit");
    console.log(
      \`STALLED at window #\${win.id} (completed=\${completed}, requests=\${requests}, animThreads=\${animThreads}, hitSoftLimit=\${hitSoftLimit})\`,
    );
    server.stop(true);
    quit(1);
    break;
  }
  completed = i;
  win.close();
}

if (completed === 100) {
  console.log(\`PASSED 100 windows (requests=\${requests})\`);
  server.stop(true);
  quit(0);
}
`;

/** libdispatch's limit of worker threads blocked in synchronous work on one QoS queue. */
const DISPATCH_THREAD_SOFT_LIMIT = 90;

const run = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* setup(CACHE);
  const project = `${yield* checkFolder}/window-animation-repro`;
  yield* fs.makeDirectory(project, { recursive: true });
  yield* fs.writeFileString(`${project}/main.ts`, REPRO_APP);
  const identifier = `dev.takten.repro.anim90-${crypto.randomUUID()}`;
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      [
        "Library/Application Support",
        "Library/Caches",
        "Library/WebKit",
        "Library/HTTPStorages",
        ".local/share",
        ".cache",
      ],
      (dir) => fs.remove(`${homedir()}/${dir}/${identifier}`, { recursive: true, force: true }),
    ).pipe(
      Effect.andThen(
        fs.remove(`${homedir()}/Library/Preferences/${identifier}.plist`, { force: true }),
      ),
      Effect.orDie,
    ),
  );
  const { bundle } = yield* build(
    project,
    {
      kind: "game",
      name: "repro-anim90",
      identifier,
      version: "0.0.1",
      entry: "main.ts",
      activateOnLaunch: false,
    },
    "dev",
    CACHE,
  );
  const [launcher] = yield* Effect.promise(() =>
    Array.fromAsync(new Bun.Glob("**/launcher").scan({ cwd: bundle, absolute: true })),
  );
  if (!launcher) return yield* Effect.fail(new Error(`no launcher in ${bundle}`));
  const { exitCode, output } = yield* runProgram(launcher).pipe(Effect.timeout("2 minutes"));
  console.log(output);
  if (exitCode === 0 && output.includes("PASSED 100 windows")) {
    console.log("Completed 100 windows without stalling (mitigation active or display unlocked).");
    return;
  }
  const stallMatch =
    /STALLED at window #(\d+) \(completed=(\d+), requests=(\d+), animThreads=(\d+), hitSoftLimit=(true|false)\)/.exec(
      output,
    );
  // A stall is this defect only with proof that dispatch ran out of threads: `sample` names the soft limit, or as
  // many animation threads are blocked as the limit allows.
  if (
    exitCode === 1 &&
    stallMatch !== null &&
    (stallMatch[5] === "true" || Number(stallMatch[4]) >= DISPATCH_THREAD_SOFT_LIMIT)
  ) {
    console.log(
      `Reproduced animation-thread stall at window #${stallMatch[1]} (completed=${stallMatch[2]}, animThreads=${stallMatch[4]}, hitSoftLimit=${stallMatch[5]}).`,
    );
    return;
  }
  return yield* Effect.fail(
    new Error(
      `reproducer failed without matching animation-thread stall signature (exitCode=${exitCode}):\n${output}`,
    ),
  );
}).pipe(Effect.scoped);

run.pipe(Effect.provide(services), BunRuntime.runMain);
