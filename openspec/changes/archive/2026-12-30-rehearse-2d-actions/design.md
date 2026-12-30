# Design

## Context

`animation/src/editing.ts` uses showPose for a quiet pose sample. The animation editor can launch the existing Play sandbox with an isolated target and fixed input instead.

## Goals / Non-Goals

Animation owns the entry and tracks. Play owns the scoped App and replay lifecycle. The game supplies attack semantics, cancel eligibility, motion rules and a target fixture. The engine exposes observations.

## Decisions

Launch real startup with a controlled scene, seed and input stream. Capture the accepted input, pre-contact geometry, resolved events, post-step motion and displayed feedback with phase labels. Reuse collider overlays and the shared timeline. A second combat evaluator would drift from game decisions.

Seek from a matching checkpoint, replay fixed steps and use existing occurrence identities for one-shot feedback. Suppress external effects while inspecting. Branch inputs through candidate replay, scope audio and saves to the trial and release all services on exit.

Compare desktop and browser Play with Web, WeChat and Douyin captures. Restore through the existing Arena and restore hooks. All I/O and lifecycle operations remain outside the hot loop.

## Risks / Trade-offs

Hit stop can map several steps to one pose → retain both clocks, mark missing channels explicitly and compare cancellations either side of a window, multihit and target teardown.

## Migration Plan

Keep pose scrubbing as the default editing gesture. Teach the trial path with an actual Eggsplode attack and remove duplicate inspection-only counters where covered. Recovery discards the isolated session.
