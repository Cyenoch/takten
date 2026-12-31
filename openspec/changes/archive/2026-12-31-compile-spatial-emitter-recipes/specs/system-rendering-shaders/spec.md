# Spec Delta — E1 · REQ-020, REQ-003, PAIN-005

## MODIFIED Requirements

### Requirement: Shared particle output and measured cost

A single set of particle attributes SHALL drive multiple compatible visual outputs. Ordinary and composed effects SHALL share tier and priority limits for live instances, batches, trails, lights, geometry, fields, captures, history, program bytes and work. Diagnostics SHALL distinguish requested, admitted, dropped and culled copies, per-view draws and triangles, limiting resources, estimates, measured timings and unavailable counters.

#### Scenario: Reduce quality under load

- **WHEN** a glowing particle stream drives quads, trails and lights in two views while impact bursts compete with ambient work
- **THEN** particle state is counted once, lighting and trail costs are reported separately, lower-priority births yield first within the shared limits and the inspector attributes each omission to its layer and limiting budget

#### Scenario: Check timing provenance

- **WHEN** a device lacks timing queries or a batch contains draws from several layers
- **THEN** the report distinguishes unavailable GPU time and shared batch cost from measured layer time, labels estimated screen coverage and reconciles draw counts with recorded backend submissions

#### Scenario: Separate copies from submissions

- **WHEN** two compatible 25-copy bursts start on a low profile with 256 instance slots and 32 batch slots, then repeat with incompatible high-triangle models
- **THEN** the compatible run admits all 50 with remaining headroom, the costly run identifies the limiting resource and affected layers, and recorded draws and triangles reconcile with actual submissions per view

#### Scenario: Share the last slots

- **WHEN** ordinary ambient and composed secondary births compete with simultaneous impact rings for the remaining capacity
- **THEN** existing reservations count once, impacts win before secondary and ambient requests, admitted ring copies span the full turn and culled instances remain distinguishable from rejected births
