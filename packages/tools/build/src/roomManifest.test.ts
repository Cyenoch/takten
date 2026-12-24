import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killServerProcess, spawnProjectBackend } from "./devServer";
import { projectConfigSchema, type Problem } from "@takten/tools-host";
import { Schema } from "effect";
import { compileRoomManifest } from "./roomManifest";

const east = {
  region: "east",
  apiOrigin: "https://API.example.org:443",
  allowedRoomOrigins: ["wss://rooms.example.org:8443"],
  registration: { wechat: { https: ["https://api.example.org"] } },
};
function project(regions: unknown) {
  const config = Schema.decodeUnknownSync(projectConfigSchema)({
    name: "test",
    server: { regions, apiPrefix: "/v2/", wsPrefix: "/play/" },
  });
  return { root: ".", config, entry: "src/main.ts", assetsDir: "assets" };
}
test("compiled room manifests whitelist canonical public fields and check registrations per host", () => {
  const source = project([east]);
  const issues: Problem[] = [];
  const web = compileRoomManifest(source, "web");
  expect(web).toContain("https://api.example.org");
  expect(web).not.toContain("registration");
  expect(web).toContain('"wsPrefix":"/play"');
  expect(compileRoomManifest(source, "wechat", issues)).toBe(web);
  expect(issues.map((p) => p.path)).toEqual(["/server/regions/0/registration/wechat/wss"]);
  expect(compileRoomManifest(source, "douyin", issues)).toBe(web);
  expect(issues.map((p) => p.target)).toEqual(["wechat", "douyin", "douyin"]);
});

test("origins reject aliases, collisions and ambiguous routing before publication", () => {
  for (const regions of [
    [],
    [east, east],
    [east, { ...east, region: "west" }],
    [{ ...east, allowedRoomOrigins: [] }],
    [{ ...east, allowedRoomOrigins: ["wss://room.example.org", "wss://ROOM.example.org:443"] }],
    ...[
      "",
      "https://a:0",
      "https://a:65536",
      "https://a:008",
      "http://a",
      "https://*.host",
      "https://user:pw@host",
      "https://a/",
      "https://a?",
      "https://a#",
      "https://a/../",
      "https://a\n",
    ].map((apiOrigin) => [{ ...east, apiOrigin }]),
  ]) {
    expect(() => compileRoomManifest(project(regions), "web")).toThrow();
  }
});

test("regional backend readiness ignores stdout, rejects bad IPC and releases failed launches", async () => {
  const root = await mkdtemp(join(tmpdir(), "room-readiness-"));
  const source = { ...project([east]), root };
  const entry = join(root, "backend.ts");
  const start = (startupTimeoutMs = 3000) =>
    spawnProjectBackend(source, entry, {}, { startupTimeoutMs, onIpc: () => {} });
  try {
    await Bun.write(
      entry,
      'process.send({type:"takten:server-ready",url:"http://remote.example.org:1234"}); setInterval(()=>{},1000);',
    );
    await expect(start()).rejects.toThrow("invalid loopback readiness IPC");
    await Bun.write(entry, "process.exit(2)");
    await expect(start()).rejects.toThrow("exited with code 2 before reporting readiness");
    await Bun.write(
      entry,
      'process.stdout.write(JSON.stringify({_takten:"server-ready",port:5000})+"\\n");setInterval(()=>{},1000);',
    );
    await expect(start(200)).rejects.toThrow("did not report a ready loopback URL");
    await Bun.write(
      entry,
      'const server=Bun.serve({port:0,hostname:"127.0.0.1",fetch:()=>new Response("ready")});process.send({type:"takten:server-ready",url:server.url.origin});',
    );
    const { child, origin } = await start();
    try {
      expect(await (await fetch(origin)).text()).toBe("ready");
    } finally {
      await killServerProcess(child);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
