## ADDED Requirements

### Requirement: Preserve the visible spatial submission across passes

The renderer SHALL preserve the selected root order, visible descendants,
off-screen shadow casters and last successfully displayed pick sample when
skipping hidden roots. Preparing or drawing a view SHALL preserve the
complete scene for subsequent views and editor callbacks.

#### Scenario: Alternate views and recover from a skipped draw

- **WHEN** two cameras show disjoint content and one draw is culled or interrupted
- **THEN** the next camera draws its own complete selection and a pick observes the last successful display

#### Scenario: Draw with helpers

- **WHEN** an editor inspector attaches visible helpers
- **THEN** they appear in the displayed color pass and stay out of the prepass, screenshots and pick sample

### Requirement: Reuse WebGL2 programs across ordinary local light changes

With fixed materials, geometry, render passes, device and shadow layout, the
WebGL2 renderer SHALL reuse warmed physical lighting programs as admitted
unshadowed point and spot lights change count, identity, position or color.
It SHALL obey the same layer, intensity, range, cone and priority rules as
the other spatial views.

#### Scenario: Move through a field of local lights

- **WHEN** a view renders a pair, one light, the tier limit, zero lights and the pair again
- **THEN** every view reflects its admitted lights and the transitions after the first draw link zero extra programs

#### Scenario: Use shadowed and unshadowed lights together

- **WHEN** a local light starts casting a shadow or loses its shadow slot
- **THEN** each admitted light contributes once and only real shadow maps consume shadow samplers
