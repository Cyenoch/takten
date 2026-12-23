## ADDED Requirements

### Requirement: One locomotion owner per capsule

A character motor SHALL accept one selected world-space planar velocity intent per step, bounded acceleration and braking, fixed-step gravity, a jump request and additive one-shot displacements. It SHALL resolve these once before physics. Conflicting controllers or competing direct motion writes SHALL identify the body and writers before solving. Controller-only characters SHALL retain their existing low-level input rules.

#### Scenario: Independent contributions

- **WHEN** a motor requests 3 m/s along X at 60 Hz with unrestricted acceleration and receives two 0.1 m displacements in an unobstructed step with four subdivisions
- **THEN** the relative X displacement is 0.25 m within solver tolerance, the next step with immediate braking and no input adds zero X and each hit body receives at most one push

#### Scenario: Two locomotion sources

- **WHEN** manual control takes ownership from navigation as a pending route completes
- **THEN** only the selected intent reaches the capsule, the previous owner cannot stop the new one, and an additional direct velocity write reports a conflict before publishing motion

### Requirement: Step-based takeoff and landing

The motor SHALL expose placement, supported, rising and falling states. It SHALL retain jump intent and allow takeoff after support loss for explicitly configured numbers of eligible steps, consume each accepted jump once, stop upward velocity on a blocking ceiling and clear downward velocity on landing. Placement, teleport and paused repaints SHALL respect these lifetimes.

#### Scenario: Last eligible jump

- **WHEN** the character leaves a ledge with two steps of grace and requests a jump on the second eligible step or on the third in a separate run
- **THEN** only the first run takes off, the supporting point stops contributing on takeoff and replay across the edge produces the same result

#### Scenario: Buffered landing and a low ceiling

- **WHEN** a jump is queued just before landing, the game holds for many frames, advances one eligible step and the character then hits a ceiling
- **THEN** the request survives the hold, fires once on the first eligible grounded step, and the next vertical integration starts at zero upward speed

#### Scenario: Respawn in midair

- **WHEN** a falling actor teleports with a buffered jump, a former support and an already accepted displacement
- **THEN** placement discards old support and jump windows, applies the chosen velocity policy and retains the displacement once for the next eligible move

### Requirement: Support-relative character results

After each commit the motor SHALL report requested and achieved motion, requested and realized carry, support identity, contact constraints, relative velocity and takeoff or landing transitions. Relative travel SHALL equal achieved travel less realized carry. Results and all pending decisions SHALL survive restore and late join.

#### Scenario: Idle on a turning lift

- **WHEN** a stationary rider is carried around a pivot, clipped by a wall, transferred to another deck and restored mid-ride
- **THEN** the free and clipped ride contribute zero walking speed, the support change carries only from the next step, and the restored results and transitions agree with uninterrupted motion

#### Scenario: Support disappears

- **WHEN** a descending platform is deleted, its slot is reused and the character lands on the floor
- **THEN** the old support contributes no further carry, one landing identifies the floor and the replacement cannot inherit the prior anchor
