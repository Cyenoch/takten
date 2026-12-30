# Spec Delta — C1 · REQ-015

## ADDED Requirements

### Requirement: Layered machine event and restore identity

The animation system SHALL expose layer controls in the actor's World, keep simulation transitions and clocks restorable, and identify marker crossings by actor, layer, generation and traversal. Active events SHALL follow crossing time, layer order, track and event index. Muted layers SHALL produce no events. Default seeks SHALL be silent.

#### Scenario: Cross two loops and restore

- **WHEN** a step crosses two loops during a fade, playback reverses, pauses, swaps skins and rolls back across an interruption
- **THEN** direction filters and active-layer rules hold, the replay matches uninterrupted event order, hashes and root requests, and the visual reaction is delivered once

#### Scenario: Seek and recycle a binding

- **WHEN** a presentation actor seeks forward with synchronous marker delivery, then its model or scene is replaced
- **THEN** the completed pose is visible to each subscriber before notification, the next frame emits no duplicate and the old generation cannot control the replacement

## MODIFIED Requirements

### Requirement: Model clips in the shared animation system

Ordinary animation players and state machines SHALL play supplied and authored skeletal actions with speed, hold, looping, phase-aware blending, transition priorities, crossfades, interruption, joint masks and additive or overriding one-shots. One effective driver SHALL compose the base machine, ordered parallel machine layers and one-shots. Missing channels SHALL retain the underlying layer or rest pose. Only the base SHALL supply extracted translation and yaw.

#### Scenario: Run and strike

- **WHEN** an actor blends from walk to run and an upper-body swing and additive recoil overlap the transition
- **THEN** the legs follow the gait, the selected joints combine all active contributions in stable order, and each completed layer releases its influence without a pose jump

#### Scenario: Competing playback owners

- **WHEN** a placement assigns both direct playback and a controller to write the same model pose
- **THEN** the error identifies the entity and the two owners before advancing either path

#### Scenario: Run through a reload

- **WHEN** one full-body actor runs, aims on a weighted upper-body layer, interrupts reload with a reaction and adds recoil
- **THEN** the legs retain gait phase, the masked shoulder is blended once, missing channels preserve lower contributions and only base motion reaches the movement controller

#### Scenario: Synchronize and inspect

- **WHEN** a layer follows an earlier phase, a second advances independently at zero weight and the caller triggers a transition then reads both statuses
- **THEN** the first tracks normalized phase, the second advances its own clock without pose influence and each reports its state, phase, weight, transition progress and binding generation
