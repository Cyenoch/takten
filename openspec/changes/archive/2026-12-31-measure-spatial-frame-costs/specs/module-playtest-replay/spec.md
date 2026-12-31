# Spec Delta

## ADDED Requirements

### Requirement: Spatial frame provenance

A developer SHALL be able to inspect a bounded history per App that identifies the frame, timeline epoch, step and step count, request and callback owners, actual frame calls and screen presents. The history SHALL distinguish callback CPU time, display intervals and available GPU time. Inspection SHALL preserve simulation bytes, RNG use, replay state and the selected step.

#### Scenario: Attribute two callbacks in one display interval

- **WHEN** one driver callback advances three steps and writes two offscreen targets while an orientation refresh runs at the same timestamp
- **THEN** the trace shows both callers, one driver frame, three steps and one screen present, with offscreen writes counted separately
- **AND** two actual game frames in the same interval would remain separately visible with their owners

#### Scenario: Rewind and inspect a frame again

- **WHEN** a paused run rewinds ten steps, replays identical input and requests old and new frames with the same step number
- **THEN** retained samples identify their own epoch, expired entries report absence, and subsequent hashes and event order match an unprofiled run

### Requirement: Capacity pressure by owner

Frame inspection SHALL expose used, peak, capacity, rejected count and units for each reporting owner, and a byte breakdown for the selected simulation snapshot. Warnings SHALL fire once per crossing at 80% and 95% and rearm independently after usage falls five percentage points below the corresponding threshold. Failures SHALL identify owner, step, required and available capacity.

#### Scenario: Cross and rearm one threshold

- **WHEN** usage reaches 1,100 of 1,280 entities, stays there, rises to 96%, drops to 89% and returns to 96%
- **THEN** the first crossing reports 85.9% once, the higher threshold reports twice and the lower threshold stays latched

#### Scenario: A simulation resource rejects a write

- **WHEN** an authoritative owner rejects work at capacity while a presentation pool sheds optional work
- **THEN** inspection distinguishes both owners and rejection counts, the failed simulation step stays unpublished and snapshot contributors reconcile with the complete captured size

### Requirement: Comparable spatial workload measurements

Benchmark reports SHALL identify the input and environment, actual workload, cold and warmed sample counts, mean, nearest-rank p50, p95 and p99 and maximum per run. They SHALL expose median and worst runs separately by host and disclose missing measurements and workload differences.

#### Scenario: Compare instrumentation overhead

- **WHEN** five warmed runs of the same recorded 32-unit seed 42 workload alternate basic counters on and off
- **THEN** the median added CPU cost is at most 0.10 ms per frame with equal inputs, steps, events, quality and visible content
- **AND** a comparison with skipped units, missing collisions or reduced resolution reports the mismatch instead of passing the performance gate

#### Scenario: Distinguish sustained work from a resume delay

- **WHEN** a repeated mobile workload runs more slowly near the end, with a background interval and a foreground stall between repetitions
- **THEN** the report compares matching active repetitions by sample count, p95 frame interval and share over two periods, retains the active stall and reports the resume delay separately
- **AND** a changed quality setting or missing matching repetition makes the comparison inconclusive, and absent temperature readings leave the cause of the slowdown unknown
