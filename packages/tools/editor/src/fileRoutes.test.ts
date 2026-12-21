import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponent, u32 } from "@takten/ecs";
import { ComponentRegistry } from "@takten/scene";
import { ProjectFiles, serveSession, type LiveSession } from "@takten/session";
import { connectTcp } from "@takten/tools-host";
import { Effect, Scope } from "effect";

import { mountFileRoutes, clearStaged, type FileUses, type Upload } from "./fileRoutes";
import { createEditorTestHost, type EditorTestHost } from "./testing";

const LIMIT = 1000;
const registry = new ComponentRegistry().register(defineComponent("Look", { texture: u32(0) }), {
  fields: { texture: { asset: "texture", inSteps: false } },
});

let temp: string;
let root: string;
let outside: string;
let env: EditorTestHost;
let session: LiveSession;

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-file-routes-"));
  root = join(temp, "game");
  outside = join(temp, "outside");
  await mkdir(outside);
  await Bun.write(join(outside, "keep.txt"), "not the project's");
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "game" }));
  await Bun.write(join(root, "src/main.ts"), `export const art = "slime.png";\n`);
  await Bun.write(join(root, "assets/火把.png"), "old torch");
  await Bun.write(join(root, "assets/slime.png"), "slime");
  await Bun.write(
    join(root, "scenes/room.scene"),
    JSON.stringify({ entities: { slime: { Look: { texture: "slime.png" } } } }),
  );
  await symlink(outside, join(root, "assets/out"));
  env = await createEditorTestHost(root);
  session = await Effect.runPromise(serveSession(env.host, { port: 0, authoring: { registry } }));
});

afterEach(async () => {
  await Effect.runPromise(session.stop());
  await env.dispose();
  await rm(temp, { recursive: true, force: true });
});

const start = () => env.mount(mountFileRoutes({ session, limit: LIMIT }));
const origin = () => new URL(session.url).origin;

function upload(
  query: Record<string, string>,
  body: BodyInit = "new torch",
  headers: Record<string, string> = {},
) {
  const url = new URL(`/_editor/upload?${new URLSearchParams(query)}`, session.url);
  return fetch(url, {
    method: "POST",
    body,
    headers: { Origin: origin(), Authorization: `Bearer ${session.token}`, ...headers },
  });
}

const staged = async () =>
  existsSync(join(root, ".takten/files")) ? await readdir(join(root, ".takten/files")) : [];

test("an upload waits in .takten/files under a free name, and asset.add never replaces a file", async () => {
  await start();
  const response = await upload({ name: "火把.png", folder: "assets" });
  const { from, to } = (await response.json()) as Upload;
  expect(to).toBe("assets/火把-2.png");
  expect(await readFile(join(root, from), "utf8")).toBe("new torch");
  expect(await readFile(join(root, "assets/火把.png"), "utf8")).toBe("old torch");

  await session.documents.session.run("asset.add", { files: [{ from, to }] }, "user:a");
  expect(await readFile(join(root, to), "utf8")).toBe("new torch");
  session.documents.session.undo("user:a");
  expect(existsSync(join(root, to))).toBe(false);
  expect(await readFile(join(root, from), "utf8")).toBe("new torch");
});

test("uploads that wait together get different names", async () => {
  await start();
  const names = [];
  for (const name of ["Torch.png", "torch.png", "torch.png"]) {
    names.push(((await (await upload({ name, folder: "assets" })).json()) as Upload).to);
  }
  expect(names).toEqual(["assets/Torch.png", "assets/torch-2.png", "assets/torch-3.png"]);
});

test("every route answers only the editor's own page with this run's token", async () => {
  await start();
  const token = { Authorization: `Bearer ${session.token}` };
  const strangers: Record<string, string>[] = [
    token,
    { Origin: origin() },
    { Origin: origin(), Authorization: "Bearer guess" },
    { ...token, Origin: "http://evil.example" },
    { ...token, Origin: `${origin()}.evil.example` },
  ];
  for (const path of [
    "/_editor/upload?name=a.png",
    "/_editor/assetUses",
    "/_editor/assetSize",
    "/_editor/owners",
  ]) {
    const statuses = [];
    for (const headers of strangers) {
      const url = new URL(path, session.url);
      statuses.push((await fetch(url, { method: "POST", body: "{}", headers })).status);
    }
    expect({ path, statuses }).toEqual({ path, statuses: [403, 403, 403, 403, 403] });
  }
  expect(await staged()).toEqual([]);
});

