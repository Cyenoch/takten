# system-story Specification

## Purpose

Takten lets games share a branching story definition across actors. Each actor keeps its own dialogue position and outcomes in the World so that a restored game resumes the same conversation.

## Requirements

### Requirement: Linked steps and conversations

Authors SHALL be able to declare named steps available at one or more anchors, require completed steps or particular outcomes, and attach speaker lines and branching choices. A compiled story SHALL offer steps in declared order at each anchor, expose the dependencies to tools and explain missing prerequisites. The compiler SHALL report unknown anchors, unknown references, cycles in prerequisites, missing page targets, unreachable pages and pages without a route to a resolution or explicit exit.

#### Scenario: Out of order discoveries

- **WHEN** two independent clues can be read in either order and a character requires both
- **THEN** discovering either clue leaves the other available and the character's response becomes available after both are recorded

#### Scenario: Broken authoring

- **WHEN** an author deletes a referenced location or adds a dialogue choice whose target cannot be resolved
- **THEN** the definition fails before simulation and identifies the step and broken link

### Requirement: Transactional dialogue choices

A dialogue SHALL have an explicit open state and transitions to named pages, outcomes or cancellation. The runtime SHALL recheck the active page, anchor, step eligibility and choice conditions on input. It SHALL record an outcome only after the game accepts the associated transaction. Inspecting, leaving, receiving stale input and retrying a declined transaction SHALL NOT grant rewards.

#### Scenario: Retry with space

- **WHEN** a player chooses a reward with a full pack and returns after making space
- **THEN** the first attempt leaves the outcome pending and only the next accepted attempt advances the story

#### Scenario: Change of location

- **WHEN** an actor loses access to a conversation anchor between opening a page and selecting an option
- **THEN** the option cannot trigger its action

### Requirement: Progress belongs to its owner

A story SHALL expose binary fields suitable for a component or resource, including the selected page and remembered outcomes. Independent owners SHALL be able to share the same compiled graph. Node and outcome identities SHALL be represented in the schema so reordering definitions preserves meaning.

#### Scenario: Resume a branch

- **WHEN** a snapshot is taken mid-conversation, restored and the same input is replayed
- **THEN** the same page, outcomes and resulting World state are produced without affecting other owners
