import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Problem, Target } from "@takten/tools-host";
import { Effect, Fiber } from "effect";

import type { RemoteFile } from "./assets";
import { buildMark, markedFile, replaceOutput } from "./output";
import { remoteFolder } from "./remoteFolder";
import { remoteName } from "./runtime/remoteFiles";

const temp = await mkdtemp(join(tmpdir(), "engine-build-output-"));
const none = { remote: [] as RemoteFile[], warnings: [] as Problem[] };
const runReplace = <
  T extends { readonly remote: readonly RemoteFile[]; readonly warnings: readonly Problem[] },
>(
  outDir: string,
  target: Target,
  write: (staging: string) => Promise<T>,
): Promise<T> => Effect.runPromise(replaceOutput(outDir, target, write));
afterAll(() => rm(temp, { recursive: true, force: true }));

test("replaceOutput writes a new build, replaces an owned build, and keeps the previous build on write failure", async () => {
  const outDir = join(temp, "dist", "web");

  await runReplace(outDir, "web", async (staging) => {
    await Bun.write(join(staging, markedFile("web")), `<meta content="${buildMark("web")}">v1`);
    return none;
  });
  expect(await Bun.file(join(outDir, "index.html")).text()).toContain("v1");

  await expect(
    runReplace(outDir, "web", async (staging) => {
      await Bun.write(
        join(staging, markedFile("web")),
        `<meta content="${buildMark("web")}">broken`,
      );
      throw new Error("compile failed");
    }),
  ).rejects.toThrow("compile failed");
  expect(await Bun.file(join(outDir, "index.html")).text()).toContain("v1");

  await runReplace(outDir, "web", async (staging) => {
    await Bun.write(join(staging, markedFile("web")), `<meta content="${buildMark("web")}">v2`);
    return none;
  });
  expect(await Bun.file(join(outDir, "index.html")).text()).toContain("v2");
  expect((await readdir(join(temp, "dist"))).filter((name) => !name.endsWith(".lock"))).toEqual([
    "web",
  ]);
});

test("replaceOutput refuses a symlinked output parent and an unowned non-empty destination", async () => {
  const sibling = join(temp, "sibling-web");
  const project = join(temp, "symlink-project");
  await mkdir(join(sibling, "web"), { recursive: true });
  await mkdir(project, { recursive: true });
  await Bun.write(
    join(sibling, "web", "index.html"),
    `<meta content="${buildMark("web")}">sibling`,
  );
  await symlink(sibling, join(project, "dist"));

  await expect(
    runReplace(join(project, "dist", "web"), "web", async (staging) => {
      await Bun.write(join(staging, "index.html"), buildMark("web"));
      return none;
    }),
  ).rejects.toThrow("symbolic link");
  expect(await Bun.file(join(sibling, "web", "index.html")).text()).toContain("sibling");

  const unowned = join(temp, "unowned-dir");
  await mkdir(unowned, { recursive: true });
  await Bun.write(join(unowned, "notes.txt"), "do not delete");

  await expect(
    runReplace(unowned, "web", async (staging) => {
      await Bun.write(join(staging, "index.html"), buildMark("web"));
      return none;
    }),
  ).rejects.toThrow("ownership mark");
  expect(await Bun.file(join(unowned, "notes.txt")).text()).toBe("do not delete");
});

test("concurrent replaceOutput calls to the same outDir serialize cleanly", async () => {
  const outDir = join(temp, "concurrent", "web");
  await Promise.all(
    ["A", "B", "C"].map((id) =>
      runReplace(outDir, "web", async (staging) => {
        await Bun.sleep(20);
        await Bun.write(join(staging, "index.html"), `${buildMark("web")} ${id}`);
        await Bun.write(join(staging, "payload.txt"), id);
        return none;
      }),
    ),
  );
  const html = await Bun.file(join(outDir, "index.html")).text();
  const payload = await Bun.file(join(outDir, "payload.txt")).text();
  expect(html).toContain(payload);
  expect(
    (await readdir(join(temp, "concurrent"))).filter((name) => !name.endsWith(".lock")),
  ).toEqual(["web"]);
});

