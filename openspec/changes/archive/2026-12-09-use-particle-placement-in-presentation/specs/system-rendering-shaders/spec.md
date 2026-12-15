## ADDED Requirements

### Requirement: Authored placement in cue and entity particle playback

An effect played through `emitEffect` or `ParticleEmitter` SHALL apply authored `lift` and `velocityScaleY`. A cue SHALL take its z-index from the recipe unless the cue explicitly supplies one. An entity emitter SHALL add its component z-index to the recipe's z-index.

#### Scenario: A recipe is shared across presentation entry points

- **GIVEN** a loaded particle recipe with lift, a reduced Y launch factor, and a z-index
- **WHEN** a cue and an entity emitter play the recipe
- **THEN** both show the authored lift and launch motion and resolve the draw order using their own placement rules.

#### Scenario: An unsupported playback path receives a presentation recipe

- **WHEN** `SimParticles` or an `onDeath` child attempts to use a recipe with lift, a Y factor other than one, or a z-index other than zero
- **THEN** playback fails with a diagnostic identifying the effect and path.
