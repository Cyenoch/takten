import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

import { createAssets, createDataAssets } from "../src/index";

const COUNT = 256;
const paths = Array.from({ length: COUNT }, (_, i) => `${i}.json`);
const root = await mkdtemp(join(tmpdir(), "takten-bench-assets-"));
try {
  const cells = Array.from({ length: 1024 }, (_, i) => i % 16);
  await Promise.all(
    paths.map((path, id) => Bun.write(join(root, path), JSON.stringify({ id, cells }))),
  );
  const cold: number[] = [];
  const warm: number[] = [];
  for (let round = 0; round < 50; round++) {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const assets = yield* createAssets;
          const data = createDataAssets(
            assets,
            "bench",
            (r) => {
              const list = r.at("cells");
              if (!Array.isArray(list.value)) return list.fail("expected a list of cells");
              return { id: r.at("id").integer(), cells: list.value };
            },
            { fetchText: (path) => Effect.tryPromise(() => Bun.file(join(root, path)).text()) },
          );
          const start = performance.now();
          const handles = paths.map(data.file);
          yield* assets.whenLoaded(handles);
          const loaded = performance.now();
          yield* assets.whenLoaded(handles);
          if (round >= 10) {
            cold.push(loaded - start);
            warm.push(performance.now() - loaded);
          }
          handles.forEach((handle, i) => {
            const value = data.get(handle);
            if (value?.id !== i || value.cells.length !== cells.length) {
              throw new Error(`[assets bench] incorrect content for ${paths[i]}`);
            }
          });
        }),
      ),
    );
  }
  for (const [name, times] of [
    ["load", cold],
    ["ready", warm],
  ] as const) {
    times.sort((a, b) => a - b);
    console.log(
      `${COUNT} local JSON assets, ${name}: median=${times[times.length >> 1]!.toFixed(3)} ms p95=${times[Math.floor(times.length * 0.95)]!.toFixed(3)} ms`,
    );
  }
} finally {
  await rm(root, { recursive: true });
}
