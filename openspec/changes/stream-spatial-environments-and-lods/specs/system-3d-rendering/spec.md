# Spec Delta

## ADDED Requirements

### Requirement: View-specific geometric detail with stable instance identity

Each view SHALL choose the coarsest eligible authored mesh by physical screen error and distance with hysteresis. It SHALL report requested and displayed levels and any fallback. Only compatible occurrences at the selected level SHALL share a submission. Displayed picks SHALL use that picture's geometry, coverage and occurrence identity. Authors SHALL retain access to exact source geometry.

#### Scenario: Cross either detail threshold

- **WHEN** a perspective view retreats and approaches, then an orthographic view changes span at fixed distance, with samples oscillating inside the configured hysteresis band
- **THEN** either hard error or distance violation requests finer geometry, coarsening waits for both margins, oscillation causes no repeated switch and a change to physical pixel height affects error in the correct view alone

#### Scenario: Inspect two levels of the same occurrence

- **WHEN** a close view selects exact geometry while a distant view batches simplified copies with one incompatible slot override and a held target retains an earlier level
- **THEN** each view matches individual draws at its selected level, a pick through a silhouette difference follows the displayed mesh and both hits resolve the correct source occurrence
- **AND** exact inspection recovers the original surface, eligible copies take fewer submissions and a recycled entity cannot inherit a pending hit

#### Scenario: Maintain a placement across display passes

- **WHEN** a model survives startup, changes its range, layer, transform, attachment, surface or resource generation, and the World is restored or its slot reused
- **THEN** every camera sees the current occurrence with the same level, draw order, target dependencies and displayed picks as a fresh selection at the same sample
- **AND** an unchanged group retains its bounds while changed and removed members affect the next selection

#### Scenario: Edit placements sharing a model generation

- **WHEN** a pass fails while other members have pending column edits, then the selector is corrected and the shared model is replaced
- **THEN** the next successful pass uses every edited placement and the published generation, including occurrences that entered the view after the edit
- **AND** a layer with an offscreen edge shadow caster keeps its attachment layout as the camera moves

#### Scenario: Select different parts of a retained model

- **WHEN** cameras see different parts of repeated rigid models and a cutaway, projector, shadow pass or transform changes which parts can batch
- **THEN** each view sees the same ordered occurrences, instance transforms, fallback reasons and displayed picks as fresh selection, including offscreen parts needed by shadows
- **AND** a change to a cutaway field between views takes effect in the next selection, and an unchanged instance at the same batch offset requires no new upload

### Requirement: Continuous terrain across streamed levels

Terrain SHALL share the source height samples, axes, origin and triangle splits of the exact surface. Adjacent levels SHALL preserve continuous positions and normals at shared boundaries, including corners and delayed transitions. Authors SHALL be able to blend repeatable surface layers by normalized weights with a defined zero-weight choice.

#### Scenario: Sample a rectangular heightfield

- **WHEN** exact terrain with unequal row and column counts, an asymmetric slope and a nonplanar cell is compared with physical probes at vertices, interiors, diagonals and chunk boundaries
- **THEN** heights agree within one millimeter, orientation matches and the same visual surface also renders without a physics provider

#### Scenario: Hold back one neighbor

- **WHEN** four chunks meet, one level is delayed and another changes twice while the camera crosses their shared edge
- **THEN** color, depth, picks and shadows show continuous coverage with matching boundary shading on every refresh, and all-zero material weights select the first layer

### Requirement: Conservative interior and opening visibility

Each view SHALL reject enclosed geometry and local lights only when their contribution is excluded for that view. Visibility SHALL traverse connected openings in both directions, preserve exterior views and account for multiple paths, moving boundaries and cutaways. Ambiguous coverage SHALL retain candidates. This culling SHALL have no effect on geometric visibility notifications or simulation queries.

#### Scenario: Look inward and outward through connected zones

- **WHEN** opposite cameras look through two aligned openings, one from outside and one from inside, then change order while an opening closes
- **THEN** the visible interior, the exterior beyond it and a light reaching through the opening match uncapped rendering in each direction, and the sealed zone contributes zero hidden color draws or isolated light work

#### Scenario: Expose a second path

- **WHEN** an opening crosses the near plane, a second opening reaches the same zone through a cycle and a cutaway exposes a part outside both projected openings
- **THEN** every exposed part remains visible and selectable once, including at the zone boundary, and exhausting the traversal allowance reports conservative fallback without losing visible pixels

#### Scenario: Compare a high view with a concurrent interior view

- **WHEN** one camera rises above verified opaque enclosures while a second remains inside, a refinement is delayed and the device is restored
- **THEN** the high view submits zero enclosed color instances and isolated interior lights, the interior view retains its visible content and exterior sightlines, and both match uncapped color, depth and picks at their displayed levels before and after recovery

### Requirement: Independent shadow reach and bounded lighting

Each view SHALL select shadow casters and shadow detail independently of color visibility. Offscreen casters reaching a visible receiver SHALL remain eligible. Shadows SHALL fade over the declared distance interval and cease beyond it. Directional shadows SHALL support stable texel alignment, bias, filtering and split coverage. Hemisphere and bounded local lighting SHALL respect layers, per-view limits and effect light costs.

#### Scenario: Keep a shadow from a hidden source

- **WHEN** an offscreen caster reaches a visible surface through an opening, a second caster exceeds its color cutoff and the view crosses the shadow fade interval
- **THEN** eligible shadows agree with an uncapped caster reference under the chosen shadow levels and cutaway policy, fade monotonically to zero and incur no caster submission beyond their last contribution
- **AND** a second camera with shadows disabled incurs zero shadow work and keeps its independent color selection

#### Scenario: Reject a group beyond both reaches

- **WHEN** shadows are enabled and a bounded group lies outside the color frustum or beyond all its color cutoffs
- **THEN** the view skips the group once every caster has reached its cutoff, preserves eligible offscreen casters including those with unlimited reach and keeps color at the exact color cutoff

#### Scenario: Stabilize directional coverage

- **WHEN** a camera moves within a light-space texel, crosses a cascade overlap and then reverses with a second view using different bias and filtering
- **THEN** the snapped center stays fixed within its quantization interval, overlap samples blend without uncovered receivers and each view matches its isolated shadow output

#### Scenario: Bound local lights deterministically

- **WHEN** fifty eligible local lights including effect lights compete for four slots, two contributions tie and view order reverses
- **THEN** each view selects the same four identities as in isolation, reports its omissions and preserves the independent ground and sky colors of hemisphere lighting

### Requirement: Atmospheric horizon and sky per spatial view

A camera SHALL independently select a display sky and lighting environment. Distance, height and combined fog SHALL attenuate surfaces at their own depths in linear light before post-processing. A selected horizon fade SHALL meet the sky at the effective far plane. Fog SHALL preserve coverage, held pictures and screen overlays.

#### Scenario: Compare horizon samples

- **WHEN** two views with distinct far planes look horizontally, upward and downward through translucent layers toward the sky, including zero height falloff and a moving fog start
- **THEN** samples stay finite and match the specified optical depths, each layer fades at its own distance, and the horizon converges to its configured sky without an exposed clip edge
- **AND** changing only the display sky preserves image-based lighting, transparent clear pixels stay transparent and the overlay retains its original color
