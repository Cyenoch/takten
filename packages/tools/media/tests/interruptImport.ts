import { buildTools, BuildServiceKey } from "@takten/build";
import { createHostEffect } from "@takten/tools-host";
import { Effect } from "effect";

// Exit after the importer writes the revision, before the journal is committed.
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* createHostEffect();
      yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      yield* host.project.open(process.argv[2]!);
      const build = yield* host.service(BuildServiceKey);
      yield* build.run("web", undefined, { recordImport: () => process.exit(42) });
    }),
  ),
);
