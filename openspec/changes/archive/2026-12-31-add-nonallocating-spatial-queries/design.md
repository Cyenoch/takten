# Design

## Context

D1, REQ-022, PERF-001 and the PERF-002 image boundary use [change 01](../2026-12-31-measure-spatial-frame-costs/design.md). The audit measured 1,535 rays and 5,232 overlaps totaling 39.07 ms across 900 steps. That is about 0.0434 ms per step across callers, while the physics step alone averaged 1.0194 ms. Measure both paths independently.

## Goals / Non-Goals

Provide allocation-free repeated queries on prepared inputs without weakening exact hit semantics. The current first-commit rule remains authoritative through this change. Change 14 modifies the initial boundary and layer names separately.

## Decisions

### Extend the existing service

`@takten/physics3d` adds these methods to `PhysicsQueries3D` and `Physics3DApi` in `src/queries.ts` and `src/contract.ts`. `app.get(Physics3D)` reads committed geometry. Its optional `preview` uses the same operations on authored geometry. The deterministic `@takten/physics3d-rapier` provider owns both paths, including native memory, restoration and disposal.

```ts
interface HitBuffer3D {
  collider: EntityId;
  body: EntityId;
  sensor: boolean;
  distance: number;
  initialOverlap: boolean;
  point: Vec3;
  normal: Vec3;
}
interface OverlapBuffer3D {
  colliders: Uint32Array;
  bodies: Uint32Array;
  sensors: Uint8Array;
  count: number;
  required: number;
}
interface PhysicsQueries3D {
  rayFirst(
    origin: Vec3,
    direction: Vec3,
    metres: number,
    out: HitBuffer3D,
    filter?: QueryFilter3D,
  ): boolean;
  sweepFirst(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    metres: number,
    out: HitBuffer3D,
    filter?: QueryFilter3D,
  ): boolean;
  occluded(origin: Vec3, direction: Vec3, metres: number, filter?: QueryFilter3D): boolean;
  overlapInto(
    shape: QueryShape3D,
    pose: QueryPose3D,
    out: OverlapBuffer3D,
    filter?: QueryFilter3D,
  ): "complete" | "overflow";
}
interface PhysicsWork3D {
  candidates: number;
  narrowTests: number;
  earlyExits: number;
  scratchFallbacks: number;
  reusedSweeps: number;
  resultWrappers: number;
  jsAllocs: number;
  wasmAllocs: number;
  wasmBytes: number;
  imageBytes: number;
  syncMs: number;
  motorMs: number;
  solveMs: number;
  captureMs: number;
}
interface Physics3DApi {
  queryStats(): Readonly<PhysicsWork3D>;
}
```

Use existing input validation, deterministic normalization and metres. Both `(membership & layers)` and `(filterBits & mask)` must be nonzero. Default both filters to `0xffff`. Exclude sensors unless requested and match excluded full IDs against body and collider. Use distance then full collider ID, retaining equal-distance candidates. Initial overlap precedes an entry at the origin and clears both vectors. A miss sets IDs to `NULL_ENTITY`, flags to false and all numeric values to zero, retaining vector identity. Preserve optional witnesses in the full-result API.

Use equal-length caller columns for overlap. Reject incompatible column lengths at the boundary. Count every eligible hit and maintain the smallest complete IDs in sorted order with associated body and sensor data, even if the first candidates fill the buffer. Only the first `count` rows are valid. Report `required` even at zero capacity. Retry on the same boundary with sufficient prepared storage or fail authoritative work explicitly.

### Separate wide and exact tests

In `packages/backends/physics3d-rapier/src/queries.ts` replace per-call handle arrays, visitors, filters, vector construction, hit wrappers and sorting on the reusable path. Prebind callbacks and reuse scalar, rotation, vector and shape scratch per device and query context. Bound shape storage by the configured workload. Repeated queries with changing dimensions must reuse storage or use a native scalar path. Exit the native broad-phase callback before borrowing the collider set. On scratch overflow discard the partial candidate run and enumerate the complete stable set once, recording the fallback. Keep the best eligible distance including ties. Stop obstruction at the first filtered exact hit. A native first result alone cannot establish the required tie order.

The installed deterministic 0.21.0 declarations, `rapier_wasm3d.d.ts` lines 56–58, expose numeric `coCastRay` and wrapped `coCastRayAndGetNormal` and `coCastShape` results. Prove the numeric miss and penetration semantics before using them. Release unavoidable wrappers in `finally` and count them. Instrument JS and WASM allocation events separately from retained bytes. If native temporaries remain, complete a same-version deterministic binding that writes batch results directly into reusable storage. Verify ABI, binary provenance, package size, cross-host image compatibility and allocations again before sign-off. Keep one solver implementation.

### Preserve the physical boundary

Queued creation, teleport and removal become visible together at the next successful commit. Restore prepares the entire solver image before replacing the current one. Keep `definitions.ts` row comparison, batch changed synchronization, reuse static geometry and skip only proven redundant writeback for command-free sleeping bodies. Measure sync, motors, solve and serialization with host instrumentation outside deterministic logic. Charge queries to their actual caller. A failed capture publishes no partial poses, events or query view.

## Risks / Trade-offs

Exclusive scratch must survive repeated queries without escaping to the caller. Bind device creation and teardown to the existing Effect scope, keeping queries and steps synchronous. Web, WeChat, Douyin and headless use matching deterministic binaries, fixed steps and seeded test inputs. WebGL2 display and optional browser WebGPU cannot affect results. Mobile debug fragments retain high precision.

## Migration Plan

Use prepared inputs for sight checks, obstruction, movement and camera clearance. Exercise nearest, any and ordered multi-hit selection with a filtered foreground collider and tied eligible colliders before and after restore in the seeded Physics3D fixture. Preserve full results for downstream predicates and inspection. Retain first-step guards until change 14. Remove redundant full-hit materialization and per-call wrappers where the new contract suffices. Revert provider, service, consuming games and matched WASM together. Rebaseline recordings if the solver fingerprint changes.
