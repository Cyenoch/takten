import { dirname, join } from "node:path";
import { atExit, type MiniGameTarget, type Project } from "@takten/tools-host";
import {
  Config,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Option,
  Redacted,
  Result,
  Schema,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { sanitizedEnv, WECHAT_KEY_ENV, WECHAT_KEY_FILE_ENV } from "./env";
import { errorMessage, HostCallError, ReleaseError } from "./errors";
import { ReceiptSchema } from "./manifest";

export interface HostRequest {
  readonly action: "upload" | "preview";
  /** The folder of the build. */
  readonly dir: string;
  readonly appid: string;
  readonly version: string;
  readonly description: string;
  /** Where the picture with the QR code goes. */
  readonly qrcode: string;
  /** WeChat only: which of the 30 upload robots, so that versions of several branches stay apart. */
  readonly robot: number;
}

export interface Receipt {
  /** Bytes by package, as the host counts them. Empty if it does not say. */
  readonly packages: Readonly<Record<string, number>>;
  /** Where the version can be opened, if the host says. */
  readonly url?: string;
}

interface HostTool {
  /** The official package, which a project installs itself: it brings hundreds of others. */
  readonly package: string;
  /** The version this was written for. */
  readonly version: string;
  /** Run by Node, which is what the packages are made for. */
  readonly script: string;
  /** Reads the upload key, if there is one, wrapped in `Redacted`. */
  readonly secret: Effect.Effect<
    Option.Option<Redacted.Redacted<string>>,
    ReleaseError,
    FileSystem.FileSystem
  >;
}

const KEY = WECHAT_KEY_ENV;
const KEY_FILE = WECHAT_KEY_FILE_ENV;

const decodeReceiptStrict = Schema.decodeUnknownResult(ReceiptSchema);

const wechatKeyConfig = Config.option(Config.Redacted(KEY));
const wechatKeyFileConfig = Config.option(Config.String(KEY_FILE));

const wechatKey: Effect.Effect<
  Option.Option<Redacted.Redacted<string>>,
  ReleaseError,
  FileSystem.FileSystem
> = Effect.gen(function* () {
  const keyOpt = yield* Effect.mapError(
    Effect.gen(function* () {
      return yield* wechatKeyConfig;
    }),
    (cause) =>
      new ReleaseError({ reason: `invalid ${KEY} configuration: ${errorMessage(cause)}`, cause }),
  );
  if (Option.isSome(keyOpt) && Redacted.value(keyOpt.value).length > 0) {
    return keyOpt;
  }
  const fileOpt = yield* Effect.mapError(
    Effect.gen(function* () {
      return yield* wechatKeyFileConfig;
    }),
    (cause) =>
      new ReleaseError({
        reason: `invalid ${KEY_FILE} configuration: ${errorMessage(cause)}`,
        cause,
      }),
  );
  const file = Option.isSome(fileOpt) ? fileOpt.value : "";
  if (file === "") {
    return yield* new ReleaseError({
      reason: `WeChat needs the upload key of the game (mp.weixin.qq.com, development settings); set ${KEY_FILE} to the path of the key file, or ${KEY} to its content`,
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const present = yield* fs
    .exists(file)
    .pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({ reason: `cannot inspect ${KEY_FILE}: ${errorMessage(cause)}`, cause }),
      ),
    );
  if (!present) {
    return yield* new ReleaseError({
      reason: `the file that ${KEY_FILE} names does not exist`,
    });
  }
  const text = yield* fs
    .readFileString(file)
    .pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({ reason: `cannot read ${KEY_FILE}: ${errorMessage(cause)}`, cause }),
      ),
    );
  return Option.some(Redacted.make(text));
});

const HOSTS: Readonly<Record<MiniGameTarget, HostTool>> = {
  wechat: {
    package: "miniprogram-ci",
    version: "2.1.31",
    script: join(import.meta.dir, "hosts/wechat.cjs"),
    secret: wechatKey,
  },
  douyin: {
    package: "tt-minigame-ide-cli",
    version: "2.1.2",
    script: join(import.meta.dir, "hosts/douyin.cjs"),
    // A person logs in with `tmg login`, and the package keeps the session itself.
    secret: Effect.succeed(Option.none()),
  },
};

const findPackage = (name: string, from: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    for (let dir = from; ; dir = dirname(dir)) {
      const found = join(dir, "node_modules", name);
      const exists = yield* fs.exists(join(found, "package.json")).pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({
              reason: `cannot inspect ${join(found, "package.json")}: ${errorMessage(cause)}`,
              cause,
            }),
        ),
      );
      if (exists) return found;
      if (dir === dirname(dir)) return undefined;
    }
  });

