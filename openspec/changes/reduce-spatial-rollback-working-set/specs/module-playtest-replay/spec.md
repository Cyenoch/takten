# Spec Delta

## ADDED Requirements

### Requirement: Inspect rollback memory and correction cost

Playtest reports SHALL expose logical, resident, scratch and peak history bytes, retained tick and shared page counts and direct measurements for capture, hash, restore and correction. Reports SHALL distinguish pure resimulation from network frames including recapture, rendering and deduplication. Exported checkpoints SHALL be self-contained.

#### Scenario: Correct the same encounter at three distances

- **WHEN** the same 32-unit encounter receives corrections of zero, one and ten steps and a spectator loads an exported checkpoint
- **THEN** the report gives separately timed distributions for each correction and whole network frames, confirmed hashes and collision order match uninterrupted replay and each confirmed sound plays once

#### Scenario: Compare a fixed rollback workload

- **WHEN** five warmed runs of the 900-step seed 42 recording retain 60 valid ticks and measure at least 1,000 checkpoint cycles per run
- **THEN** the report compares full snapshot size and peak history including scratch with the 1.50 MiB and 48 MiB baselines, and median run statistics meet the P0 limits of 0.24 ms mean full capture, 0.32 ms mean hash and 2.0 ms p99 restore
- **AND** mean transform costs stay within 0.10 ms per step and 0.12 ms per presentation frame, and measured p95 for restore plus ten steps stays within 16.67 ms

### Requirement: Replay storage follows retained steps

Replay checkpoints SHALL use the configured cursor, recent and archive intervals. The size of an image or recording SHALL NOT impose an additional byte ceiling on capture, playback or a local attempt. Raw recording readers and writers SHALL enforce representable step numbers, resource widths, complete payloads and valid delta ranges.

#### Scenario: Fork and discard replay history

- **WHEN** a replay forks at a retained checkpoint, changes its suffix and returns to the original
- **THEN** the original checkpoints and cursor remain available and discarded entries release their references

#### Scenario: Seek through archived steps

- **WHEN** a backward seek or a budgeted seek crosses recent-checkpoint intervals older than the retained window
- **THEN** only positions needed by the cursor or eligible for archive retention capture a World image and sandbox state
- **AND** the resulting state hash matches uninterrupted replay and the most recent window stays available

#### Scenario: End a session or change its layout

- **WHEN** the owner disposes a playtest or reloads an incompatible layout
- **THEN** it clears its checkpoints even when attempts share the same recording prefix

#### Scenario: Read a large logical input history

- **WHEN** a compact recording has many identical input frames whose expanded size exceeds 128 MiB
- **THEN** the reader and writer preserve every step, input and hash while sharing repeated inputs
- **AND** truncated payloads and overflowing step numbers fail before playback

#### Scenario: Dispatch recordings and portable reproductions by content

- **WHEN** the same raw recording is supplied as binary or as JSON exceeding the diagnostic bundle byte or value count limit
- **THEN** both sources yield the same recorded interval, inputs and hashes and reject incorrect frame lengths
- **AND** a JSON object tagged as a portable reproduction must pass all envelope size, structure and evidence checks

#### Scenario: Revisit a test run with edits between steps

- **WHEN** a recorded test run changes the World between steps more than 100 times
- **THEN** the run can still rewind to earlier edits and discards only the abandoned future
- **AND** a jump over unrecorded steps still reports the gap
