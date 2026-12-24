# Spec Delta

## ADDED Requirements

### Requirement: Inspect rollback memory and correction cost

Playtest reports SHALL expose logical, resident, scratch and peak history bytes, retained tick and shared page counts and direct measurements for capture, hash, restore and correction. Reports SHALL distinguish pure resimulation from network frames including recapture, rendering and deduplication. Exported checkpoints SHALL be self-contained.

#### Scenario: Correct the same encounter at three distances

- **WHEN** the same 32-unit encounter receives corrections of zero, one and ten steps and a spectator loads an exported checkpoint
- **THEN** the report gives separately timed distributions for each correction and whole network frames, confirmed hashes and collision order match uninterrupted replay and each confirmed sound plays once

#### Scenario: Compare a fixed rollback workload

- **WHEN** five warmed runs of the 900-step seed 42 recording retain 60 valid ticks and measure at least 1,000 checkpoint cycles per run
- **THEN** the median run statistics meet the P0 limits of 1.50 MiB per full snapshot, 48 MiB peak history including scratch, 0.24 ms mean full capture, 0.32 ms mean hash and 2.0 ms p99 restore
- **AND** mean transform costs stay within 0.10 ms per step and 0.12 ms per presentation frame, and measured p95 for restore plus ten steps stays within 16.67 ms