test("the size of a file is asked for after a rename under way, whether that is done or taken back", async () => {
  await start();
  const sizes = (file: string) =>
    fetch(new URL("/_editor/assetSize", session.url), {
      method: "POST",
      body: JSON.stringify({ file }),
      headers: { Origin: origin(), Authorization: `Bearer ${session.token}` },
    }).then((response) => response.json());
  const [from, to] = ["assets/slime.png", "assets/blob.png"];
  const { exchange } = ProjectFiles.prototype;
  for (const isFull of [true, false]) {
    let asked: Promise<unknown[]> | undefined;
    const spy = spyOn(ProjectFiles.prototype, "exchange").mockImplementation(async function (
      this: ProjectFiles,
      ...args
    ) {
      // The picture has moved, and the scene does not name it there yet.
      expect([existsSync(join(root, from)), existsSync(join(root, to))]).toEqual([false, true]);
      asked = Promise.all([sizes(from), sizes(to)]);
      // Long enough for an answer that does not wait.
      await Promise.race([asked, Bun.sleep(100)]);
      if (isFull) throw new Error("ENOSPC: no space left on device");
      return exchange.apply(this, args);
    });
    try {
      const renaming = session.documents.run("asset.rename", { from, to }, "user:a");
      if (isFull) await expect(renaming).rejects.toThrow("ENOSPC");
      else await renaming;
    } finally {
      spy.mockRestore();
    }
    expect(await asked).toEqual(isFull ? [5, null] : [null, 5]);
  }
});

test("an upload from another machine, or under another name of this one, is refused", async () => {
  await start();
  // A website that points its own name at this machine, with everything else right.
  const { port } = new URL(session.url);
  const socket = await connectTcp({ host: new URL(session.url).hostname, port: Number(port) });
  const answer = await new Promise<string>((resolve, reject) => {
    let text = "";
    socket.on("data", (chunk) => (text += chunk));
    socket.on("end", () => resolve(text));
    socket.on("error", reject);
    socket.write(
      `POST /_editor/upload?name=a.png HTTP/1.1\r\nHost: evil.example:${port}\r\nOrigin: ${origin()}\r\nAuthorization: Bearer ${session.token}\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx`,
    );
  });
  expect(answer).toStartWith("HTTP/1.1 403");

  const network = Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === "IPv4" && !address.internal);
  if (network) {
    const url = `http://${network.address}:${port}/_editor/upload?name=a.png`;
    await expect(fetch(url, { method: "POST", body: "x" })).rejects.toThrow();
  }
  expect(await staged()).toEqual([]);
});

test("an upload cannot leave the assets folder, by name, by .. or through a link", async () => {
  await start();
  const cases = [
    { name: "a.png", folder: "src" },
    { name: "a.png", folder: "assets/../src" },
    { name: "a.png", folder: "/etc" },
    { name: "a.png", folder: "assets/out" },
    { name: "../a.png", folder: "assets" },
    { name: "a/b.png", folder: "assets" },
    { name: ".a.png", folder: "assets" },
    { name: "room.scene", folder: "assets" },
  ];
  const statuses = [];
  for (const query of cases) statuses.push((await upload(query)).status);
  expect(statuses).toEqual([403, 403, 403, 403, 400, 400, 400, 400]);
  expect(await readdir(outside)).toEqual(["keep.txt"]);
  expect(await staged()).toEqual([]);
});

test("an upload larger than the limit is refused, also without a length, and leaves nothing", async () => {
  await start();
  const big = "x".repeat(LIMIT + 1);
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 3; i++) controller.enqueue(new TextEncoder().encode(big.slice(0, 600)));
      controller.close();
    },
  });
  expect((await upload({ name: "a.png" }, big)).status).toBe(413);
  expect((await upload({ name: "a.png" }, stream)).status).toBe(413);
  expect((await upload({ name: "a.png" }, big.slice(1))).status).toBe(200);
  expect((await staged()).length).toBe(1);
});

