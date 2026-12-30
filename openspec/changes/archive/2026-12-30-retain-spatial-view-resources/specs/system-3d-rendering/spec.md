# Spec Delta

## ADDED Requirements

### Requirement: Bounded dormant actors

An actor needed by any active view SHALL remain resident. Hidden actors SHALL stop drawing and uploading palettes while retaining private resources within declared limits. Eviction SHALL select idle, unreferenced actors deterministically and preserve their logical bindings. Destruction or replacement SHALL retire the affected identity.

#### Scenario: Hide and reveal a crowd

- **WHEN** 32 warmed actors alternate visible and hidden 100 times within budget, with one visible only in a second camera
- **THEN** no skeleton is cloned again, hidden actors submit no work and the second view keeps the correct sampled pose
- **AND** explicitly hiding the entire world on the title screen removes its spatial and shadow draws

#### Scenario: Evict and reload under pressure

- **WHEN** idle actors exceed a time, count or byte limit and one source changes while a reload is pending
- **THEN** the least recently used eligible actor retires first with full identity breaking ties, live readers retain shared assets and a late completion cannot resurrect a destroyed or replaced instance

### Requirement: Stable instance capacity and transparent order

Batches SHALL retain sufficient capacity across small count fluctuations, expose allocation and upload costs and preserve per-view ordering, shadow participation and full picking identity. A draw incompatible with the batch SHALL report the reason for separate submission.

#### Scenario: Cross a capacity boundary

- **WHEN** a warmed 64-slot plant batch alternates between 63 and 65 visible instances, including deletion and slot reuse
- **THEN** only the first increase grows storage, the report separates capacity from live instances and draws, and every pick identifies the correct current plant

#### Scenario: Interleave blended materials

- **WHEN** two cameras see 98 overlapping translucent objects with alternating materials, reflected geometry and a separately posed actor
- **THEN** each view matches individually depth-sorted reference pixels and selection, including after the camera order reverses

#### Scenario: Replay a full battle

- **WHEN** the fixed 32-unit trace runs at 1280 by 720 with unchanged visibility, shadows, events and quality
- **THEN** mean draws are at most 65 at idle, 90 in combat and 95 during cutaways, with submitted instances and triangles reported separately
