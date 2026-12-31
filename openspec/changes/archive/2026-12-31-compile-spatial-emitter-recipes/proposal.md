# Proposal

## Why

Two simultaneous bursts of 25 simple copies can exhaust a low-tier limit of 32 drawables even when their geometry fits in a few draws. Authors need predictable admission and an explanation of the actual limiting resource.

## What Changes

- Compile typed spatial recipes to existing particle programs and play them through emitters, bursts and authored compositions.
- Drive several outputs from one particle sample with independent view ordering and bounded contact queries.
- **BREAKING** Replace the single drawable quota with separate instance, compatible batch and measured submission reporting. Prioritize impacts and redistribute admitted rings evenly.

## Capabilities

### Modified Capabilities

- `system-particle-programs` — Define recipe validation, sampled motion, contacts and cancellation.
- `system-3d-rendering` — Bind shared rows to spatial outputs and preserve them through view changes and recovery.
- `system-rendering-shaders` — Unify admission, cost attribution and tier limits across ordinary and composed effects.

## Impact

Depends on #04 `retain-spatial-view-resources` and #06 `add-lit-surfaces-and-cutaways`. Query contacts consume #07 `add-nonallocating-spatial-queries`. Migrate particle, spatial output, VFX profile and renderer consumers together. Prove adoption in an independent playable 3D example and use the renderer encounter fixture for simultaneous burst regression.

P0 #09 · E1 · REQ-020, REQ-003, PAIN-005. PERF-004 applies to transparent batch ordering.

## Non-Goals

Authoritative projectile motion, a new program interpreter, general cue orchestration, audio routing and new compute or volume features are outside E1.
