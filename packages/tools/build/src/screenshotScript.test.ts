import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliUsageError, ENGINE_ROOT, ProblemError } from "@takten/tools-host";
import { Effect } from "effect";

import {
  captureScreenshot,
  defineScreenshotScenario,
  loadScreenshotScenario,
  openPlayHost,
  PlayedGame,
  resolveScreenshotOutPath,
} from "./play";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-screenshot-script-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

describe("resolveScreenshotOutPath", () => {
  test("permits contained relative paths and rejects traversal, NUL bytes, directories, and symlink escapes", async () => {
    const outRoot = join(temp, "out-root");
    const outsideDir = join(temp, "outside-dir");
    await mkdir(join(outRoot, "existing-dir"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, join(outRoot, "escape-link"));

    const nested = resolveScreenshotOutPath(outRoot, "sub/checkpoint.png");
    expect(nested.endsWith("/sub/checkpoint.png")).toBe(true);

    expect(() => resolveScreenshotOutPath(outRoot, "escape-link/pwn.png")).toThrow(/symbolic link/);
    expect(() => resolveScreenshotOutPath(outRoot, "../outside-dir/pwn.png")).toThrow(/\.\./);
    expect(() => resolveScreenshotOutPath(outRoot, join(outsideDir, "pwn.png"))).toThrow(
      /relative to the output directory/,
    );
    expect(() => resolveScreenshotOutPath(outRoot, "bad\0.png")).toThrow(/NUL/);
    expect(() => resolveScreenshotOutPath(outRoot, "existing-dir")).toThrow(/is a directory/);
    expect(existsSync(join(outsideDir, "pwn.png"))).toBe(false);
  });
});

describe("loadScreenshotScenario", () => {
  test("loads default defineScreenshotScenario export and named run export, and rejects invalid scripts", async () => {
    const defaultScript = join(temp, "default-scenario.ts");
    await Bun.write(
      defaultScript,
      `import { defineScreenshotScenario } from ${JSON.stringify(join(import.meta.dir, "play.ts"))};
export default defineScreenshotScenario(async (game) => {
  await game.frames({}, 2);
});
`,
    );
    const loadedDefault = await loadScreenshotScenario(defaultScript);
    expect(typeof loadedDefault).toBe("function");

    const namedScript = join(temp, "named-scenario.ts");
    await Bun.write(
      namedScript,
      `export async function run(game: { frames(input: object, n: number): Promise<unknown> }) {
  await game.frames({}, 1);
}
`,
    );
    const loadedNamed = await loadScreenshotScenario(namedScript);
    expect(typeof loadedNamed).toBe("function");

    const calls: number[] = [];
    const fakeGame = {
      async frames(_input: object, n: number) {
        calls.push(n);
      },
    } as unknown as PlayedGame;

    const cjsRunScript = join(temp, "cjs-run-scenario.cjs");
    await Bun.write(
      cjsRunScript,
      `exports.run = async function run(game) {
  await game.frames({}, 3);
};
`,
    );
    const loadedCjsRun = await loadScreenshotScenario(cjsRunScript);
    expect(typeof loadedCjsRun).toBe("function");
    await loadedCjsRun(fakeGame);

    // Rapid same-millisecond overwrites must load the latest module rather than a stale cached one.
    const reloadScript = join(temp, "rapid-reload.ts");
    await Bun.write(
      reloadScript,
      `export default async function(game: { frames(input: object, n: number): Promise<void> }) {
  await game.frames({}, 11);
}
`,
    );
    const firstFn = await loadScreenshotScenario(reloadScript);
    await firstFn(fakeGame);
    await Bun.write(
      reloadScript,
      `export default async function(game: { frames(input: object, n: number): Promise<void> }) {
  await game.frames({}, 22);
}
`,
    );
    const secondFn = await loadScreenshotScenario(reloadScript);
    await secondFn(fakeGame);
    expect(calls).toEqual([3, 11, 22]);

    await expect(loadScreenshotScenario(join(temp, "missing.ts"))).rejects.toThrow(CliUsageError);
    await expect(loadScreenshotScenario(temp)).rejects.toThrow(/is a directory/);
    const jsonFile = join(temp, "flow.json");
    await Bun.write(jsonFile, "{}");
    await expect(loadScreenshotScenario(jsonFile)).rejects.toThrow(/must be a \.ts/);
    await expect(loadScreenshotScenario("bad\0.ts")).rejects.toThrow(/NUL/);

    const noExport = join(temp, "no-export.ts");
    await Bun.write(noExport, `export const helper = 42;\n`);
    await expect(loadScreenshotScenario(noExport)).rejects.toThrow(ProblemError);

    const nonFnDefault = join(temp, "bad-default.ts");
    await Bun.write(nonFnDefault, `export default { notAFunction: true };\n`);
    await expect(loadScreenshotScenario(nonFnDefault)).rejects.toThrow(ProblemError);
  });
});

describe("PlayedGame.waitUntil and conditional helpers", () => {
  test("waitUntil succeeds once condition becomes true after N steps and fails with label + step count when maxSteps expires", async () => {
    const project = join(temp, "wait-until-project");
    await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), project, { recursive: true });
    await Bun.write(join(project, "takten.json"), JSON.stringify({ name: "wait-until-project" }));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* openPlayHost(project);
          const { game } = yield* PlayedGame.open(host, {
            width: 320,
            height: 180,
            outDir: join(temp, "wait-shots"),
          });

          // Succeeds immediately when already in start scene.
          yield* Effect.tryPromise(() => game.waitForScene("main", { maxSteps: 0 }));
          expect(game.state.step).toBe(0);

          // Hold move.right and wait until player moves past x >= 40 across N steps.
          yield* Effect.tryPromise(() => game.frames({ actions: { "move.right": true } }, 0));
          yield* Effect.tryPromise(() =>
            game.waitUntil(
              async (g) => {
                const seen = await g.entities({ components: ["Transform2D"], limit: 5 });
                const x = (seen.entities[0]?.components.Transform2D as { x: number } | undefined)
                  ?.x;
                return x !== undefined && x >= 40;
              },
              { maxSteps: 60, stepFrames: 2, label: "player moves right to x>=40" },
            ),
          );
          expect(game.state.step).toBeGreaterThan(0);
          expect(game.state.step).toBeLessThanOrEqual(60);

          // Timeout reports label, elapsed step range, maxSteps, scene, and ui summary without hanging.
          let timeoutError: unknown;
          yield* Effect.tryPromise(async () => {
            try {
              await game.waitUntil(() => false, {
                maxSteps: 5,
                stepFrames: 2,
                label: "impossible boss phase",
              });
            } catch (error) {
              timeoutError = error;
            }
          });
          expect(timeoutError).toBeInstanceOf(Error);
          const message = (timeoutError as Error).message;
          expect(message).toContain("impossible boss phase");
          expect(message).toContain("maxSteps=5");
          expect(message).toContain("after 5 frame(s)");
          expect(message).toContain("scene=scenes/main.scene");
          expect(message).toContain("ui:");

          // Contained shot writes PNG under outDir and records step + path.
          const shot = yield* Effect.tryPromise(() => game.shot("nested/after-move.png"));
          expect(shot.bytes.byteLength).toBeGreaterThan(100);
          expect(shot.step).toBe(game.state.step);
          expect(existsSync(shot.path)).toBe(true);
        }),
      ),
    );
  });
});

