# Design

## Context

A2 addresses PERF-002 and PAIN-004. `packages/features/transform/src/transform3D.ts` synchronizes simulation history and presentation before views and draw. Direct column writes bypass setter notifications. `packages/ecs/src/arena.ts` already measures active rows. `packages/ecs/src/snapshot.ts` supports variable-length images and writable full slots, and `packages/net/src/timeline.ts` constructs a ring for the prediction window.

## Goals / Non-Goals

Use [change 01](../2026-12-31-measure-spatial-frame-costs/design.md) to reduce live bytes and transform work before optimizing local history. Preserve exact self-contained save and network images. Restrict page sharing to one local timeline.

## Decisions

### Measure and shrink the layout first

`@takten/ecs` owns `inspectSnapshot(world): SnapshotReport`, capture, hash, restore and page storage. Reuse change 01's fixed and per-table accounting. Compare row width, occupancy and maximum rows by owner. Move only proven rare, heavy animation, AI and controller columns to existing sparse storage after migrating direct slot indexing. Validate capacities at build time and retain ordering, free lists, generations, relations, event pairs, sleeping bodies and all solver bytes. Remove unnecessary planar registrations only in verified spatial-only graphs. Coordinate with change 02's dynamic source records. `@takten/physics3d-rapier` retains its complete committed image and restore preparation.

### Propagate the changes that actually occurred

`@takten/transform` owns the optional intent tag, work counters and interpolation. `@takten/ecs` owns the ring additions below. Extend the constructor to `new SnapshotRing(world, capacity, options?)`. Omitted options preserve full storage.

```ts
const StaticTransform3D = defineTag("StaticTransform3D");
interface TransformStats3D {
  tested: number;
  recomposed: number;
  inherited: number;
  reset: number;
}
interface SnapshotRingOptions {
  storage: "full" | "pages";
}
interface SnapshotRing {
  copyInto(tick: number, target: Uint8Array): number | undefined;
  stats(): {
    count: number;
    logicalBytes: number;
    residentBytes: number;
    scratchBytes: number;
    sharedPages: number;
    peakBytes: number;
  };
}
```

Track the bits of ten local scalars, full nearest spatial ancestor ID across transformless nodes and topology revision. Scan every potentially writable row, including tagged static rows. Observe physics writeback, parent addition, removal, death, reparenting, edit refresh and teleport. A changed static row increments diagnostics and propagates in that boundary. In dependency order validate finite locals, normalize quaternion rotations with deterministic math and compose only changed subtrees as full affine matrices.

At `first` advance previously moving rows to seed history and clear snap flags. Local translation and scale interpolate linearly and rotation uses the shortest arc before composition. New entities, teleports and hierarchy breaks reset affected subtrees. A changing interpolation fraction still affects moving branches. Keep both presentation synchronization points so callbacks after view preparation reach draw. Recompute only newly affected branches at the second point. Rebuild caches parent-first after restore outside restored bytes and show the restored pose immediately. Never infer immobility from velocity.

### Make each tick independently readable

Use the existing snapshot writer. Both `SnapshotRing` modes capture raw local bytes with `canonicalNaN = false`. Export full checkpoints using the default `world.snapshot()` policy (`canonicalNaN = true`) so NaN payloads agree with `stateHash()` across hosts. For page storage compare each 4096-byte logical page including its valid length byte-for-byte with the prior local image at that position. Share immutable equal pages and copy changed ones. Store a page table and tail length per capture. Reconstruct with one linear copy. A chain of deltas would couple restore latency and eviction to earlier ticks.

The following v5 layout describes the initial measurements. The subsequent `streamline-physics3d-image-capture` change replaces it with v6, which right-aligns the payload and reverses complete 32-bit words.

Physics3D v5 places Rapier's complete `serializeAll` output after the handle tables and before variable pair and character records. In the expanded Suncrest trace, comparing pages from the start of the native blob still missed the stable collider data near its end. Keep the first quarter rounded down to 64 KiB blocks in order and reverse the rest in place. This keeps both ends at stable offsets while the middle grows within a size band. The split depends only on the stored byte length. Undo the reversal in the isolated restore candidate before `deserializeAll`. The operation preserves every byte and the existing image size, and requires one linear pass over the tail. The resource name and binary marker share the format version so older layouts fail before publication.

Size history by tick count. Allocate each image as it arrives and count physical bytes once, including old and staged tables, page references and capture and restore scratch. Report logical bytes across live slots, resident bytes inclusive of scratch, the scratch subset, shared page count and peak. Publish only after staging succeeds. Release references on overwrite, branch discard and clear. Preserve newest-capture lookup for duplicate ticks. `copyInto` returns written length or absence and rejects a short destination before writing. Page-mode `getBuffer` returns a detached image. Full-mode views stay writable.

During restore hide the future before `restoreWorld` observers run. Keep detached references until acceptance is known. Restore the previous history if validation fails before `restoreCount` advances. Once published, release abandoned references without replacing any new captures an observer made. A failing post-publication hook faults the session until known-good recovery. Use the same rules for latest restore and direct image validation.

### Retain replay data by step

Remove `maxBytes` from ring and checkpoint options and remove `DEFAULT_CHECKPOINT_MAX_BYTES`. Prediction keeps `maxPrediction + 1` captures. Replay keeps the configured cursor window, recent checkpoints and sparse compressed archive. A call to `fork()` shares immutable entries with an independent attempt and preserves the original. Release checkpoints when their input interval is discarded. Pass the recorder's `firstStep` to `record` for rolling histories. Use `clear()` on disposal and layout replacement. Byte measurements describe costs and guide optimization.

Raw recordings use the existing step numbers, field widths and explicit payload lengths. Check those boundaries before reading or allocating. Repeated inputs share their predecessor. A file's logical input length can far exceed its stored bytes. Retain the separate validation contract for portable diagnostic bundles.

### Identify the replay artifact before applying its format rules

Parse JSON once and dispatch on the top-level `kind`. Pass plain recording values to `@takten/replay` through `recordingFromParsedJson`. A tagged reproduction goes through the envelope size, structure, schema and evidence checks. A caller that requests a reproduction explicitly can reject its size before parsing. Bind the decoded source to the local headless build and share it across fresh playback instances. A Web host decodes the bytes it receives at its own process boundary.

For a local inspection use the runtime's buffer capacity when reading a regular file. For a project-scoped inspection also enforce the advertised input byte limit, path boundary and file identity. Both use the existing per-query work and result limits.

## Risks / Trade-offs

Page scans can cost more for short windows. `@takten/net` selects pages for the measured rollback workload and uses explicit full storage for short windows where the recorded cost favors it. Measure capture and restore together, with one simulation Arena on mobile. Keep fixed-step work synchronous, free of wall clocks and Effect. Web, WeChat, Douyin and headless share simulation bytes. Presentation checks cover mobile WebGL2 high-precision fragments and optional browser WebGPU independently of simulation.

## Migration Plan

Version incompatible layouts across ECS, net, server, replay, saves and editor checkpoints. Tell users which version to regenerate. Replace full-slot duplication in the selected network path and redundant static matrix work. Retain complete export and direct restore. Compare the 32-unit trace to full propagation and full storage, verify 10,000 mixed history operations and retain versioned event and movement baselines across layout changes. Revert the layout, clients, server and baseline recordings together. A storage-only regression can switch the explicit ring option back to full within the same layout.
