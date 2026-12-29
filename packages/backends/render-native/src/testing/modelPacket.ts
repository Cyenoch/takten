import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function modelPacket(path: string, fixture: string | Uint8Array) {
  const { compileModel } = await import("../../../../tools/media/src/models/compile");
  const { compileNativeModel } = await import("../../../../tools/build/src/nativeModel");
  const bytes =
    typeof fixture === "string"
      ? await Bun.file(new URL(fixture, import.meta.url)).bytes()
      : fixture;
  const { descriptor, siblings, modelAnimation } = await compileModel(path, bytes, {});
  const root = await mkdtemp(join(tmpdir(), "takten-spatial-"));
  try {
    const { content } = await compileNativeModel(root, path, {
      name: path,
      content: new Blob([JSON.stringify(descriptor)]),
      siblings,
      modelAnimation,
    });
    return content.bytes();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
