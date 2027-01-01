# Design

## Context

`@takten/navigation` owns a fixed graph of indexed points. A query may run for each of 32 actors on a 97 × 97 map, with hundreds of possible work positions. Reservations and movement costs can differ by actor and simulation step.

## Goals / Non-Goals

Keep the query synchronous and deterministic on Web, WeChat and Douyin. The caller owns the weights and any saved reservations. Grid flow fields operate on committed cells and links. This query operates on arbitrary directed edges outside a scene.

## Decisions

- Share the graph's relaxation loop, deterministic heap, distances, predecessors and path reconstruction. A single distinct goal uses `findPath` and its Euclidean A* estimate, preserving the route when several tasks share a station. For multiple goals use Dijkstra's accumulated cost. A virtual destination would need free connections from every goal, while graph edges charge for their length.
- Mark goals in a reusable byte array indexed by point. This costs 9,409 bytes on the reference map and keeps membership checks constant time. Clear the marks before each set query so an exception cannot contaminate a later search.
- Finish the winning cost layer. Coincident points may reveal another tied goal after the first one leaves the queue. Compare exact costs, choose the lowest goal index, and update predecessors only on strict improvement to break zero-cost cycles.

## Risks / Trade-offs

A spread of distant goals can require exploring the entire reachable component. Restrict search to one traversal and measure the weighted work against independent single-goal queries. The existing graph already supplies the directed edges, point weights and stable heap order. A second graph library would duplicate that storage and require a mapping between point identities.
