import { Worker, parentPort, workerData } from "node:worker_threads";
import type { HullInput, bakeHulls } from "@takten/physics3d-rapier/bake";

type Hulls = Awaited<ReturnType<typeof bakeHulls>>;

if (parentPort && workerData?.operation === "takten.collision.hulls") {
  const { bakeHulls, wasm } = await import("@takten/physics3d-rapier/bake");
  parentPort.postMessage(await bakeHulls(await Bun.file(wasm).bytes(), workerData.input));
}

export async function hulls(input: HullInput, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { operation: "takten.collision.hulls", input },
  });
  const result = Promise.withResolvers<Hulls>();
  const cancel = () => result.reject(signal!.reason);
  try {
    signal?.addEventListener("abort", cancel, { once: true });
    worker.once("message", result.resolve);
    worker.once("error", result.reject);
    worker.once("exit", (code) => result.reject(new Error("Hull worker exited with " + code)));
    return await result.promise;
  } finally {
    signal?.removeEventListener("abort", cancel);
    await worker.terminate();
  }
}
