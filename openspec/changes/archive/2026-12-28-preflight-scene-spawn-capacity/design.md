# Design

## Context

Immediate scene instantiation allocates all entity IDs before writing components, parent edges, references and initial transforms. Generation exhaustion permanently retires a slot. An ID reserved by a queued spawn consumes a slot immediately. A plugin can register a sparse component with a capacity different from its authoring definition.

## Goals / Non-Goals

The check covers the entity slots and sparse rows declared by a compiled scene. Arbitrary work triggered by lifecycle callbacks, deferred prefab commands and rollback of a previous scene's leave hooks are outside this guarantee.

## Decisions

- `@takten/ecs` exposes `World.assertSpawnCapacity(blueprints)`. The entity index accounts for retired and occupied slots. Each registered sparse store checks its current row count plus the batch's entries. Counting by store handles alternate definitions with the same component ID. A subtraction based only on `aliveCount` overestimates capacity after retirement.
- `@takten/scene` calls the check at the immediate allocation boundary. Scene transitions release outgoing entities before reaching that boundary, so an incoming instance can reuse their slots. Successful spawns retain the existing ID and component ordering.
- Preflight runs synchronously on all runtime targets. Destroying partial instances would advance generations and fire callbacks. Restoring a backup would change the restore count and require an idle World. Reading the allocator and stores avoids both effects.

## Risks / Trade-offs

The check visits the blueprint entries once per immediate instance. Its temporary counts scale with the distinct sparse stores used. Capacity can change after a successful check, so the allocators still enforce their limits on every write.

## Migration Plan

Ship the ECS method with its scene caller. Both use the current Arena and saved World formats. A rollback can restore the previous package pair against the same images.
