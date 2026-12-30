# Design

## Context

`examples/device-check/src/load.ts` supplies empty, sprite and mixed loads. A production recording must also explain startup, action spikes and resource lifetimes across transitions.

## Goals / Non-Goals

Replay owns input and hashes. Debug owns measurement identity. Build owns target evidence and references existing package-budget outputs. Device-check owns repeatable loads. Production content stays in its game project.

## Decisions

Pin seed, trace, resolution, quality, host version, hardware, physics binary and build mode before collecting. Compare identical raw step ranges on compatible JavaScript engines. Use real Box2D contacts, correction bursts and an Eggsplode run alongside distributable synthetic fixtures. Reuse the collector from `measure-spatial-frame-costs` where available.

Measure cold launch to first acknowledged input separately from warm play. Record wall and CPU time, valid GPU samples, step and rollback work, uploads, frame stalls, residency, draw counts and package sizes. Keep raw phase samples and per-run quantiles. Report the median of five run statistics with ranges. An average hides intermittent stalls.

Measure Web, WeChat and Douyin separately. Collect host clocks outside step execution, with bounded buffers and scoped export. Simulation uses the recorded seed and fixed inputs only.

## Risks / Trade-offs

Thermal drift and sampling overhead bias results → alternate baseline and candidate, compare instrumentation on and off, isolate device classes and retain availability reasons. Proposed initial gates are P95 frame interval ≤16.7 ms and P99 ≤33.4 ms for 60 Hz, 33.4 and 66.7 ms for 30 Hz, and no more than 10% regression in startup, peak memory or correction P95 against the pinned baseline.

## Migration Plan

Version budgets and fixtures with the measurements. Rebaseline explicitly when the workload changes. Preserve earlier evidence with its original comparability keys. Missing baseline data leaves that comparison open.
