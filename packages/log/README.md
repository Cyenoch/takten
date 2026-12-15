# @takten/log

Logging for the engine, its tools and games, built on [LogTape](https://logtape.org/) (`@logtape/logtape` 2.4.3). LogTape does the loggers, levels, templates and console output. This package adds the engine's categories, levels that change at runtime, step indices, redaction, and the sinks LogTape lacks.

## Logging

```ts
import { logger } from "@takten/log";

const log = logger("audio"); // engine.audio
log.warn("{path} has no loop points", { path, duration });
log.error(error); // keeps message, stack and cause
```

Games use their own root: `gameLogger("mygame", "shop")`.

- Put values in the properties object and name them in the message. Redaction works by name, so it cannot see what is inside a string you built yourself or a tagged template.
- Packages only log. Only the application calls `configureLogging`; until it does, warnings and errors go to the console.
- A disabled call costs about 60 ns plus its arguments, a written one a few microseconds. In systems that loop over many entities, check the level once per step:

```ts
const verbose = log.isEnabledFor("debug");
for (const e of entities) {
  if (verbose) log.debug("{e} hit a wall", { e });
}
```

Repeated messages:

- `if (once(log, "no-webp")) log.warn("...")` logs once per category and key.
- Records with the same category, level and text are written at most `repeatsPerSecond` times (10). The rest are counted: `(50 more times) ...`. The count appears when the message next occurs after that second, or when logging is reconfigured.

## Configuring an application

```ts
import {
  batchSink,
  configureLogging,
  consoleSink,
  ringSink,
  setLogLevel,
  withFilter,
} from "@takten/log";

const recent = ringSink(500);
const remote = batchSink(({ records, dropped }) =>
  upload(records.map(jsonLinesFormatter), dropped),
);
configureLogging({
  level: "info",
  levels: { "engine.audio": "debug", "mygame.shop": null },
  sinks: [withFilter(consoleSink(), "warning"), recent, withFilter(remote, "error")],
  redact: [/^address$/],
});
platform.onHide(remote.flush);

setLogLevel("engine.physics2d", "debug"); // and undefined to follow the parent again
```

Without `level`, development builds write everything from `debug` up and other builds from `warning` up (`process.env.NODE_ENV`, which `@takten/build` sets).

| Sink                    | Use                                                                                                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `consoleSink()`         | Text, then the remaining properties, then errors. Takes LogTape's console options. Browsers hide `debug` unless "Verbose" is on.                                           |
| `ringSink(n)`           | The last `n` records: `records()`, `subscribe(fn)`, `clear()`. For the debug overlay, the editor and crash reports.                                                        |
| `batchSink(fn)`         | Hands batches to your function. Keeps at most `capacity` waiting records, drops the oldest and reports how many. Tries again if the function rejects. Opens no connection. |
| `realtimeSink(manager)` | Warnings and errors to the log console of a mini game host: `realtimeSink(wx.getRealtimeLogManager(), { fields: ["step", "path"], isOnline })`. Batches like `batchSink`.  |

Every sink gets copies: changing an object after logging it does not change the record. Copies are limited in depth, size and text length.

Fields whose name contains `token`, `password`, `openid`, `unionid`, `session key`, `phone` or `email` become `[redacted]` at any depth, in messages and in errors too. LogTape's `@logtape/redaction` is not used: it drops the stack of errors, and it needs `AggregateError` while loading, which old phones lack.

`realtimeSink` leaves the machine, so it sends less than the others: the category and the properties named in `fields`, of an error its type. Values in `fields` are sent as they are. The message template, without its values, only goes out where `allowText(record)` says so: a text that was built by hand looks like a template and can hold a login code. `@takten/report` makes a file with the last records for one problem, which the player can read first.

## Simulation

Add `logPlugin` before other plugins. Records written during a step then have the property `step`, the index that replays use. A step that runs again after `world.restore` (rollback, seeking) is silent, because its first run has logged already. That also holds if the first run was based on a wrong prediction.

Call `logStepsFrom(app, step)` where the index cannot tell:

| Situation                                                | Call                                |
| -------------------------------------------------------- | ----------------------------------- |
| A new App is fast-forwarded to where the old one was     | `logStepsFrom(next, old.stepIndex)` |
| Play continues with different input from an earlier step | `logStepsFrom(app, app.stepIndex)`  |
| An App only runs along, e.g. the reference of a replay   | `logStepsFrom(reference, Infinity)` |

Logging reads the simulation and never writes to it. Do not let a system depend on `once` or `isEnabledFor`.

## Effect

```ts
import { logLayer, traceRing } from "@takten/log/effect";

const load = Effect.fn("Assets.load")(function* (path: string) {
  yield* Effect.logWarning("{path} is missing").pipe(Effect.annotateLogs({ path }));
});
const traces = traceRing();
program.pipe(Effect.provide(Layer.merge(logLayer, traces.layer)));
```

- `logLayer` sends everything Effect code logs to the sinks above, with the same levels, redaction and limits. It replaces Effect's own loggers.
- The category is the annotation `category`: `Effect.annotateLogsScoped({ category: "assets" })` in the layer of a service gives `engine.assets`, and `"assets.loader"` what is below it. Without one it is `engine.effect`.
- Annotations become properties, and a message may name them. The current span is the property `span`, errors and causes are `error`, other values are `value`. If a name is taken, the next is `error2` and so on.
- `traceRing(n)` keeps the last `n` finished spans: `records()` has name, start, duration, outcome and attributes. Nothing in it is redacted, so it stays empty in production builds.

## Mini games

LogTape and Effect create a `TextEncoder` or `TextDecoder` while loading. `@takten/build` installs fallbacks first in WeChat and Douyin builds on hosts without them.