/** Removes a key from text, also when its lines are broken in another way or escaped. */
function redact(text: string, secret: Option.Option<Redacted.Redacted<string>>): string {
  if (Option.isNone(secret)) return text;
  const raw = Redacted.value(secret.value);
  const parts = [raw, ...raw.split(/\r?\n|\\n/)].map((part) => part.trim());
  return parts
    .filter((part) => part.length >= 8)
    .reduce((result, part) => result.replaceAll(part, "[key]"), text);
}

/** A package that waits for an answer, e.g. to log in, would never end. */
const TIMEOUT_MS = 10 * 60_000;

/** For the last lines after the package has ended. A helper that was not found may keep the output open. */
const OUTPUT_MS = 1000;

/** What a stream has sent so far, and when it ends. */
function collect(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = "";
  const read = async () => {
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  };
  return { ended: read(), text: () => text };
}

/** In the environment of the package and of everything that it starts. */
const CALL = "ENGINE_HOST_CALL";

function parseParents(output: string): Map<number, number> {
  const trimmed = output.trim();
  if (trimmed === "") return new Map();
  const entries: [number, number][] = [];
  for (const line of trimmed.split("\n")) {
    const [pidText, ppidText] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    if (Number.isInteger(pid) && Number.isInteger(ppid)) entries.push([pid, ppid]);
  }
  return new Map(entries);
}

const parents = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const stdout = yield* spawner
    .string(
      ChildProcess.make("ps", ["-A", "-o", "pid=,ppid="], {
        env: sanitizedEnv(),
        extendEnv: false,
      }),
    )
    .pipe(Effect.orElseSucceed(() => ""));
  return parseParents(stdout);
});

function collectDescendants(
  pid: number,
  running: ReadonlyMap<number, number>,
  call: string,
  ewwOutput: string,
): number[] {
  const found = new Set([pid]);
  for (const line of ewwOutput.split("\n")) {
    if (line.includes(`${CALL}=${call}`)) {
      const parsed = Number.parseInt(line, 10);
      if (Number.isInteger(parsed)) found.add(parsed);
    }
  }
  // Those that are added on the way get their turn too.
  for (const starter of found) {
    for (const [id, parent] of running) if (parent === starter) found.add(id);
  }
  found.delete(pid);
  return [...found];
}

/**
 * Everything that a running process has started, and what that has started. A helper whose starter has ended belongs to
 * process 1; it is found by `call` in its environment, which is only read of such processes that were not there `before`.
 * macOS does not show it of its own programs, such as `sleep`.
 */
const helpersOf = (pid: number, call: string, before: ReadonlySet<number>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const running = yield* parents;
    const left = [...running].flatMap(([id, parent]) =>
      parent === 1 && !before.has(id) ? id : [],
    );
    const ewwOutput =
      left.length > 0
        ? yield* spawner
            .string(
              ChildProcess.make("ps", ["eww", "-o", "pid=,command=", "-p", left.join(",")], {
                env: sanitizedEnv(),
                extendEnv: false,
              }),
            )
            .pipe(Effect.orElseSucceed(() => ""))
        : "";
    return collectDescendants(pid, running, call, ewwOutput);
  });

/** Synchronous fallback exclusively for the Node/Bun `process.on("exit")` signal hook. */
function helpersOfSync(pid: number, call: string, before: ReadonlySet<number>): number[] {
  const env = sanitizedEnv();
  const running = parseParents(
    Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="], { env }).stdout.toString(),
  );
  const left = [...running].flatMap(([id, parent]) => (parent === 1 && !before.has(id) ? id : []));
  const ewwOutput =
    left.length > 0
      ? Bun.spawnSync(["ps", "eww", "-o", "pid=,command=", "-p", left.join(",")], {
          env,
        }).stdout.toString()
      : "";
  return collectDescendants(pid, running, call, ewwOutput);
}

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    // Nothing of it is running any more. macOS says EPERM while it still knows the processes.
    const { code = "" } = error as NodeJS.ErrnoException;
    if (!["ESRCH", "EPERM"].includes(code)) throw error;
  }
}

/**
 * Hands a finished build to the official tool of the host. It runs in a process of its own, gets the key through
 * standard input and never through arguments, which other programs can see, and its output is searched for the key.
 * `onOutput` gets what the tool prints.
 */