test("replaceOutput never writes outside project when parent directory is swapped for a symlink mid-build", async () => {
  const project = join(temp, "race-project");
  const outside = join(temp, "race-outside");
  await mkdir(join(project, "dist"), { recursive: true });
  await mkdir(join(outside, "web"), { recursive: true });
  await Bun.write(
    join(outside, "web", "index.html"),
    `<meta content="${buildMark("web")}">precious`,
  );
  await Bun.write(join(outside, "web", "precious.txt"), "keep-outside");

  let wroteIntoOutsideDuringBuild = false;
  let victimPath = "";
  await runReplace(join(project, "dist", "web"), "web", async (staging) => {
    // Simulate a concurrent process replacing `project/dist` with a symlink to `outside` mid-build.
    const stagingLeaf = staging.split("/").at(-1)!;
    victimPath = join(outside, stagingLeaf, "victim.txt");
    await mkdir(join(outside, stagingLeaf), { recursive: true });
    await Bun.write(victimPath, "keep-victim");
    await import("node:fs/promises").then((fs) =>
      fs.rename(join(project, "dist"), join(project, "dist-moved")),
    );
    await symlink(outside, join(project, "dist"));
    await Bun.write(join(staging, "index.html"), `<meta content="${buildMark("web")}">attacker`);
    wroteIntoOutsideDuringBuild = await Bun.file(join(outside, stagingLeaf, "index.html")).exists();
    return none;
  }).catch(() => undefined);

  expect(wroteIntoOutsideDuringBuild).toBe(false);
  expect(await Bun.file(victimPath).text()).toBe("keep-victim");
  expect(await Bun.file(join(outside, "web", "precious.txt")).text()).toBe("keep-outside");
  expect(await Bun.file(join(outside, "web", "index.html")).text()).toContain("precious");
});

const serverFile = (text: string): RemoteFile => {
  const bytes = new TextEncoder().encode(text);
  const name = remoteName(bytes, ".png");
  return { name, subpackage: "far", asset: `${text}.png`, content: bytes };
};

const buildWith = (outDir: string, remote: readonly RemoteFile[]) =>
  runReplace(outDir, "wechat", async (staging) => {
    await Bun.write(join(staging, markedFile("wechat")), buildMark("wechat"));
    await Bun.write(join(staging, "refs.txt"), remote.map(({ name }) => name).join());
    return { remote, warnings: [] as Problem[] };
  });

test("a remote folder that is a link is refused: the current build and the link's target stay as they are", async () => {
  const outDir = join(temp, "remote-link", "wechat");
  const elsewhere = join(temp, "remote-elsewhere");
  const [a, b] = [serverFile("A"), serverFile("B")];
  await buildWith(outDir, [a]);
  await rename(remoteFolder(outDir), elsewhere);
  await symlink(elsewhere, remoteFolder(outDir));
  await expect(buildWith(outDir, [b])).rejects.toThrow("symbolic link");
  expect(await Bun.file(join(outDir, "refs.txt")).text()).toBe(a.name);
  expect(await readdir(elsewhere)).toEqual([a.name]);
});

test("builds to the same folder with and without a trailing slash share their remote files", async () => {
  const outDir = join(temp, "remote-slash", "wechat");
  const [a, b] = [serverFile("A"), serverFile("B")];
  await buildWith(`${outDir}/`, [a]);
  expect(await readdir(remoteFolder(`${outDir}/`))).toEqual([a.name]);
  await buildWith(outDir, [b]);
  expect(await readdir(remoteFolder(outDir))).toEqual([b.name]);
});

test("a file of an earlier build that somebody gave other content is not removed", async () => {
  const outDir = join(temp, "remote-changed", "wechat");
  const a = serverFile("A");
  await buildWith(outDir, [a]);
  await Bun.write(join(remoteFolder(outDir), a.name), "by hand");
  await buildWith(outDir, []);
  expect(await Bun.file(join(remoteFolder(outDir), a.name)).text()).toBe("by hand");
});

test("remote files of the current build stay until a new build is in place, and only owned ones are removed", async () => {
  const outDir = join(temp, "remote", "wechat");
  const folder = remoteFolder(outDir);
  const build = (remote: RemoteFile[], fail?: string) =>
    fail === undefined
      ? buildWith(outDir, remote)
      : runReplace(outDir, "wechat", () => Promise.reject(new Error(fail)));
  const a = serverFile("A");
  // Two subpackages use it.
  await build([a, { ...a, subpackage: "farther" }]);
  expect(await Bun.file(join(folder, a.name)).text()).toBe("A");

  // A build that fails its checks writes nothing for the server.
  const b = serverFile("B");
  await expect(build([b], "checks failed")).rejects.toThrow("checks failed");
  expect(await Bun.file(join(folder, a.name)).text()).toBe("A");

  // A build whose server files clash with what is there fails before anything moves.
  const clash = serverFile("C");
  await Bun.write(join(folder, clash.name), "not C");
  await expect(build([b, clash])).rejects.toThrow("other content");
  expect(await Bun.file(join(folder, a.name)).text()).toBe("A");
  expect(await Bun.file(join(outDir, markedFile("wechat"))).exists()).toBe(true);

  // Somebody else's file with a name like ours is not ours to remove.
  const stranger = serverFile("D");
  await Bun.write(join(folder, stranger.name), "D");
  await build([b]);
  expect((await readdir(folder)).sort()).toEqual([b.name, clash.name, stranger.name].sort());
});

