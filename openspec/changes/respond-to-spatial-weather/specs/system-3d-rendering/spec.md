# Spatial weather

## ADDED Requirements

### Requirement: Shared weather and accumulated cover

A spatial weather sample SHALL expose world wind direction, speed, gust and elapsed time, rain and snow intensities, wetness and settled snow. Wetness and snow SHALL evolve with elapsed weather time, independent of display rate. Dry weather SHALL reduce residual moisture and thawing SHALL release moisture from snow. Replaying the same weather history SHALL reproduce the same cover.

#### Scenario: A front passes during a wait

- **WHEN** a rainy interval followed by a dry interval runs once in fixed steps and once by advancing directly to each weather boundary
- **THEN** rain stops before the ground dries, the exposed ground dries progressively and both runs reach the same cover

#### Scenario: Pause and restore a storm

- **WHEN** a saved winter storm is paused, warmed until the snow melts, then restored
- **THEN** the restored wind, precipitation and snow agree with the saved sample and the pause advances none of them

### Requirement: Exposed precipitation and drainage

Spatial rain and snow SHALL use physical building coverage and the highest surface at their landing points. View cutaways SHALL preserve physical shelter and keep exterior marks from projecting into the revealed room. Exposed roof edges SHALL shed drops during rain. Presentation work SHALL be bounded and release its bindings with the scene.

#### Scenario: Stand under a cutaway next to an open terrace

- **WHEN** the camera hides the ceiling above a room adjoining an open balcony or roof terrace
- **THEN** the room stays dry, rain and snow land on the exposed upper surface and rain drains at exposed edges

#### Scenario: Open a courtyard and restore a different roof

- **WHEN** a courtyard is roofed, its overhead slab is destroyed and a different saved structure with the same edit count is restored
- **THEN** precipitation enters only through the currently open area and no stale occluder or drip survives restoration

#### Scenario: Walk over a bridge

- **WHEN** rain crosses a bridge and adjacent open water and the camera moves
- **THEN** bridge impacts stay on the deck, water impacts reach the wave source and existing impacts remain anchored in world space

### Requirement: Contact response on exposed surfaces

Weather response SHALL account for surface normal, relief, material absorption and shelter. Snow SHALL settle on exposed upward faces. Saturated low spots SHALL collect more water than drained surfaces. Contacts in pooled water SHALL raise splashes and contacts in snow SHALL leave oriented, fading footprints on the contacted support.

#### Scenario: Walk from a hollow into a house

- **WHEN** an actor steps in a saturated hollow, on a drained slope and under an intact roof
- **THEN** the hollow splashes, the slope drains and the sheltered floor has no precipitation response

#### Scenario: Retrace steps in snow

- **WHEN** an actor crosses exposed snow, enters a covered floor and restores an earlier step
- **THEN** prints follow the contacting feet on the snowy surface, the covered floor receives none and the restored view contains no future tracks
