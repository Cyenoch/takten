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

### Requirement: Per-seat displayed spatial pointer

An action set SHALL optionally capture a ray or plane intersection from the seat's last published canvas view after UI routing. The last eligible overlapping view SHALL win with inclusive left and top and exclusive right and bottom edges. The record SHALL distinguish absent, noView, outside, miss, ray and point. Named targets and captured contacts SHALL never become implicit world input.

#### Scenario: Aim through a split inset

- **WHEN** two seats project a visible point and sample the same plane with perspective and orthographic cameras through overlaps, shared edges, DPR changes and UI scaling
- **THEN** each winning spatial view recovers the point within 1 mm at ordinary 100 metre scale, orthographic origins shift and perspective directions diverge
- **AND** a winning planar inset supplies only the enabled planar conversion and cannot expose a spatial camera underneath

#### Scenario: Clear an unusable sample

- **WHEN** the pointer is captured or cancelled, arrives before first display, leaves every eligible viewport, or its plane is parallel, behind or beyond the clip interval
- **THEN** the next record is respectively absent, noView, outside or miss with zero payload, and typed reads report failure without returning a stale hit

### Requirement: Versioned spatial pointer blocks

Enabling spatial input SHALL append a four-byte-aligned little-endian v5 field per seat after any planar point. The signature SHALL identify mode and canonical plane. The field SHALL contain a tag, three zero bytes and either eight ray floats or three point floats. Disabled action sets SHALL keep their v4 signature, stride and history cost.

#### Scenario: Inspect both layouts

- **WHEN** the same actions are built with no spatial pointer, a ray and a plane, both with and without a planar point
- **THEN** the per-seat increase is respectively 0, 36 and 16 bytes, and seat extraction and reassembly reproduce the recorded bytes exactly

#### Scenario: Reject malformed input

- **WHEN** an injected or remote block has a wrong stride, signature, mode tag, padding, nonzero invalid payload, nonfinite value, reversed distances or squared direction length error above 0.0001
- **THEN** validation rejects it before publishing any seat or advancing gameplay and valid writers canonicalize negative zero

### Requirement: Interrupted multi-touch across host changes

A layout or lifecycle interruption SHALL preserve or explicitly cancel each active contact under its original owner. Resume and device switches SHALL keep menu and gameplay input isolated.

#### Scenario: Suspend during two gestures

- **WHEN** one finger steers, another presses a modal action and the host backgrounds before release
- **THEN** held movement clears, late releases trigger no action, audio resumes once when permitted and the next deliberate input reaches only the focused owner

#### Scenario: Release without an intervening move

- **WHEN** a touch or mouse press ends outside the target's drag tolerance without a move event
- **THEN** the control releases the held input exactly once and skips activation

### Requirement: Non-consuming local action preview

After UI routing, a local seat SHALL expose its pending mapped actions for display, including button edges, analog triggers, sticks and touch releases. Repeated previews SHALL preserve pending edges, step history and recorded bytes. The next eligible fixed sample SHALL consume each pending edge once and associate it with any matching preview.

#### Scenario: Tap between steps

- **WHEN** a press and release occur between steps, two frames preview them, and a later frame runs two steps
- **THEN** both previews identify the same pending tap, the first eligible sample contains both edges exactly once and the other sample reports no repeated tap
- **AND** step bytes, layout signature and history match a run without preview

#### Scenario: Route analog and spatial actions

- **WHEN** a player crosses a trigger threshold, moves a stick and releases a touch over a published spatial view while another seat has a captured contact
- **THEN** preview and sample use the same bindings, dead zones and routed release, the captured action stays absent and only the eligible seat can start feedback

#### Scenario: Suppress and rearm

- **WHEN** a menu takes focus, the host cancels a gesture, a controller disconnects or the app resumes after being hidden with a held trigger
- **THEN** pending gameplay previews cancel, suppressed commands are neutral and no held action fires on return before release or recentering
- **AND** a fresh action after rearming reaches the next eligible sample

#### Scenario: Catch up after a slow frame

- **WHEN** the game owes several older steps when a fresh device edge becomes available
- **THEN** older steps retain their earlier intent, the eligible step receives the edge once and a scrub or replay reads only recorded input
