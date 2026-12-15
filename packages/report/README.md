# `@takten/report`

One file that takes a developer to the step where a player's game broke: build, device, the last 200 log records, and the input of the last minutes.

```ts
const recent = ringSink();
configureLogging({ sinks: [consoleSink(), recent] });
const reporter = createReporter({
  buildId: import.meta.env.BUILD_ID,
  inputs, // what `src/main.ts` exports
  recent,
  device: () => ({ model, tier }),
});
const app = createApp({ rollback: true }).use(logPlugin).use(reporter.plugin); // before the game's plugins

// When something went wrong.
const report = reporter.report(error);
if (await ask(describeReport(report))) await upload(reportToBytes(report));
```

**The package sends nothing.** Show the player `describeReport(report)` and send only if they agree. Log records are redacted by `@takten/log`, by field name; the text of an error is not, and the input is everything the player did in the last minutes.

## Replaying

```ts
const report = reportFromBytes(bytes); // checks the file
const { error, divergence } = replayReport(app, report, { inputs });
```

`app` is a fresh App of the same build with `replayPlugin`, the seed and step rate of `report.recording`, and its scene spawned. Afterwards `error` is what the failing step threw. `divergence` says where the game computed something else before that, e.g. because it is another build.

- A report has at least the last 18000 steps (`keepSteps`), 5 minutes at 60 steps per second, and at most twice as many. In a longer session, after loading a game, or for a client in a network game, its recording starts with a state, which `@takten/replay` explains. The replay is the same.
- Memory: up to three copies of the World, which for `examples/lampwright` are 13 MB, and the input. Time: a hash of the World after every step, 0.4 ms there on an M-series Mac. It has not been measured on phones; do that before you leave it on for every player.
- An error outside a step, e.g. while drawing, is in the report, but the replay only leads to the step before it.
- In a network game the recording has the final input of a step once corrections arrived. `inputs` needs `NetSeats` too, or the replay diverges where a seat is taken or freed.
