## Why

Authors need to link conversations and discoveries across scenes. When conditions live in input handlers and dialogue callbacks, tools cannot explain a blocked step or verify a link before play. A restored character may also receive the same reward twice.

## What Changes

- Add a typed story graph with named, independently discoverable steps, explicit prerequisites, outcome branches and dialogue pages.
- Compile location and dependency indices with diagnostics for broken links, circular prerequisites and unreachable dialogue.
- Store progress and the current conversation in ordinary ECS fields. Check eligibility and settle one action at the moment of choice.

## Capabilities

### New Capabilities

- `system-story` — authored dialogue and quest progression with per-owner state.

## Impact

The optional `@takten/story` feature depends on `@takten/ecs`. Games supply their own location bindings, rules, inventory transactions and presentation. Existing applications keep their current World layouts.
