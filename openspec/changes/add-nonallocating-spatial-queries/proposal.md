# Proposal

## Why

Line of sight needs one bit and a projectile often needs one contact. Collecting and sorting every hit for those calls wastes work and obscures the cost of synchronizing, solving and saving a physics step.

## What Changes

- Add first-hit casts, obstruction checks and caller-owned overlap storage to the existing query service. Specify tie order, misses, initial penetration and overflow.
- Preserve the full-result operations and editor preview. Measure allocations on both sides of the native boundary and separate query work from fixed-step costs.
- Migrate single-result and boolean consumers, including Frostline, with the same filtering and committed-step behavior.

## Capabilities

### Modified Capabilities

- `system-physics3d` — Extend committed queries with reusable outputs, measurable early exit and independently verified allocation and solver budgets.

## Impact

P0 Wave 1, change 07, D1, REQ-022 and PERF-001. Requires change 01. Physics3d, its deterministic Rapier provider, tools and gameplay consumers share the contract. PERF-002 shares the complete image boundary with change 03.

## Non-Goals

Change 14 owns initial scene publication (BUG-006), named collision layers (REQ-023) and motor policy. Change 07 retains the existing uninitialized state before the first commit. Navigation and tactical decisions remain with their current owners.
