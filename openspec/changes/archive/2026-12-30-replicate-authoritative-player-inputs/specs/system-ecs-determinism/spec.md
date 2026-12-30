# Spec Delta

## ADDED Requirements

### Requirement: Committed seat commands on the fixed timeline

For each scheduled step the authority SHALL resolve at most one input per bound seat in stable seat and sequence order before gameplay. A frozen or inactive seat SHALL consume no sequence. Only a successful complete step SHALL publish its input acknowledgment, substitutions, contiguous remaining depth, events and projected state.

#### Scenario: Receive a batch with a hole

- **WHEN** a seat has sequences one, two and four queued and the host commits the tick assigned to one
- **THEN** only sequence one is acknowledged and remaining contiguous depth is one, including when several steps share a frame
- **AND** the next scheduled tick consumes two exactly once regardless of when packet acknowledgments arrive

#### Scenario: Freeze or fail during catch-up

- **WHEN** three steps are due and the first finishes the round or a late hook faults the first step
- **THEN** the finished round publishes only its final successful step, a failed step publishes no candidate output and neither case consumes later commands

### Requirement: Bounded missing input substitution

A missing command SHALL consume its scheduled slot with a recorded substitute. Only movement and facing may persist for up to two missing steps. Triggers, edges and new interactions SHALL clear immediately. A sustained gap or sustained depth of at least six for three steps SHALL invalidate the pending range and require a new baseline and start mapping.

#### Scenario: Stall while holding fire

- **WHEN** a moving player holds fire, misses three consecutive sequences and later delivers those commands
- **THEN** movement can persist for two steps, the third is neutral, no new shots occur, already committed actions continue and each substituted slot is identified by the acknowledgment mask or the invalidated range
- **AND** the late commands cannot execute after control resumes

#### Scenario: Reset an overfilled queue

- **WHEN** the depth after consumption is six for three consecutive committed steps
- **THEN** the old control generation retires, its outstanding actions receive a disposition and the next generation starts at sequence one after its own baseline is installed

### Requirement: Reproducible authoritative command history

An authoritative recording SHALL preserve the seed, compatibility identity, resolved per-step inputs, skipped reasons, control changes and selected adjudication samples. Offline verification SHALL reproduce the committed simulation projection and ordered outcomes from that evidence independently of transport timing, local display state and interest filtering.

#### Scenario: Repeat a match across presentation rates

- **WHEN** recorded control replacements, a substituted input and a fractional history decision are replayed without a socket at two presentation rates
- **THEN** ordered actions, committed projection hashes and final results agree at each covered tick while presentation emits each confirmed effect at most once

#### Scenario: Detect incompatible or incomplete evidence

- **WHEN** a verifier receives a different command layout, a missing decision or only one recipient's partial view
- **THEN** it identifies the compatibility field or missing boundary and cannot report a verified authoritative replay
