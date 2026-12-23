import { resolve } from "node:path";
import { documents, navigation3D } from "@project/documents";
import { createGameApp } from "@takten/build/runtime";
import { hashString } from "@takten/math";
import { headlessPlatform } from "@takten/platform/headless";
import { recordingFromBytes, ReplayPlayer, replayPlugin } from "@takten/replay";
import { Effect } from "effect";

import { observeContacts } from "../../scripts/events";
import { Delivery, harbor, names } from "../harbor";
import { inputs, setup } from "../setup";

const path = process.argv[2];
if (!path) throw new Error("Pass a Sunshift .replay file");
const recording = recordingFromBytes(await Bun.file(path).bytes());

const verify = Effect.gen(function* () {
  const { seed, stepRate } = recording;
  const { app } = yield* createGameApp(
    {
      inputs,
      configure: (options, start) => setup(options, start),
    },
    {
      documents,
      navigation3D,
      names,
      startScene: harbor,
      app: { seed, stepRate },
      plugins: [replayPlugin],
    },
  );
  const events = observeContacts(app);
  const player = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new ReplayPlayer(app, recording, {
          inputs,
          strictInputs: true,
          contentHash: "",
          codeHash: import.meta.env.BUILD_ID ?? "dev",
        }),
    ),
    (active) => Effect.sync(() => active.dispose()),
  );
  const divergence = player.run({ stopAtDivergence: true });
  if (divergence) throw new Error(JSON.stringify(divergence));
  return {
    steps: player.position,
    hash: app.world.stateHash(),
    events: events.length,
    digest: hashString(events.join("\n")),
    phase: app.world.getField(app.world.query(Delivery).first(), Delivery, "phase"),
  };
});
const result = await Effect.runPromise(
  verify.pipe(
    Effect.scoped,
    Effect.provide(
      headlessPlatform({ readFile: (file) => Bun.file(resolve(import.meta.dir, file)).bytes() }),
    ),
  ),
);
process.stdout.write(JSON.stringify(result) + "\n");