export const callHost: (
  project: Project,
  target: MiniGameTarget,
  request: HostRequest,
  onOutput: (line: string) => void,
  timeoutMs?: number,
) => Effect.Effect<
  Receipt,
  HostCallError | ReleaseError,
  FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
> = Effect.fn("Release.callHost")(function* (
  project: Project,
  target: MiniGameTarget,
  request: HostRequest,
  onOutput: (line: string) => void,
  timeoutMs = TIMEOUT_MS,
) {
  const host = HOSTS[target];
  const installed = yield* findPackage(host.package, project.root);
  if (!installed) {
    return yield* new ReleaseError({
      reason: `${target} needs its official package, which is not installed; run in ${project.root}: bun add --dev --exact ${host.package}@${host.version}`,
    });
  }
  const node = Bun.which("node");
  if (!node) {
    return yield* new ReleaseError({
      reason: `${host.package} needs Node.js, which is not installed`,
    });
  }
  const secret = yield* host.secret;
  const env = sanitizedEnv();
  const answered = yield* Deferred.make<HostAnswer>();
  const call = crypto.randomUUID();
  const before = new Set((yield* parents).keys());

  const end = (pid: number) =>
    Effect.gen(function* () {
      // Some have a group of their own.
      const helpers = yield* helpersOf(pid, call, before);
      yield* Effect.sync(() => {
        kill(-pid);
        helpers.forEach(kill);
      });
    });

  const { answer, timedOut, code, combinedOutput } = yield* Effect.scoped(
    Effect.gen(function* () {
      const spawned = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const child = Bun.spawn([node, host.script], {
            cwd: project.root,
            stdin: new Blob([
              JSON.stringify({
                ...request,
                package: installed,
                secret: Option.isSome(secret) ? Redacted.value(secret.value) : undefined,
              }),
            ]),
            stdout: "pipe",
            stderr: "pipe",
            // Apart from what the package prints.
            ipc: (message) => {
              Deferred.doneUnsafe(answered, Effect.succeed(message as HostAnswer));
            },
            serialization: "json",
            // The Douyin package reports usage to its maker unless told not to.
            env: { ...env, ALLOW_REPORT_EVENT: "no", [CALL]: call },
            // A process group of its own, to end its helpers too.
            detached: true,
          });
          // Ctrl-C only reaches the group of the terminal.
          const forget = atExit(() => {
            const helpers = helpersOfSync(child.pid, call, before);
            kill(-child.pid);
            helpers.forEach(kill);
          });
          return { child, forget, stdout: collect(child.stdout), stderr: collect(child.stderr) };
        }),
        ({ child, forget }) =>
          end(child.pid).pipe(Effect.ensuring(Effect.sync(() => forget())), Effect.ignore),
      );
      const raced = yield* Effect.raceFirst(
        Deferred.await(answered),
        Effect.promise(() => spawned.child.exited).pipe(
          Effect.as<HostAnswer | undefined>(undefined),
        ),
      ).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
      const isLate = Option.isNone(raced);
      const got = Option.isSome(raced) ? raced.value : undefined;
      yield* end(spawned.child.pid);
      const exitCode = yield* Effect.promise(() => spawned.child.exited);
      yield* Effect.promise(() => Promise.all([spawned.stdout.ended, spawned.stderr.ended])).pipe(
        Effect.timeoutOption(Duration.millis(OUTPUT_MS)),
      );
      return {
        answer: got,
        timedOut: isLate,
        code: exitCode,
        combinedOutput: `${spawned.stdout.text()}\n${spawned.stderr.text()}`,
      };
    }),
  );

  const lines = redact(combinedOutput, secret).split("\n");
  for (const line of lines) if (line.trim() !== "") onOutput(line);
  if (answer && "receipt" in answer) {
    const parsed = decodeReceiptStrict(answer.receipt, {
      errors: "all",
      onExcessProperty: "error",
    });
    if (Result.isFailure(parsed)) {
      return yield* new HostCallError({
        target,
        action: request.action,
        reason: `${host.package} returned an invalid receipt:\n${parsed.failure.message}`,
      });
    }
    return parsed.success;
  }
  const reason =
    answer && "error" in answer
      ? redact(answer.error, secret)
      : timedOut
        ? `${host.package} did not finish within ${timeoutMs / 60_000} minutes; look at the host's site before you try again`
        : `${host.package} ended with code ${code} and without a result`;
  return yield* new HostCallError({ target, action: request.action, reason });
});

type HostAnswer = { readonly receipt: Receipt } | { readonly error: string };
