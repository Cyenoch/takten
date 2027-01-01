# Proposal

## Why

An actor may be able to collect an item or tend a crop from hundreds of possible positions. Picking the closest point by distance can send the actor to a blocked position, while running a separate route search per position repeats work.

## What Changes

- Add `NavGraph.findPathToAny(from, goals, weightOf?)` to find the cheapest reachable destination in one search using the current point weights and directed edges.
- Define repeatable choices for tied goals, a start already at a goal, and empty or unreachable sets.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `system-navigation-ai-procgen` gains weighted routes to a set of graph points.

## Impact

The public `NavGraph` class in `@takten/navigation`, its tests and its package guide.
