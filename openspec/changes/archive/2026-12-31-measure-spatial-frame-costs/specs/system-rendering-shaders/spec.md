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

#### Scenario: A viewport changes size on every frame

- **WHEN** a high-density canvas or a single camera rectangle within a fixed canvas changes extent or pixel ratio while rendering full-screen effects
- **THEN** the compositor releases idle attachments from superseded sizes by the end of the resized frame, preserves active views, borrowed surfaces and pending warmup targets, and reports the same resident storage when diagnostics start late

#### Scenario: An extension leaves the resolved spatial image unchanged

- **WHEN** post-processing samples resolved spatial color and an extension records no work, a culled pass or a pass touching only the final output
- **THEN** the live graph samples the producer's image at its actual extent with no extra color attachment or resolve
- **AND** a live extension drawing into scene color receives a writable target at the output extent and configured sample count

#### Scenario: Only another camera needs the normal map

- **WHEN** cameras on a shared layer cover disjoint sprite groups and only one group has a visible normal map
- **THEN** each refreshed view submits its own visible sprites and only the view with a visible normal map allocates a normal pass
- **AND** holding that view adds no sprite submissions or normal pass to the other views

#### Scenario: A spatial output reuses a previous picture

- **WHEN** all visible spatial outputs reuse published pictures between scheduled refreshes
- **THEN** no new geometry is submitted and the renderer can release transient draw attachments while preserving the published images and their picking data
- **AND** a periodic view retains the detail requests of its still-visible models until its next refresh, invalidation or removal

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

### Requirement: Locate costly spatial submissions

On request, a captured view SHALL identify its largest submitted groups by draw count and uploaded bytes, with their originating content where known. A group shared by several instances SHALL report the submitted work once. GPU durations SHALL retain the scope at which they were measured.

#### Scenario: A shared model appears costly

- **WHEN** two cameras see different numbers of instances of one model, one batch falls back to individual draws and the second camera later reuses its prior output
- **THEN** the capture identifies the submitting view, relevant model or group, instance count, draw count, uploads and available fallback reason
- **AND** the held output contributes no new model submissions and a pass timer supplies no inferred per-instance times
