# Design

## Context

A mount owns a reactive scope. Its content lives under a generated View, while portals draw under Overlays. A child that has begun to exit is absent from layout but can still be painted. See the [proposal](proposal.md).

## Goals / Non-Goals

Give scene owners a synchronous disposal boundary on every runtime target. The change concerns presentation only. Simulation, snapshots and scene rules stay outside the UI lifecycle.

## Decisions

- Carry mount identity through the existing signal scope so a pending exit retains its origin after its component is disposed. Tree ancestry alone misses portals. Walking only live children misses earlier exits.
- Use the existing `@takten/ui` detach and motion cleanup paths. Filter pending exits and shared element state by mount. A timeline seek would also finish unrelated transitions. Renderer destruction and external animation libraries cannot release Takten's input, retained nodes and motion tracks together.
- Use the same removal path for hot replacement. Preserve the public disposer signature and forward the option through `@takten/build` alongside `safeArea`.

## Risks / Trade-offs

A shared element may have another live holder. Reveal that holder when the current one is retired, and test reuse of its ID before time advances. Verify that a view taking props can still receive a prop named `exit`.

## Migration Plan

Pass `{ exit: false }` when mounting a scene-bound view. Omit the option to restore the default transition.
