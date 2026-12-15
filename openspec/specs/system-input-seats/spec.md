# Input & Seat/Gamepad Management

## Purpose

`@takten/platform` emits raw host input and lifecycle events. `@takten/input` owns bindings, action values and the per-step input format. UI routes input by view and focus. Simulation and networking consume the finalized seat inputs.

## Requirements

### Requirement: Device events and rebinding

The system SHALL normalize keyboard, pointer, wheel, touch and gamepad input, including multiple wheel increments and additional buttons and preserve press and release edges between steps and clear held input on focus loss or disconnect. Consume captured UI events before gameplay mapping.

The system SHALL support action rebinding and touch gestures with explicit ownership. A gesture that is canceled by the host clears its captured state.

#### Scenario: Device events and rebinding

- **WHEN** a test will dispatch 100 short taps across fixed-step boundaries and verify all edges
- **THEN** Deliver three wheel increments in one step, and confirm a focused scrolling view consumes its own wheel input. Losing focus clears holds.

### Requirement: Deterministic per-seat records and inspection

Sample one deterministic action record per seat per step using stable action order, dead zones, quantization and axis conventions. The system SHALL record action bytes for replay and keep device identity, viewport and user layout preferences outside simulation.

The system SHALL expose read-only raw events, chosen binding and action history to developer tools.

#### Scenario: Deterministic per-seat records and inspection

- **WHEN** a test will test portrait and notched landscape layouts with multiple simultaneous contacts
- **THEN** A slide changes actions on the same step. Replaying the resulting action bytes at a different resolution yields equal hashes.

### Requirement: Seat assignment and feedback

The system SHALL assign local seats explicitly, preserve reassignment and reconnection semantics, and keep local devices independent and route rumble and prompts to the owning seat and deduplicate haptics after rollback.

#### Scenario: Seat assignment and feedback

- **WHEN** a test will join two local seats with different devices, unplug one controller, then reconnect
- **THEN** Inputs, focus and rumble stay with the intended seat. Rolling back a damage event adds no second pulse.

### Requirement: Touch control placement and ownership

The system SHALL place touch controls within safe regions, respecting host overlays and edge gestures and support drag or resize preferences with defaults and reset, contact capture and same-step release and activation during a slide between controls.

#### Scenario: Touch control placement and ownership

- **WHEN** a test will test portrait and notched landscape layouts with multiple simultaneous contacts
- **THEN** A slide changes actions on the same step. Replaying the resulting action bytes at a different resolution yields equal hashes.

### Requirement: Button edges between frames

The system SHALL tell presentation code whether a button action is down, went down or went up since the frame before, also while no simulation step runs. These edges SHALL NOT change what steps read or what is recorded.

#### Scenario: A held game hears a button

- **WHEN** the game holds its time and a gamepad button bound to an action is pressed for two frames and released
- **THEN** the action went down in the first frame only, is down in both, went up in the frame after, and no step has run
