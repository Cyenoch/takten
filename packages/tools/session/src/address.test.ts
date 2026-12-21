import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result, Schema } from "effect";

import { engineFile, findSession } from "./address";
import { LoopbackUrl, loopbackOrigin } from "./loopback";

const decodeLoopback = Schema.decodeUnknownResult(LoopbackUrl);

test("LoopbackUrl accepts only canonical http localhost/127.0.0.1 origins with an explicit non-80 port", () => {
  const valid = [
    ["http://localhost:4310/", "http://localhost:4310"],
    ["http://localhost:4310", "http://localhost:4310"],
    ["http://127.0.0.1:4310/", "http://127.0.0.1:4310"],
    ["http://127.0.0.1:4310", "http://127.0.0.1:4310"],
    ["http://localhost:1/", "http://localhost:1"],
  ] as const;

  for (const [raw, expectedOrigin] of valid) {
    const decoded = decodeLoopback(raw);
    expect(Result.isSuccess(decoded)).toBe(true);
    if (Result.isSuccess(decoded)) {
      expect(loopbackOrigin(decoded.success)).toBe(expectedOrigin);
    }
  }

  const invalid = [
    "https://localhost:4310/",
    "http://localhost/",
    "http://127.0.0.1/",
    "http://localhost:80/",
    "http://127.0.0.1:80/",
    "http://localhost:0/",
    "http://localhost:4310/editor",
    "http://localhost:4310//",
    "http://localhost:4310/?a=1",
    "http://localhost:4310/?",
    "http://localhost:4310/#token",
    "http://localhost:4310/#",
    "http://user@localhost:4310/",
    "http://user:pass@localhost:4310/",
    "http://@localhost:4310/",
    "http://[::1]:4310/",
    "http://0.0.0.0:4310/",
    "http://localhost.evil.test:4310/",
    "http://localhost:4310@evil.test/",
    "http://192.168.1.2:4310/",
    "http://127.1:4310/",
    "http://localhost:4310\\",
    " http://localhost:4310/",
    "views://game/index.html",
    "",
  ];

  expect(invalid.filter((raw) => Result.isSuccess(decodeLoopback(raw)))).toEqual([]);
});

let temp: string;
let root: string;

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-session-address-"));
  root = join(temp, "game");
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "game" }));
});

afterEach(async () => {
  await rm(temp, { recursive: true, force: true });
});

test("findSession validates .takten/session.json with LoopbackUrl before probing and opens zero TCP connections for bad URLs", async () => {
  let connections = 0;
  const tcp = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", () => resolve()));
  const address = tcp.address();
  if (!address || typeof address === "string") throw new Error("expected TCP port");
  const { port } = address;

  try {
    const badUrls = [
      `https://127.0.0.1:${port}/`,
      `http://127.0.0.1:${port}/evil`,
      `http://127.0.0.1:${port}/?token=leak`,
      `http://127.0.0.1:${port}/#frag`,
      `http://user@127.0.0.1:${port}/`,
      `http://localhost:${port}@127.0.0.1/`,
      `http://127.0.0.1:80/`,
      `http://[::1]:${port}/`,
      `http://0.0.0.0:${port}/`,
      `http://localhost.evil.test:${port}/`,
    ];

    for (const url of badUrls) {
      await Bun.write(
        join(root, ".takten/session.json"),
        JSON.stringify({ url, token: "secret-token-never-sent", pid: process.pid }),
      );
      await expect(findSession(root)).rejects.toThrow();
    }
    expect(connections).toBe(0);
  } finally {
    await new Promise<void>((resolve) => tcp.close(() => resolve()));
  }
});

test("findSession does not follow HTTP redirects and accepts only HTTP 204", async () => {
  let targetHits = 0;
  const target = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      targetHits++;
      return new Response(null, { status: 204 });
    },
  });
  let statusToReturn: 302 | 200 = 302;
  const decoy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      statusToReturn === 302
        ? new Response(null, {
            status: 302,
            headers: { Location: `http://127.0.0.1:${target.port}/_session/alive` },
          })
        : new Response("ok", { status: 200 }),
  });

  try {
    // 302 redirect to a 204 listener must not be followed or accepted.
    await Bun.write(
      join(root, ".takten/session.json"),
      JSON.stringify({
        url: `http://127.0.0.1:${decoy.port}/`,
        token: "secret-token-no-redirect",
        pid: process.pid,
      }),
    );
    expect(await findSession(root)).toBeNull();
    expect(targetHits).toBe(0);

    // HTTP 200 (non-204) must also be rejected.
    statusToReturn = 200;
    await Bun.write(
      join(root, ".takten/session.json"),
      JSON.stringify({
        url: `http://127.0.0.1:${decoy.port}/`,
        token: "secret-token-200",
        pid: process.pid,
      }),
    );
    expect(await findSession(root)).toBeNull();
  } finally {
    await decoy.stop(true);
    await target.stop(true);
  }
});

test("engineFile refuses a symlinked .takten/.gitignore without modifying the symlink target", async () => {
  const outside = join(temp, "outside.txt");
  await writeFile(outside, "untouched");
  await mkdir(join(root, ".takten"), { recursive: true });
  await symlink(outside, join(root, ".takten/.gitignore"));

  await expect(engineFile(root, "session.json")).rejects.toThrow();
  expect(await readFile(outside, "utf8")).toBe("untouched");
});