test("starting empties only .takten/files, and nothing that a link there leads to", async () => {
  await Bun.write(join(root, ".takten/files/old/torch.png"), "left by the last run");
  await Bun.write(join(root, ".takten/notes.txt"), "of another tool");
  await start();
  expect(await staged()).toEqual([]);
  expect(await readFile(join(root, ".takten/notes.txt"), "utf8")).toBe("of another tool");

  await symlink(outside, join(root, ".takten/files"));
  await clearStaged(root);
  expect(existsSync(join(root, ".takten/files"))).toBe(false);
  expect(await readdir(outside)).toEqual(["keep.txt"]);

  // A whole .takten that is a link: its files folder is not ours to empty.
  const other = join(temp, "other");
  await mkdir(other);
  await Bun.write(join(outside, "files/sentinel"), "behind a linked .takten");
  await symlink(outside, join(other, ".takten"));
  await clearStaged(other);
  expect(await readFile(join(outside, "files/sentinel"), "utf8")).toBe("behind a linked .takten");
});

test("the uses of a file are those of documents and those of code, and imports say which files they own", async () => {
  const owned = { kind: "generated-from", source: "maps", tool: "maps" } as const;
  const build = await env.build();
  await Effect.runPromise(
    build
      .owned("test", (file) => (file === "assets/slime.png" ? owned : undefined))
      .pipe(Scope.provide(env.scope)),
  );
  await start();
  const post = (path: string, body: object) =>
    fetch(new URL(path, session.url), {
      method: "POST",
      body: JSON.stringify(body),
      headers: { Origin: origin(), Authorization: `Bearer ${session.token}` },
    });
  const uses = (await (
    await post("/_editor/assetUses", { file: "assets/slime.png", isFolder: false })
  ).json()) as FileUses;
  expect(uses).toEqual({
    places: [
      {
        file: "scenes/room.scene",
        entity: "slime",
        field: "Look.texture",
        path: "/entities/slime/Look/texture",
      },
    ],
    lines: [{ file: "src/main.ts", line: 1, column: 21, text: `export const art = "slime.png";` }],
  });
  const owners = await post("/_editor/owners", { files: ["assets/slime.png", "assets/火把.png"] });
  expect(await owners.json()).toEqual({ "assets/slime.png": owned });
  expect((await post("/_editor/owners", { files: "x" })).status).toBe(400);
  expect((await post("/_editor/owners", { files: [], extra: true })).status).toBe(400);
  expect(
    (await post("/_editor/assetUses", { file: "assets/slime.png", isFolder: false, extra: 1 }))
      .status,
  ).toBe(400);
  expect(
    (
      await fetch(new URL("/_editor/owners", session.url), {
        method: "POST",
        body: "{not-json",
        headers: { Origin: origin(), Authorization: `Bearer ${session.token}` },
      })
    ).status,
  ).toBe(400);
  expect(
    (await post("/_editor/owners", { files: Array.from({ length: 10_001 }, () => "a.png") }))
      .status,
  ).toBe(400);
});

test("concurrent uploads with identical names reserve distinct destination paths and reject invalid Content-Length", async () => {
  await start();
  const responses = await Promise.all(
    Array.from({ length: 8 }, (_, idx) => upload({ name: "hero.png" }, `payload-${idx}`)),
  );
  for (const res of responses) expect(res.status).toBe(200);
  const uploads = (await Promise.all(responses.map((res) => res.json()))) as Upload[];
  const destinations = new Set(uploads.map((u) => u.to));
  expect(destinations.size).toBe(8);

  // Removing staged files lets pruned entries recycle cleanly without leaking stale promised reservations.
  for (const u of uploads) {
    await rm(join(root, u.from), { force: true });
  }
  const reused = await upload({ name: "hero.png" }, "reused");
  expect(reused.status).toBe(200);
  expect(((await reused.json()) as Upload).to).toBe("assets/hero.png");

  // Negative / NaN Content-Length is rejected with 400 (raw TCP so fetch doesn't overwrite header).
  const url = new URL("/_editor/upload?name=bad.png", session.url);
  const conn = await connectTcp({ host: url.hostname, port: Number(url.port) });
  const rawHead = await new Promise<string>((resolveHead, rejectHead) => {
    let data = "";
    conn.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
      if (data.includes("\r\n\r\n")) {
        conn.destroy();
        resolveHead(data.slice(0, data.indexOf("\r\n\r\n")));
      }
    });
    conn.on("error", rejectHead);
    conn.write(
      [
        `POST ${url.pathname}${url.search} HTTP/1.1`,
        `Host: ${url.host}`,
        `Origin: ${origin()}`,
        `Authorization: Bearer ${session.token}`,
        `Content-Length: -5`,
        ``,
        ``,
      ].join("\r\n"),
    );
  });
  expect(rawHead.split("\r\n")[0]).toContain("400");
});
