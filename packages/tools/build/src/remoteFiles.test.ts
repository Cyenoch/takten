import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import {
  downloadError,
  Platform,
  type PlatformApi,
  type PlatformFileStore,
  type SubpackageProgress,
} from "@takten/platform";
import { headlessPlatform } from "@takten/platform/headless";
import { runTest } from "@takten/core/testing";
import { createHostEffect } from "@takten/tools-host";
import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect";

import { BuildServiceKey, type BuildCheck } from "./build";
import { buildTools } from "./index";
import { withAssetPaths } from "./runtime/assetPaths";
import { remoteName, withRemoteFiles } from "./runtime/remoteFiles";
import { steadyAddress } from "./steadyAddress";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-remote-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

/** The test plays. `play` is a variable of the script, and the build calls `configure` without it. */
const GAME = `import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { Effect } from "effect";
if (typeof play !== "undefined" && play.crash) throw new Error(play.crash);
export const inputs = [];
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    if (typeof play !== "undefined") {
      const result = play(platform, Effect.runPromise);
      if (result) {
        yield* Effect.isEffect(result) ? result : Effect.promise(() => Promise.resolve(result));
      }
    }
    return createApp(options);
  });
`;
const AUTHORING = `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`;
const MAP = "岩洞".repeat(1000);
const SONG = new Uint8Array(50_000).map((_, i) => i % 251);

