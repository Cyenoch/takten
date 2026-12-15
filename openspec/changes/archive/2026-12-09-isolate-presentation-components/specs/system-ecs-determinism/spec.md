## ADDED Requirements

### Requirement: Presentation-only component registration

The App builder SHALL support registering component definitions only in the presentation World. The presentation schema SHALL expose those definitions for prefab loading and clip binding, including on a headless App. Presentation-only registrations MUST leave the simulation layout, snapshot bytes and state hash unchanged.

#### Scenario: Animate an authored visual component

- **GIVEN** a graphical App and a headless App with identical simulation configuration and a shared presentation-only component declaration
- **WHEN** both load a clip that targets that component and the graphical App samples it on a presentation entity
- **THEN** the visual World contains the sampled value and the two simulations produce identical snapshot bytes and state hashes.
