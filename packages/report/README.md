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

## Portable reproductions

`readReplaySource(bytes)` dispatches raw binary and JSON recordings, binary problem reports, and version 1 or 2 `.takten-repro` files. Use `parseTaktenRepro(text)` for JSON envelopes. `decodeTaktenReproRecording(bundle)` extracts the input track for playback alongside its envelope. Use `buildReproduction(recording, details, options)` to produce a checked version 2 bundle and `serializeTaktenRepro(bundle)` to write it as UTF-8.

A version 2 file carries one original recording or one independently playable attempt. The launch records project or direct intent, layout or definition, and any canonical parameters and encoded input. The platform, engine, content, code, layout, step rate, seed and input resources identify compatible playback. The project revision records provenance. A different session with matching inputs can reproduce the run.

- Boundaries count completed steps. `firstStep <= currentStep <= endStep`. The recording has exactly `endStep - firstStep` inputs. The Editor opens at `currentStep`, and verification can continue to `endStep`. `originalFirstStep`, `originalEndStep` and `truncation` describe removed history.
- At zero, playback deletes initial entities, creates parents before children, resolves references, then writes initial fields. Version 2 stores fields in document notation. Each boundary applies between-step storage changes before step overrides. A retained checkpoint includes the World, entity references and sandbox through its declared boundary. Replay skips operations already present there.
- For `evidence.phase = "step"`, input K is compared with its recorded hash after that step. For `"boundary"`, `hashes[0]` describes the effective first boundary, and each subsequent hash includes edits on arrival. An attempt with a partially recomputed suffix has evidence only through the last captured hash. `reproGaps` locates missing evidence. A failed input belongs to the step immediately after the last restored boundary.
- Version 1 uses the requested target from the content hash. A bare scene label can describe the layout behind a title screen. Legacy edits, missing sandbox data and removed suffixes carry explicit coverage gaps.
- HTTP playback consumes ordered, matching sandbox observations. The writer records mock HTTP method, path, status and safe response text. It omits credentials, requests and unsupported response bodies. Unavailable required observations or protected patch values produce gaps. Playback uses isolated storage and offline service adapters.

The default export limit is 1 MiB. Set `maxBytes` up to 16 MiB. Export removes optional diagnostics first. It may trim to a complete checkpoint at or before the cursor or shorten the suffix. If the minimum safe representation exceeds the budget, export throws with the required size.

The top-level `kind: "takten-repro"` identifies a portable reproduction. Its JSON envelope allows up to 16 MiB, nesting depth 32, 1,500,000 values and 16,384 operations. A declared input count can cover up to 1,000,000 steps. A reproduction checkpoint allows up to 128 MiB of decoded World state. The reader validates the embedded recording header, count, ranges and input sizes before playback.

Raw JSON and binary recordings use the recording format's unsigned 32-bit step positions and resource widths. The reader checks actual frame lengths and shares repeated inputs. Both encodings can represent histories larger than a portable reproduction.
