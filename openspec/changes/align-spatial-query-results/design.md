# Design

## Context

The published 0.21.0 Rapier binding exposes a numeric ray cast, a wrapped ray cast with a normal, shape intersections and a wrapped shape cast. Takten supplies allocation-free primitive tests and a finite terrain traversal. Separate result loops selected different tests, including different precisions for the same sphere sweep.

## Goals / Non-Goals

Make the output representation independent of the intersection calculation. Preserve scratch ownership, early exits, work counters, ordered overlap prefixes and immediate queries after restore.

## Decisions

- Share one candidate pass per query family. Reduce directly into a reusable destination or collect owned results for sorting. Resolve the nearest ray normal only for the winner. Keep native shape creation lazy for sphere probes.
- Match the solver's float32 relative coordinates and travel for ball casts. Preserve exact ties and compare strictly closer candidates without an epsilon in the ordering. Include the endpoint when pruning mesh candidates.
- On a terrain grid line choose the cell entered by the ray. At a triangle diagonal the outgoing face owns the origin. Keep inclusive contact at clipped corners and finite endpoints.

## Risks / Trade-offs

Range pruning can reject a late equal-distance candidate. Exercise both query forms, exact and shorter endpoints, restored scenes and repeated prepared inputs. Verify candidate and allocation counters alongside the existing motor and replay tests.
