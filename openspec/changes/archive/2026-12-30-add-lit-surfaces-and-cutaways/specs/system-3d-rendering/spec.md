# Spec Delta — B3–B4 · REQ-001, REQ-002, PAIN-006, PERF-005

## ADDED Requirements

### Requirement: Receiver-filtered spatial decals

Projected decals SHALL apply within a bounded local negative-Z box using the visible receiver's depth, layer, receiver mask and facing threshold. They SHALL observe authored order with stable identity ties. Lighting and normal contributions SHALL survive the selected path or require an explicit authored alternative. Depth bias SHALL preserve world coordinates.

#### Scenario: Footprints across an outpost

- **WHEN** ten ordered decals overlap slopes, a masked wall and open sky over a 130 metre depth range
- **THEN** the visible eligible ground carries the ordered result, the wall back and sky stay clean and changing bias leaves the reconstructed footprint position fixed

#### Scenario: Missing receiver support

- **WHEN** a target can only overlay color for a decal requiring a normal change
- **THEN** preparation selects the named acceptable alternative or identifies the decal and missing capability before drawing

### Requirement: Per-view cutaway coverage

Each view SHALL accept one set of independent foci and cut only marked groups between their assigned focus and the camera within the requested screen radius. Each focus SHALL have a nonzero 32-bit group mask. Each group SHALL belong to at most one focus. Hard clipping, stable dithering and stencil coverage SHALL agree across depth, color and displayed picking. Shadows SHALL follow the declared keep or match policy. Loss of a valid focus SHALL restore intact coverage.

#### Scenario: Look through different parts of one roof

- **WHEN** two seats orbit a marked roof from four headings with different foci and an unmarked low wall in front
- **THEN** each seat sees and picks through its own opening, surviving fragments still occlude, the wall stays intact and the held portrait keeps its published coverage
- **AND** keep casts the intact roof shadow and match casts the cut silhouette

#### Scenario: Remove the focus

- **WHEN** a focus moves behind the eye or disappears during a fade, then the camera has no marked occluder
- **THEN** the surface returns to full coverage and a clear view adds neither another camera nor a color capture

#### Scenario: Independent openings in one view

- **WHEN** a view submits roof, foliage and foreground groups with different positions, radii and fade durations, then reorders them and loses one focus
- **THEN** surviving groups keep their own coverage and fade progress, the missing group closes, and clearing the set restores every surface

#### Scenario: Ambiguous group assignment

- **WHEN** two foci request a common group or one surface spans two focus masks
- **THEN** the renderer identifies the view and conflicting groups before drawing, even if a focus cannot be projected

#### Scenario: Reject an invalid focus set

- **WHEN** a submission includes a zero, fractional, nonfinite or out-of-range mask
- **THEN** the renderer reports the view and invalid value and preserves the previous set and its fade progress
- **AND** signed and unsigned representations of the same 32 bits select the same groups

#### Scenario: Require stencil

- **WHEN** an authored stencil cutaway runs on a target without stencil
- **THEN** only a declared dither alternative may replace it, otherwise preparation reports the view, group and unavailable feature

## MODIFIED Requirements

### Requirement: Surface and lighting controls

Authors SHALL have unlit and metallic-roughness surfaces, base color and texture, masked and blended alpha, normal and emissive maps, clearcoat, ambient, directional, point and spot lights, image-based lighting and directional shadows. Cameras SHALL select environment, exposure and tone mapping. Layer and quality control lighting and shadows per view. A sparse instance override SHALL affect only selected fields and slots, inheriting all other source data.

#### Scenario: Repeated model under moving lights

- **WHEN** two instances share a model, an author overrides one material slot and moves a light across them
- **THEN** only the selected instance changes material, lit faces respond to the light and an unlit reference retains its color

#### Scenario: Shadow budget and layer isolation

- **WHEN** a caster and receiver share a view with a shadow-casting light and a second view excludes the light
- **THEN** the first view shows the caster's shadow, the second receives neither its light nor its shadow and disabling shadows removes shadow work from both

#### Scenario: Environment and view exposure

- **WHEN** cameras with different exposures show a glossy coated object beside a matte object and the environment changes
- **THEN** highlights and reflections follow the new environment and each camera's exposure, while the HUD and unrelated cameras keep their own appearance

#### Scenario: Highlight one textured actor

- **WHEN** a game tints one glTF instance and fades another with an explicitly blended slot, then changes the first override
- **THEN** only selected fields change, textures, UVs, skinning, normals and emission survive and an unknown slot reports the actor and field

#### Scenario: Light a procedural surface

- **WHEN** a light moves across a textured surface with emission off and UVs repeated on one axis and mirrored on the other
- **THEN** the shadow darkens the patterned ground, the atlas matches an isolated image at mip boundaries and another instance retains its own sampler
