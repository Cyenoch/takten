# Spec Delta

## ADDED Requirements

### Requirement: Physical resource attribution per view

Render diagnostics SHALL relate each pass to its view, device generation, physical extent, contributing content, draws, instances, triangles, copies, resolves and estimated bytes. Optional lifetime tracing SHALL distinguish creation, retirement, release and loss, identify the owner and distinguish live readers from idle resources. Shared storage SHALL count once.

#### Scenario: A shared attachment churns

- **WHEN** two cameras and a UI group sample one allocation during a 600-frame capture and a temporary attachment is recreated each frame
- **THEN** the report attributes each submission to its view and pass, charges the shared bytes once and identifies the temporary allocation site and equal creation and release totals

#### Scenario: A reader survives the producing pass

- **WHEN** a controlled reader holds a retired texture across scene exit and releases it before the end of 50 open and close cycles
- **THEN** the trace identifies the outstanding reader until release and reconciles created, released, lost and surviving resources with the measured baseline

### Requirement: Asynchronous graphics timing evidence

A GPU measurement SHALL identify the frame and generation that issued it. Unsupported, disjoint, interrupted or expired measurements SHALL expose the reason for missing evidence. Disabled diagnostics SHALL add no readback, timer queries or per-object allocation.

#### Scenario: Results arrive out of order

- **WHEN** a later frame's timer completes first, another interval is disjoint and a device reset invalidates a pending read
- **THEN** the completed time belongs to its issuing frame, unavailable samples have separate reasons and the next generation inherits no prior timing
- **AND** disabling collection leaves the same displayed pixels and stops diagnostic GPU work

#### Scenario: WebGPU render passes overlap

- **WHEN** a logical pass covers 0–5 ms and 6–8 ms across overlapping native render passes, and another covers 3–5 ms and 7–10 ms
- **THEN** their measured times are 7 ms and 5 ms, and the frame sample and summary both report 9 ms
- **AND** encoding order does not affect the result, each overlapping interval contributes once per measurement, and the 5–6 ms gap contributes nothing
