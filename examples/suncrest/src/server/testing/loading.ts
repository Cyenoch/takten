import { ConfigProvider, Effect } from "effect";
import { developmentProgram } from "../main";

// Hold the real seats before the first baseline so both pages can report loading.
await Effect.runPromise(
  Effect.scoped(developmentProgram("manual")).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))),
  ),
);
