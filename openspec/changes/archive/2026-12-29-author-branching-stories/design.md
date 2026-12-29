## Context

Static story data and changing simulation data have different lifetimes. A single map may host several conversations, and players can encounter physical evidence before meeting the person who cares about it.

## Decisions

- Put graph compilation and direct synchronous operations in `@takten/story`. Model a step as a named record with one persistent outcome. Dialogue page links can loop for questions. Completion dependencies form a DAG. Compound objectives are several steps with a shared consumer.
- Keep authored data inspectable. References carry step and optional outcome identities. Derive anchor lists at compilation. Compile structural links once and validate map entities through the game's anchor bindings at the authoring boundary. Evaluate game conditions against live data at selection. Validate the structural possibility of finishing without predicting game-specific rule results.
- Use one compact enum array for results and a symbolic page field. Canonical symbolic IDs keep snapshots stable across presentation and author ordering changes. The game owns campaign version changes. UI state cannot award items. A game-supplied synchronous transaction returns a reason on rejection, before changing inventory.
- Reuse Takten's schema, World snapshots, rollback, input and UI. Behavior tree state machines serve AI ticks. A dialogue needs stable answers across scene lifetimes and must advance only on explicit actions. An external narrative VM would introduce a second variable store, save format and execution cursor. No external runtime, parser, background polling or per-step graph traversal is required.

## Risks

Game-specific conditions can change while a menu is open. Every command rechecks the offered page and the actor's access. Applications keep domain-specific inventory operations atomic. Authors must expose a way to leave interactions with no currently affordable choice.