/** A game whose subpackage "cave" is on a server. `respond` can answer instead of it. */
async function newGame(
  name: string,
  layout?: { subpackages: Record<string, unknown>; files: Record<string, Uint8Array> },
) {
  const root = join(temp, name);
  let respond: (name: string) => Promise<Response> | Response | undefined = () => undefined;
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const file = new URL(request.url).pathname.replace("/game/", "");
      asked.push(file);
      const answer = await respond(file);
      if (answer) return answer;
      const found = Bun.file(join(root, "dist/wechat-remote", file));
      return (await found.exists()) ? new Response(found) : new Response(null, { status: 404 });
    },
  });
  const address = await steadyAddress("127.0.0.1");
  address.leadTo(server.port);
  const write = (files: Record<string, string | Uint8Array>) =>
    Promise.all(Object.entries(files).map(([path, data]) => Bun.write(join(root, path), data)));
  await write({
    "takten.json": JSON.stringify({
      name,
      remoteUrl: `http://127.0.0.1:${address.port}/game`,
      subpackages: layout?.subpackages ?? {
        cave: { assets: ["cave/**"], scenes: ["cave.scene"], remote: true },
      },
    }),
    "src/main.ts": GAME,
    "src/authoring.ts": AUTHORING,
    "scenes/main.scene": `{"entities":{}}`,
    "cave.scene": `{"entities":{}}`,
    "assets/here.txt": "in the package",
    ...(layout?.files ?? { "assets/cave/map.txt": MAP, "assets/cave/song.mp3": SONG }),
  });
  const scope = Scope.makeUnsafe();
  const buildService = await Effect.runPromise(
    Effect.gen(function* () {
      const host = yield* createHostEffect();
      yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      yield* host.project.open(root);
      return yield* host.service(BuildServiceKey);
    }).pipe(Scope.provide(scope)),
  );
  return {
    root,
    asked,
    write,
    build: () => Effect.runPromise(buildService.run("wechat")),
    check: (check: BuildCheck) =>
      Effect.runPromise(buildService.check("test", check).pipe(Scope.provide(scope))),
    answer: (next: typeof respond) => (respond = next),
    stopServer: () => address.leadTo(),
    startServer: () => address.leadTo(server.port),
    async [Symbol.asyncDispose]() {
      address.close();
      await server.stop(true);
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
}

interface Dialog {
  readonly content: string;
  readonly showCancel: boolean;
  readonly confirmText?: string;
  success(result: { confirm: boolean }): void;
}
type HostError = (error: { message: string }) => void;

type Callbacks = { success(result?: unknown): void; fail(error: { errMsg: string }): void };

interface PhonePlatform {
  fetchText(url: string): Promise<string>;
  fetchBytes(url: string): Promise<Uint8Array<ArrayBuffer>>;
  loadSubpackage(name: string, onProgress?: (progress: SubpackageProgress) => void): Promise<void>;
}

/** The files of one phone. Every `start` is a new process of the game in `dist/wechat`. */
function newPhone(root: string, scheme: "wxfile" | "http" = "wxfile") {
  const phoneRoot = `${root}-phone`;
  const folder = join(phoneRoot, "usr/engine-files");
  /** Where a path of the host is: on the phone, or in the package. */
  const disk = (path: string) => {
    const own = path.startsWith(`${scheme}://`);
    return own ? join(phoneRoot, path.slice(scheme.length + 3)) : join(root, "dist/wechat", path);
  };
  const phone = { full: false, show: () => {}, hide: () => {} };
  /** What the player sees of the host, oldest first. */
  const titles: string[] = [];
  const dialogs: Dialog[] = [];
  const firstDialog = Promise.withResolvers<Dialog>();
  const errors = new Set<HostError>();
  let started = () => {};
  let temps = 0;
  const answer = ({ success, fail }: Callbacks, result: Promise<unknown>) =>
    void result.then(success, (error: Error) => fail({ errMsg: error.message }));
  const files = {
    access: (o: Callbacks & { path: string }) => answer(o, stat(disk(o.path))),
    mkdir: (o: Callbacks & { dirPath: string }) =>
      answer(o, mkdir(disk(o.dirPath), { recursive: true })),
    unlink: (o: Callbacks & { filePath: string }) => answer(o, unlink(disk(o.filePath))),
    readFile(o: Callbacks & { filePath: string; encoding?: string }) {
      const file = Bun.file(disk(o.filePath));
      answer(
        o,
        (o.encoding ? file.text() : file.arrayBuffer()).then((data) => ({ data })),
      );
    },
    stat(o: Callbacks & { path: string }) {
      const list = async () => {
        const dir = disk(o.path);
        const names = await readdir(dir);
        if (scheme === "http" && names.length === 0) return { stats: await stat(dir) };
        const entries = ["", ...names].map(async (name) => {
          const path = `/${name}`;
          const stats = await stat(join(dir, name));
          return scheme === "http" ? { path, stats } : { path, stat: stats };
        });
        return { stats: await Promise.all(entries) };
      };
      answer(o, list());
    },
    saveFile(o: Callbacks & { tempFilePath: string; filePath: string }) {
      if (phone.full) o.fail({ errMsg: "the maximum size of the file storage limit is exceeded" });
      else answer(o, rename(disk(o.tempFilePath), disk(o.filePath)));
    },
  };
  const known = {
    env: { USER_DATA_PATH: `${scheme}://usr` },
    getPerformance: () => performance,
    onShow: (listener: () => void) => (phone.show = listener),
    onHide: (listener: () => void) => (phone.hide = listener),
    getFileSystemManager: () => files,
    getAppBaseInfo: () => ({ language: "zh_CN" }),
    showLoading: ({ title }: { title: string }) => void titles.push(title),
    hideLoading: () => {},
    showModal(dialog: Dialog) {
      dialogs.push(dialog);
      firstDialog.resolve(dialog);
    },
    onError: (listener: HostError) => void errors.add(listener),
    offError: (listener: HostError) => void errors.delete(listener),
    getWindowInfo: () => ({ windowWidth: 800, windowHeight: 400, pixelRatio: 2 }),
    downloadFile(o: Callbacks & { url: string }) {
      const download = async () => {
        const response = await fetch(o.url);
        const tempFilePath = `${scheme}://tmp/${temps++}`;
        await Bun.write(disk(tempFilePath), await response.bytes());
        return { tempFilePath, statusCode: response.status };
      };
      answer(o, download());
      return { onProgressUpdate: () => {} };
    },
  };
  const wx = new Proxy(known, {
    get: (target, key) => Reflect.get(target, key) ?? (() => ({})),
  });
  const own = {
    files: () => readdir(folder),
    damage: async (name: string) =>
      writeFile(join(folder, name), (await Bun.file(join(folder, name)).bytes()).subarray(0, 9)),
    titles,
    dialogs,
    firstDialog: firstDialog.promise,
    /** Runs the script; `play` is what the game does in `configure`. */
    async run(
      play: ((
        platform: PlatformApi,
        runPromise: <A, E>(eff: import("effect").Effect.Effect<A, E>) => Promise<A>,
      ) => unknown) & { crash?: string },
    ): Promise<void> {
      const script = (file: string) => Bun.file(join(root, "dist/wechat", file)).text();
      const runtime = await script("subpackages/runtime/game.js");
      // The delays between attempts are not what is tested.
      const soon = (run: () => void) => setTimeout(run, 1);
      let first = true;
      // Draw the first picture. Leave subsequent display requests idle while testing downloads.
      const draw = (run: () => void) => {
        if (first) {
          first = false;
          return Number(soon(run));
        }
        started();
        return 0;
      };
      const execute = (code: string) => {
        // eslint-disable-next-line no-new-func, typescript/no-implied-eval
        new Function(
          "wx",
          "play",
          "setTimeout",
          "requestAnimationFrame",
          "cancelAnimationFrame",
          code,
        )(wx, play, soon, draw, clearTimeout);
      };
      Object.assign(wx, {
        loadSubpackage({ name, success }: { name: string; success(): void }) {
          expect(name).toBe("runtime");
          execute(runtime);
          success();
        },
      });
      try {
        execute(await script("game.js"));
      } catch (error) {
        for (const listener of errors) listener(error as Error);
      }
    },
    /** Resolves once the game plays. */
    async start(play: (platform: PlatformApi) => unknown = () => {}): Promise<PhonePlatform> {
      let wrapped: PhonePlatform | undefined;
      const plays = new Promise<void>((resolve) => (started = resolve));
      await own.run((from, runPromise) => {
        wrapped = {
          fetchText: (url) => runPromise(from.fetchText(url)),
          fetchBytes: (url) => runPromise(from.fetchBytes(url)),
          loadSubpackage: (name, onProgress) => runPromise(from.loadSubpackage(name, onProgress)),
        };
        return play(from);
      });
      await plays;
      return wrapped as PhonePlatform;
    },
  };
  return Object.assign(phone, own);
}

const read = async (platform: PhonePlatform) => ({
  map: await platform.fetchText("cave/map.txt"),
  song: await platform.fetchBytes("cave/song.mp3"),
});

/** How a game can tell its players what is wrong. */
const problemOf = (load: Promise<void>) =>
  load.then(
    () => "none",
    (error: { problem?: string }) => error.problem,
  );

test("a build repairs a file for the server that was only written in part", async () => {
  await using game = await newGame("half");
  await game.build();
  const dir = join(game.root, "dist/wechat-remote");
  const [name = ""] = await readdir(dir);
  const whole = await Bun.file(join(dir, name)).bytes();
  await writeFile(join(dir, name), whole.subarray(0, 9));
  await game.build();
  expect(await Bun.file(join(dir, name)).bytes()).toEqual(whole);
});

/** The files for the server whose content is not what their name says, or that are not there. */
async function wrongOnServer(root: string, names: readonly string[]): Promise<string[]> {
  const dir = join(root, "dist/wechat-remote");
  const there = await readdir(dir);
  const wrong: string[] = [];
  for (const name of names) {
    const fits =
      there.includes(name) &&
      remoteName(await Bun.file(join(dir, name)).bytes(), extname(name)) === name;
    if (!fits) wrong.push(name);
  }
  return wrong;
}

test("an asset whose extension only changes its letter case keeps its file for the server", async () => {
  await using game = await newGame("case");
  await game.write({ "assets/cave/NOTE.TXT": "loud" });
  const before = await game.build();
  await rename(join(game.root, "assets/cave/NOTE.TXT"), join(game.root, "assets/cave/NOTE.txt"));
  const { remote } = await game.build();
  const names = remote.map(({ name }) => name).sort();
  expect(names).toEqual(before.remote.map(({ name }) => name).sort());
  expect(await wrongOnServer(game.root, names)).toEqual([]);
});

test("an asset that is saved during a build goes to the server as the build read it", async () => {
  await using game = await newGame("saved");
  // Checks run after the files have their names, and before the build is in place.
  await game.check(async () => {
    await game.write({ "assets/cave/map.txt": "saved while it was built" });
    return [];
  });
  const { remote } = await game.build();
  expect(
    await wrongOnServer(
      game.root,
      remote.map(({ name }) => name),
    ),
  ).toEqual([]);
});

describe("a remote subpackage", () => {
  test("cold transfers count each published name once per group and once overall", async () => {
    const shared = new Uint8Array(40 * 1024).fill(7);
    await using game = await newGame("shared-download", {
      subpackages: {
        cave: { assets: ["cave/**"], remote: true },
        tower: { assets: ["tower/**"], remote: true },
      },
      files: {
        "assets/local.bin": shared,
        "assets/cave/same.bin": shared,
        "assets/cave/alias.bin": shared,
        "assets/tower/common.bin": shared,
        "assets/cave/only.bin": new Uint8Array(10 * 1024),
        "assets/tower/only.bin": new Uint8Array(20 * 1024),
      },
    });
    const first = await game.build();
    const report = first.budgetReport!;
    expect(report.remote).toEqual({
      coldBytes: 70 * 1024,
      totalFiles: 3,
      groups: [
        { package: "cave", coldBytes: 50 * 1024 },
        { package: "tower", coldBytes: 60 * 1024 },
      ],
    });
    const published = join(game.root, "dist/wechat-remote");
    const names = await readdir(published);
    expect(names).toHaveLength(3);
    const sizes = await Promise.all(
      names.map(async (name) => (await stat(join(published, name))).size),
    );
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(report.remote!.coldBytes);
    expect(report.files.filter((file) => file.bytes === shared.length)).toHaveLength(1);
    expect(report.sizes.find((row) => row.package === "total")?.used).toBe(
      first.files.reduce((sum, file) => sum + file.bytes, 0),
    );
    const phone = newPhone(game.root);
    const player = await phone.start();
    await player.loadSubpackage("cave");
    await player.loadSubpackage("tower");
    expect(game.asked.sort()).toEqual(names.sort());
    const nextBytes = new Uint8Array(21 * 1024).fill(2);
    await game.write({ "assets/tower/only.bin": nextBytes });
    const updated = await game.build();
    expect(updated.budgetReport?.remote?.coldBytes).toBe(71 * 1024);
    expect(updated.budgetReport?.revision).not.toBe(report.revision);
    game.asked.length = 0;
    const updatedPlayer = await phone.start();
    await updatedPlayer.loadSubpackage("tower");
    expect(game.asked).toEqual([remoteName(nextBytes, ".bin")]);
    game.stopServer();
    const offline = await phone.start();
    await offline.loadSubpackage("cave");
    await offline.loadSubpackage("tower");
    expect(await offline.fetchBytes("tower/only.bin")).toEqual(nextBytes);
    expect(await offline.fetchBytes("cave/same.bin")).toEqual(shared);
    expect(await offline.fetchBytes("local.bin")).toEqual(shared);
  });

  test.each([
    ["a phone", "wxfile"],
    ["WeChat's developer tools", "http"],
  ] as const)(
    "on %s is not in the package, and once downloaded needs no network",
    async (_, scheme) => {
      await using game = await newGame(`twice-${scheme}`);
      const { files, remote } = await game.build();
      expect(files.filter(({ path }) => path.includes("cave"))).toEqual([]);
      expect(await Bun.file(join(game.root, "dist/wechat/game.json")).json()).toHaveProperty(
        "subpackages",
        [{ name: "runtime", root: "subpackages/runtime/" }],
      );
      expect((await readdir(join(game.root, "dist/wechat-remote"))).sort()).toEqual(
        remote.map(({ name }) => name).sort(),
      );

      const phone = newPhone(game.root, scheme);
      game.stopServer();
      const offline = await phone.start();
      expect(await problemOf(offline.loadSubpackage("cave"))).toBe("network");
      expect(await phone.files()).toEqual([]);
      game.startServer();
      const first = await phone.start();
      expect(await first.fetchText("here.txt")).toBe("in the package");
      await expect(read(first)).rejects.toThrow(`loadSubpackage("cave")`);
      const progress: number[] = [];
      await first.loadSubpackage("cave", ({ loaded, total }) => progress.push(loaded / total));
      expect(progress.at(-1)).toBe(1);
      expect(await read(first)).toEqual({ map: MAP, song: SONG });

      game.stopServer();
      const second = await phone.start();
      await second.loadSubpackage("cave");
      expect(await read(second)).toEqual({ map: MAP, song: SONG });
    },
  );

  test("says that the network is gone, and loads when it is back", async () => {
    await using game = await newGame("offline");
    await game.build();
    game.stopServer();
    const platform = await newPhone(game.root).start();
    expect(await problemOf(platform.loadSubpackage("cave"))).toBe("network");
    await expect(read(platform)).rejects.toThrow(`loadSubpackage("cave")`);
    game.startServer();
    await platform.loadSubpackage("cave");
    expect(await read(platform)).toEqual({ map: MAP, song: SONG });
  });

  test("tries again after a passing failure, but not for a file the server does not have", async () => {
    await using game = await newGame("server");
    await game.build();
    const platform = await newPhone(game.root).start();
    const song = (name: string) => name.endsWith(".mp3");
    const songs = () => game.asked.filter(song).length;

    game.answer((name) => (song(name) ? new Response(null, { status: 404 }) : undefined));
    expect(await problemOf(platform.loadSubpackage("cave"))).toBe("server");
    expect(songs()).toBe(1);

    // A page of somebody else, as some networks answer.
    game.answer((name) => (song(name) ? new Response("<html>") : undefined));
    expect(await problemOf(platform.loadSubpackage("cave"))).toBe("server");
    expect(songs()).toBeGreaterThan(2);
    const before = songs();

    game.answer((name) =>
      song(name) && songs() === before + 1 ? new Response(null, { status: 503 }) : undefined,
    );
    await platform.loadSubpackage("cave");
    expect(await read(platform)).toEqual({ map: MAP, song: SONG });
  });

  test("does not fail because of a download that began before it was asked for", async () => {
    await using game = await newGame("again");
    await game.build();
    const platform = await newPhone(game.root).start();
    const isAsked = Promise.withResolvers<void>();
    const held = Promise.withResolvers<Response>();
    const gone = () => new Response(null, { status: 404 });
    game.answer((name) => {
      if (name.endsWith(".mp3")) return isAsked.promise.then(gone);
      isAsked.resolve();
      return held.promise;
    });
    expect(await problemOf(platform.loadSubpackage("cave"))).toBe("server");
    // The others are still on their way, and are about to fail.
    game.answer(() => undefined);
    const loads = [platform.loadSubpackage("cave"), platform.loadSubpackage("cave")];
    held.resolve(gone());
    await Promise.all(loads);
    expect(await read(platform)).toEqual({ map: MAP, song: SONG });
    // Both calls share one new attempt for each.
    for (const name of game.asked) expect(game.asked.filter((n) => n === name)).toHaveLength(2);
  });

  test("waits with the next attempt until the player is back", async () => {
    await using game = await newGame("hidden");
    await game.build();
    game.stopServer();
    const phone = newPhone(game.root);
    const platform = await phone.start();
    phone.hide();
    const load = platform.loadSubpackage("cave");
    expect(await Promise.race([problemOf(load), Bun.sleep(300).then(() => "waiting")])).toBe(
      "waiting",
    );
    game.startServer();
    phone.show();
    await load;
    expect(await read(platform)).toEqual({ map: MAP, song: SONG });
  });

  test("says that the device has no room", async () => {
    await using game = await newGame("full");
    await game.build();
    const phone = newPhone(game.root);
    phone.full = true;
    const platform = await phone.start();
    expect(await problemOf(platform.loadSubpackage("cave"))).toBe("storage");
  });

  test("downloads only what changed or was damaged, and leaves nothing of the last version", async () => {
    await using game = await newGame("update");
    await game.build();
    const phone = newPhone(game.root);
    await (await phone.start()).loadSubpackage("cave");
    const before = await phone.files();
    const song = before.find((name) => name.endsWith(".mp3")) as string;
    await phone.damage(song);

    await game.write({ "assets/cave/map.txt": "new" });
    const { remote } = await game.build();
    game.asked.length = 0;
    const platform = await phone.start();
    await platform.loadSubpackage("cave");
    expect(await read(platform)).toEqual({ map: "new", song: SONG });
    const map = remote.find(({ asset }) => asset === "cave/map.txt")?.name as string;
    expect(game.asked.sort()).toEqual([map, song].sort());
    const names = remote.map(({ name }) => name).sort();
    expect((await phone.files()).sort()).toEqual(names);
    expect((await readdir(join(game.root, "dist/wechat-remote"))).sort()).toEqual(names);
  });
  test("retries the storage check on the next load after a synchronous failure", () =>
    runTest(
      Effect.gen(function* () {
        const host = yield* Platform;
        const scope = yield* Scope.Scope;
        const mapBytes = new TextEncoder().encode("cave map");
        const songBytes = new TextEncoder().encode("cave song");
        const mapName = remoteName(mapBytes, ".txt");
        const songName = remoteName(songBytes, ".mp3");
        let listCalls = 0;
        const kept = new Map<string, Uint8Array<ArrayBuffer>>();
        const downloads = new Map([
          ["tmp/0", mapBytes],
          ["tmp/1", songBytes],
        ]);
        const store: PlatformFileStore = {
          list: () => {
            listCalls++;
            return listCalls === 1
              ? Effect.fail(downloadError("storage", "cannot stat"))
              : Effect.succeed(new Map());
          },
          download: (url) =>
            Effect.succeed({ path: url.endsWith(mapName) ? "tmp/0" : "tmp/1", status: 200 }),
          keep: (path, file) =>
            Effect.sync(() => void kept.set(file, downloads.get(path) ?? new Uint8Array())),
          remove: () => Effect.void,
          path: (file) => `usr/${file}`,
        };
        const base = Object.assign(Object.create(host) as PlatformApi, {
          fileStore: store,
          fetchBytes: (path: string) =>
            Effect.succeed(downloads.get(path) ?? kept.get(path.slice(4)) ?? new Uint8Array()),
        });
        const [platform] = withRemoteFiles(
          base,
          { url: "https://cdn.test/", subpackages: { cave: [mapName, songName] } },
          {
            files: { "cave/map.txt": mapName, "cave/song.mp3": songName },
            regions: {},
            subpackages: { "cave/map.txt": "cave", "cave/song.mp3": "cave" },
          },
          scope,
        );

        const first = yield* Effect.flip(platform.loadSubpackage("cave"));
        expect(first.problem).toBe("storage");
        expect(listCalls).toBe(1);

        yield* platform.loadSubpackage("cave");
        expect(listCalls).toBe(2);
        expect([kept.has(mapName), kept.has(songName)]).toEqual([true, true]);

        yield* platform.loadSubpackage("cave");
        expect(listCalls).toBe(2);
      }),
      headlessPlatform(),
    ));

  test("closing the owning scope interrupts shared downloads before they keep files", () =>
    runTest(
      Effect.gen(function* () {
        const host = yield* Platform;
        const scope = yield* Scope.make();
        const bytes = new TextEncoder().encode("cave map");
        const name = remoteName(bytes, ".txt");
        const started = yield* Deferred.make<void>();
        const finishDownload = yield* Deferred.make<{ path: string; status: number }>();
        let downloads = 0;
        const kept: string[] = [];
        const store: PlatformFileStore = {
          list: () => Effect.succeed(new Map()),
          download: () =>
            Effect.gen(function* () {
              downloads++;
              yield* Deferred.succeed(started, undefined);
              return yield* Deferred.await(finishDownload);
            }),
          keep: (_path, file) => Effect.sync(() => void kept.push(file)),
          remove: () => Effect.void,
          path: (file) => `usr/${file}`,
        };
        const base = Object.assign(Object.create(host) as PlatformApi, {
          fileStore: store,
          fetchBytes: () => Effect.succeed(bytes),
        });
        const [platform] = withRemoteFiles(
          base,
          { url: "https://cdn.test/", subpackages: { cave: [name] } },
          { files: { "cave/map.txt": name }, regions: {}, subpackages: { "cave/map.txt": "cave" } },
          scope,
        );
        const located = withAssetPaths(platform, {
          files: { "cave/map.txt": `usr/${name}` },
          regions: {},
          subpackages: { "cave/map.txt": "cave" },
        });

        const caller1 = yield* Effect.forkDetach(located.loadSubpackage("cave"));
        const caller2 = yield* Effect.forkDetach(located.loadSubpackage("cave"));
        yield* Deferred.await(started);
        expect(downloads).toBe(1);

        yield* Scope.close(scope, Exit.void);
        yield* Deferred.succeed(finishDownload, { path: "tmp/0", status: 200 });

        const [exit1, exit2] = yield* Effect.all([Fiber.await(caller1), Fiber.await(caller2)]);
        expect(Exit.isFailure(exit1) && Cause.hasInterruptsOnly(exit1.cause)).toBe(true);
        expect(Exit.isFailure(exit2) && Cause.hasInterruptsOnly(exit2.cause)).toBe(true);
        expect(kept).toEqual([]);
      }),
      headlessPlatform(),
    ));
});

describe("the start of a mini game", () => {
  test("without a network is told by the host, and goes on when the player says so", async () => {
    await using game = await newGame("start-offline");
    await game.build();
    game.stopServer();
    const phone = newPhone(game.root);
    let configured = 0;
    const start = phone.start((platform) => {
      configured++;
      return platform.loadSubpackage("cave");
    });
    const dialog = await phone.firstDialog;
    expect(phone.titles[0]).toBe("加载中");
    expect(phone.titles).toContain("没有网络 正在重试…");
    expect(dialog).toMatchObject({ content: "没有网络", showCancel: false, confirmText: "重试" });
    game.startServer();
    dialog.success({ confirm: true });
    expect(await read(await start)).toEqual({ map: MAP, song: SONG });
    expect([configured, phone.dialogs.length]).toEqual([1, 1]);
  });

  test("that ends in an error of the game's own code says so", async () => {
    await using game = await newGame("start-crash");
    await game.build();
    const phone = newPhone(game.root);
    await phone.run(Object.assign(() => {}, { crash: "no such egg" }));
    expect(phone.dialogs.map(({ content }) => content)).toEqual(["游戏无法启动\nno such egg"]);
  });
});
