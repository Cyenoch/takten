# Spec Delta — F2 · REQ-028, PAIN-002

## ADDED Requirements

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
