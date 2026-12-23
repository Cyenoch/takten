import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { sha256 } from "@takten/tools-host/fileDigests";
import { Effect } from "effect";
import { installDesktop } from "./desktop";

test("desktop verifies downloads before publication and concurrent launches share an offline, verified bundle", async () => {
  const cache = await mkdtemp(join(tmpdir(), "takten-desktop-cache-"));
  const content = new TextEncoder().encode("fixture");
  const archive = await new Bun.Archive({ "bin/launcher": content }).bytes();
  const asset = {
    asset: "test.tar",
    bytes: archive.length,
    sha256: sha256(archive),
    launcher: "bin/launcher",
    appBundle: "",
    files: { "bin/launcher": sha256(content) },
  };
  let valid = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(valid ? archive : new Uint8Array(archive.length)),
  });
  const url = server.url.href;
  const install = () =>
    Effect.runPromise(installDesktop(asset, url, cache).pipe(Effect.provide(BunServices.layer)));
  try {
    await expect(install()).rejects.toThrow("SHA-256");
    valid = true;
    const [first, second] = await Promise.all([install(), install()]);
    expect(first).toBe(second);
    await server.stop();
    expect(await install()).toBe(first);
    await writeFile(join(first, asset.launcher), "changed");
    await expect(install()).rejects.toThrow("integrity");
  } finally {
    await server.stop(true);
    await rm(cache, { recursive: true, force: true });
  }
});
