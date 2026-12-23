import { expect, test } from "bun:test";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { publishArtifact, readArtifact } from "./artifacts";

test("concurrent retries publish one complete artifact and interruption discards the staged replacement", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "takten-publish-")));
  try {
    const controller = new AbortController();
    const check = async () => controller.signal.throwIfAborted();
    const bytes = Uint8Array.of(0, 255, 0, 254);
    const save = () => publishArtifact(root, "courier", "glb", bytes, check);
    const [first, retry] = await Promise.all([save(), save()]);
    expect(first).toEqual(retry);
    const interrupted = publishArtifact(root, "courier", "glb", bytes.slice(1), async () => {
      controller.abort();
      await check();
    });
    await expect(interrupted).rejects.toMatchObject({ name: "AbortError" });
    expect(await readdir(dirname(join(root, first.path)))).toEqual([basename(first.path)]);
    expect([...readArtifact(root, first)]).toEqual([...bytes]);
    await Bun.write(join(root, first.path), Uint8Array.of(255, 0, 0, 0));
    expect(() => readArtifact(root, first)).toThrow("digest mismatch");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
