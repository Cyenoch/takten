# Make replay seeks and the return to live input reliable

## Why

A first jump to zero can strand the sandbox. A quick backward step can use the old cursor, and returning from replay can leave scene requests pending or fail in a game without an input sampler.

## What Changes

- Settle every kind of relative step against the latest requested position. Notify listeners once per committed movement, including the first rewind.
- Gate further simulation on the matching sandbox response and preserve recovery after refusal, cancellation or timeout.
- Restore prior input hook states on every exit from playback and temporary trajectory sampling.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-playtest-replay` Define seek ordering, sandbox synchronization and reversible suspension of live input.

## Impact

Affects `@takten/core` hook state, `@takten/replay`, Editor timeline and service sandbox, plus dev resume where it shares the same hook lifecycle. The playback policy is specified separately in `separate-replay-from-takeover`.

This change can ship independently.
