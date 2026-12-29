## ADDED Requirements

### Requirement: Per-view exterior distance and composition

WebGL2, WebGPU and native views SHALL preserve pixel-accurate nearest surface locations and selection identity through the outline distance transform. Sampling SHALL stay within each view and respect standard and reversed depth. The result SHALL blend with premultiplied output after tone mapping and before camera display effects and the HUD. The pass SHALL share the view's depth and pose work and avoid CPU readback.

#### Scenario: HiDPI and split views

- **WHEN** two adjacent views draw a twelve-pixel outline at coordinates above 256 and at the viewport boundary
- **THEN** the line has a smooth one-pixel outer falloff and rounded corners, stays inside each picture and reaches its full width on straight edges on both Web renderers
- **AND** a transparent portrait composited on light and dark backgrounds retains the authored color and coverage

#### Scenario: Release and restore

- **WHEN** an active view changes size, a second target holds a previously outlined image, and the renderer is recreated
- **THEN** each refreshed view reflects its current selection and dimensions, and the held picture retains its previous display until invalidated or refreshed
- **AND** the physical resource report includes the live selection targets and releases them when their owners retire

#### Scenario: No visible candidates

- **WHEN** a view draws with no eligible selected geometry
- **THEN** it incurs no selection draws, distance-transform passes or selection target allocation