describe("captureScreenshot resource cleanup", () => {
  test("keeps server, route, and webview open while running and closes all upon waitUntil timeout", async () => {
    const project = join(temp, "cleanup-project");
    await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), project, { recursive: true });
    await Bun.write(join(project, "takten.json"), JSON.stringify({ name: "cleanup-project" }));

    let activeRoutes = 0;
    let activeServers = 0;
    let closeCalls = 0;
    let sawActiveWhileServing = false;
    let boundUrl = "";
    const originalClose = Bun.WebView.prototype.close;
    const countedSpy = spyOn(Bun.WebView.prototype, "close").mockImplementation(function (
      this: Bun.WebView,
    ) {
      closeCalls++;
      return originalClose.call(this);
    });

    try {
      await expect(
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const baseHost = yield* openPlayHost(project);
              const trackedHost: typeof baseHost = {
                ...baseHost,
                server: {
                  ...baseHost.server,
                  route(path, handler, owner) {
                    return Effect.gen(function* () {
                      yield* baseHost.server.route(
                        path,
                        async (request, subPath) => {
                          if (activeRoutes === 1 && activeServers === 1 && closeCalls === 0) {
                            sawActiveWhileServing = true;
                          }
                          return handler(request, subPath);
                        },
                        owner,
                      );
                      activeRoutes++;
                      yield* Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          activeRoutes--;
                        }),
                      );
                    });
                  },
                  listen(options) {
                    return Effect.gen(function* () {
                      const server = yield* baseHost.server.listen(options);
                      boundUrl = server.url;
                      activeServers++;
                      yield* Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          activeServers--;
                        }),
                      );
                      return server;
                    });
                  },
                },
              };
              const failingScenario = defineScreenshotScenario(async (game) => {
                await game.waitForText("NeverAppears", {
                  maxSteps: 3,
                  label: "missing banner text",
                });
              });
              return yield* captureScreenshot(trackedHost, {
                width: 320,
                height: 180,
                scenario: failingScenario,
              });
            }),
          ),
        ),
      ).rejects.toThrow(/missing banner text/);

      expect(sawActiveWhileServing).toBe(true);
      expect(activeRoutes).toBe(0);
      expect(activeServers).toBe(0);
      expect(closeCalls).toBe(1);
      expect(boundUrl.length).toBeGreaterThan(0);
      await expect(fetch(boundUrl)).rejects.toThrow();
    } finally {
      countedSpy.mockRestore();
    }
  });

  test("rejects backwards --step target while still releasing scoped resources", async () => {
    const project = join(temp, "backwards-step-project");
    await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), project, { recursive: true });
    await Bun.write(
      join(project, "takten.json"),
      JSON.stringify({ name: "backwards-step-project" }),
    );

    const scenario = defineScreenshotScenario(async (game) => {
      await game.frames({}, 6);
    });

    await expect(
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const host = yield* openPlayHost(project);
            return yield* captureScreenshot(host, {
              width: 320,
              height: 180,
              step: 3,
              scenario,
            });
          }),
        ),
      ),
    ).rejects.toThrow(/--step \(3\) is earlier than step 6/);
  });
});
