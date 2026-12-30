# Spec Delta — G1–G2 · REQ-031, REQ-032, PERF-009, PAIN-008

## ADDED Requirements

### Requirement: Paint-only visibility of retained elements

The UI runtime SHALL expose `setConcealed(node, concealed)` to hide and reveal a retained element and its descendants without changing their layout. Visibility changes SHALL be reflected in rendered output and hit testing even when every ancestor is stationary.

#### Scenario: Hide and restore an isolated indicator

- **WHEN** a caller conceals and then reveals a visible indicator under two static clipped ancestors
- **THEN** the next frame after each change shows the background and then the original indicator at the same coordinates

### Requirement: Retained vector invalidation

A retained vector SHALL update dynamic sweep, paint, stroke and dash phase without rebuilding stable topology or laying out unrelated nodes. Changes to geometry or tessellation error bounds SHALL invalidate the affected representation. Ancestor transforms and rounded clipping SHALL apply equally to displayed and inspected geometry. Restore SHALL resample derived placement and disposal SHALL detach bindings.

#### Scenario: Run a cooldown for 600 frames

- **WHEN** sweep, tint and dash phase change on every frame for 600 frames after preparation
- **THEN** the same vertex storage supplies each update, vector rebuild count remains zero and no unrelated layout or repeated visible-signal warning occurs

#### Scenario: Inspect a changed shape

- **WHEN** a translated polyline changes topology across a rounded clip, then the HUD restores and unmounts
- **THEN** inspection and pixels agree at the clipped edge on the change frame, restored anchors follow the selected sample and later writes produce no notifications to the retired tree

### Requirement: Dependency-aware HUD text updates

Changing fixed-width single-line text SHALL skip unrelated layout when external geometry and baseline are fixed. Changes affecting metrics, fallback, intrinsic size, wrapping, automatic parent size, clipping or ellipsis SHALL propagate to actual dependents.

#### Scenario: Count down and switch fonts

- **WHEN** 100 fixed-size counters change digits, then one switches to a taller fallback and another becomes ellipsized
- **THEN** ordinary ticks repaint without unrelated layout, while affected measurements, baselines and clipping update on the first dependent frame