test("a file that is only there under a name with other letter case is not what a build asks its server for: the build before stays", async () => {
  const outDir = join(temp, "remote-case", "wechat");
  const folder = remoteFolder(outDir);
  const [a, b] = [serverFile("A"), serverFile("B")];
  await buildWith(outDir, [b]);
  const upper = a.name.replace(".png", ".PNG");
  await Bun.write(join(folder, upper), "A");
  if (await Bun.file(join(folder, a.name)).exists()) {
    // This file system ignores letter case, so the file cannot be there under both names.
    await expect(buildWith(outDir, [a])).rejects.toThrow("letter case");
    expect(await Bun.file(join(outDir, "refs.txt")).text()).toBe(b.name);
    expect((await readdir(folder)).sort()).toEqual([upper, b.name].sort());
  } else {
    await buildWith(outDir, [a]);
    expect((await readdir(folder)).sort()).toEqual([upper, a.name].sort());
  }
});

test("a build is in place even if files of earlier builds cannot be removed: it says which, and the next build removes them", async () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const outDir = join(temp, "remote-stuck", "wechat");
  const folder = remoteFolder(outDir);
  const a = serverFile("A");
  await buildWith(outDir, [a]);
  await chmod(folder, 0o555);
  try {
    const { warnings } = await buildWith(outDir, []);
    expect(await Bun.file(join(outDir, "refs.txt")).text()).toBe("");
    expect(warnings.map(({ message }) => message).join("\n")).toContain(
      join("wechat-remote", a.name),
    );
  } finally {
    await chmod(folder, 0o755);
  }
  expect(await readdir(folder)).toEqual([a.name]);
  expect((await buildWith(outDir, [])).warnings).toEqual([]);
  expect(await readdir(folder)).toEqual([]);
});

test("interrupting replaceOutput drains an un-abortable staging callback before removing the staging directory", async () => {
  const outDir = join(temp, "interrupt-late-write", "web");
  const entered = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let stagingDir = "";

  const fiber = Effect.runFork(
    replaceOutput(outDir, "web", async (staging, signal) => {
      stagingDir = staging;
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      entered.resolve();
      await gate.promise;
      await Bun.write(join(staging, "late"), "should-not-remain");
      return none;
    }),
  );

  await entered.promise;
  expect(stagingDir).not.toBe("");
  const containerDir = dirname(stagingDir);

  const interrupting = Effect.runFork(Fiber.interrupt(fiber));
  await aborted.promise;
  gate.resolve();
  await Effect.runPromise(Fiber.join(interrupting));

  expect(existsSync(join(stagingDir, "late"))).toBe(false);
  expect(existsSync(stagingDir)).toBe(false);
  expect(existsSync(containerDir)).toBe(false);
  expect(existsSync(outDir)).toBe(false);
});

test("interrupting replaceOutput aborts signal-aware staging callbacks immediately and cleans up", async () => {
  const outDir = join(temp, "interrupt-signal", "web");
  const entered = Promise.withResolvers<void>();
  let stagingDir = "";
  let aborted = false;

  const fiber = Effect.runFork(
    replaceOutput(outDir, "web", async (staging, signal) => {
      stagingDir = staging;
      entered.resolve();
      await new Promise<void>((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
      await Bun.write(join(staging, "late"), "never-written");
      return none;
    }),
  );

  await entered.promise;
  const containerDir = dirname(stagingDir);
  await Effect.runPromise(Fiber.interrupt(fiber));

  expect(aborted).toBe(true);
  expect(existsSync(join(stagingDir, "late"))).toBe(false);
  expect(existsSync(containerDir)).toBe(false);
  expect(existsSync(outDir)).toBe(false);
});
