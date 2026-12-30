# Design

## Context

`features/debug` and the editor performance plugin already inspect frames. Existing replay evidence can explain the corresponding game state. Original device timing must travel with it.

## Goals / Non-Goals

Debug owns bounded measurements and resource identities. Development sessions own authorization and transfer. Play owns replay compatibility. Editor links the captured data to current sources. Build strips capture endpoints and controls from releases.

## Decisions

Use an explicitly paired, read-only development session and the existing transport where supported. Offer a bounded offline export through the same decoder. Cap records, pending bytes and capture duration. Stop on expiry, detach or cancellation and expose dropped intervals. Streaming the whole world would displace the work under measurement.

Join the gameplay report by run, generation, frame and covered steps. Carry batch reasons when available, source revision, entity lifetime and upload owner. Never infer GPU times from host time. Keep a replay fork separate from measurements collected on the phone.

Exercise Web, WeChat and Douyin captures with the desktop and browser editor. Scope asynchronous work to the connection. Per-frame collection is synchronous and read-only.

## Risks / Trade-offs

Out-of-order packets can attach stale costs to new objects → test reconnect, wrap, version mismatch and delayed timestamps. Transfer only selected diagnostic fields. Compare instrumented and plain hashes and report capture overhead.

## Migration Plan

Extend `performance/frameDebugger.ts` and existing reproduction files together. Use the common frame measurement contract, keep local inspection available and remove temporary game-side timing overlays once covered.
