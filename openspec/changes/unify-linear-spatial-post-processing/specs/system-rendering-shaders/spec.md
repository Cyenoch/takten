# Spec Delta — B1–B2 · REQ-004, REQ-005, BUG-001, BUG-002, BUG-004, BUG-005, PAIN-006, PERF-005, PERF-008

## ADDED Requirements

### Requirement: Linear spatial post stages

Each spatial view SHALL process premultiplied linear RGB and linear coverage at every quality tier. Scene programs SHALL precede Bloom, then one exposure and tone mapping operation, display-linear programs and one sRGB transfer. Entries within a stage SHALL sort by order, stable part and full identity. A published texture SHALL identify its encoding and alpha association. UI composition SHALL preserve its own exposure.

#### Scenario: Highlight before exposure

- **WHEN** a high-tier HDR camera draws intensities 4 and 0.85 through fog, Bloom at threshold 1 and a display hit tint
- **THEN** only the brighter patch seeds Bloom, changing scene order affects the expected intermediate and the hit tint never feeds Bloom

#### Scenario: Compare coverage across tiers

- **WHEN** two views publish asymmetric gray patches at 0.006, 0.18 and 0.85 with coverage 0, 0.25 and 1 through a held portrait under equivalent mapping
- **THEN** the oriented premultiplied result differs from the high-tier reference by at most 3/255 per RGB channel outside the dark quantization interval, transparent black stays zero and the HUD receives no extra transfer
- **AND** the report gives dark errors separately against half a linear quantization step converted to display units

#### Scenario: One inexpensive target

- **WHEN** a warmed 256 by 256 single-sample target runs one pointwise custom pass with no auxiliary reads for 600 frames
- **THEN** each refresh uses at most two full color writes excluding final screen composition, with zero framebuffer creations or deletions and zero depth copies

### Requirement: Camera post inputs and updates

Authors SHALL be able to attach independently enabled and scaled effects to a camera or its explicitly bound children. Color, depth and world position SHALL refer to that view's completed input and actual projection. Parameter commits SHALL publish a coherent set in the same frame. A retired binding SHALL reject further writes.

#### Scenario: Reproject a roof

- **WHEN** orthographic and perspective cameras draw offset split views at DPR 1 and 2 with scaled post stages
- **THEN** reconstructed roof positions project within half a target pixel of their samples and clear depth or degenerate homogeneous positions return invalid
- **AND** removing the last depth reader removes the associated copy

#### Scenario: Change two independent passes

- **WHEN** two children share a shader, one commits new values, an idle commit follows and the first binding is then released or invalidated by replacement or restore
- **THEN** only the selected pass changes together on that frame, the idle commit uploads nothing and a stale write reports the owner and binding

### Requirement: Independent spatial resolution and samples

A camera SHALL support fixed or adaptive world resolution under DPR and pixel limits, independent pass scales and physical named-target sizes. Sampling SHALL use a supported 1, 2 or 4 samples within budget. Reports SHALL identify actual dimensions, sample count, resolves, costs and downgrade reasons. Logical projection, pointer coordinates and UI density SHALL be independent of world scaling.

#### Scenario: High density and adaptation

- **WHEN** a high-tier canvas requests 5412 by 3044 pixels, has one timing spike, then sustains load above its adaptive threshold
- **THEN** world pixels stay at or below 4.2 million, the spike alone causes no scale change, sustained load lowers scale and the same UI text bounds and pointer still align with the ray

#### Scenario: Resolve before reading

- **WHEN** a 4-sample named target feeds two readers, including a depth effect, on a device with limited resolve support
- **THEN** the report gives the selected sample count and depth route, resolves multisampled color once before its first sample and preserves the fixed dimensions, clear alpha and update cadence
