## ADDED Requirements

### Requirement: Bake large fixed surfaces at authored resolution

A build SHALL support a two-kilometre square with a 500 by 500 cell fixed heightfield and distributed collision geometry at half-metre navigation resolution. It SHALL bound local raster work and overall input and output costs, retain the authored clearance and return a scene-qualified issue for unsupported inputs. The generated map SHALL preserve geometry identity, polygon references, costs and crossing attachments when opened on each participating target.

#### Scenario: Hillside settlement

- **WHEN** a large terrain includes walkable slopes, static tree trunks and open buildings across the map
- **THEN** a bake retains the requested cell sizes and a rebuild with the same resolved occurrences in a different enumeration order delivers identical bytes and identity

#### Scenario: More than 131,072 polygons spread across small tiles

- **WHEN** authored settlements raise the aggregate count above 131,072 and every tile remains within its local capacity
- **THEN** a graph of up to 262,144 ground polygons that meets the source, raster and 16 MiB delivery limits can be baked and reopened with every default and custom polygon area and flag preserved

#### Scenario: Transition between a slope and level ground

- **WHEN** a heightfield flattens beside a sloping path and the detail sampler has accepted the height error on its boundary triangles
- **THEN** the compiled surface retains those sampled heights along the path and a foot on the level segment projects within the requested interaction tolerance

#### Scenario: Walk over a change in grade inside a polygon

- **WHEN** a half-metre navigation grid covers a continuous walkable slope that becomes level along the diagonal of a four-metre terrain cell
- **THEN** the solved ground position through the change in grade remains locatable with the normal walking tolerance and the route can cross the bend at the authored speed without restarting
- **AND** additional height samples belong to the same walkable surface and cannot connect isolated decks, create a new portal or lower the required clearance

#### Scenario: An interior sample changes the diagonal across a landing

- **WHEN** the height sampler adds a point on a walkable incline that changes which vertices span an adjacent flat path
- **THEN** a character on that path remains locatable within the walking tolerance across the new diagonal
- **AND** the extra samples respect the local vertex budget and preserve existing contours, floors and clearance

#### Scenario: Walking along a change of grade at a polygon edge

- **WHEN** a walkable slope ends on a diagonal offset from the centre of the heightfield, crossing the outline of a generated polygon
- **THEN** a walker on the level side can project its solved position through the corner and reach the opposite end at the normal walking tolerance
- **AND** the detail samples stay within the per-tile polygon and encoded map limits

#### Scenario: Overlapping levels joined by stairs

- **WHEN** two floors over the same ground are connected by stairs elsewhere in the building and share a region
- **THEN** the compiled heights under each walkable floor match its own support and a local projection with the normal vertical tolerance finds both levels independently

#### Scenario: Stricter ledges on selected solid surfaces

- **WHEN** a selected collider also belongs to a recipe's ledge mask
- **THEN** its walkable spans and the directly traversable neighbours along their edges must satisfy the normal clearance checks and the tighter ledge test at the authored grid resolution, including across tile boundaries
- **AND** a sufficiently broad upper surface remains locatable and walkable while stairs on ordinary layers keep the profile's step allowance

#### Scenario: Walking around an exposed corner on a raised obstacle

- **WHEN** a selected ledge has a non-traversable side with a one-cell change of direction on the navigation grid
- **THEN** a route along the lower approach keeps enough clearance to walk the corner with the intended controller
- **AND** ordinary layers, separate floors below the ledge and a broad landing on top retain their own clearance

#### Scenario: A low approach under a roof or on another marked platform

- **WHEN** an impassable marked wall stands beside a walkable lower surface and the character has headroom on that surface
- **THEN** the lower approach retains its clearance even if the wall has a roof above it or both surfaces use the ledge mask
- **AND** a deck high enough to walk under still admits the lower walk

#### Scenario: Effective membership changes in a cached bake

- **WHEN** a selected collider enters or leaves the ledge mask, or the rule changes or is removed
- **THEN** the next compiled map matches a clean bake with the new inputs and invalid masks or climb limits produce scene-qualified diagnostics even with a warm cache
- **AND** the ledge mask cannot select a collider excluded by the map's ordinary layer mask

#### Scenario: Physical padding

- **WHEN** a recipe selects a two-kilometre rectangle within a wider 2,048-metre collision heightfield
- **THEN** the build samples neighbouring geometry for clearance, preserves paths inside the rectangle and publishes no polygons outside the selected rectangle

#### Scenario: Compact terrain with dense fixed geometry

- **WHEN** the selected collision fits the source budget as sampled heightfields and explicit geometry but exceeds it as one expanded triangle mesh
- **THEN** the build preserves transformed terrain, shared edges and full sampling density and charges terrain and other triangles to the same local limits

#### Scenario: Excessive local density

- **WHEN** overlapping geometry exhausts a local work budget or the raster cannot represent the vertical range
- **THEN** the build reports the scene and limiting resource before publishing an incomplete map

#### Scenario: Reopen a delivered map

- **WHEN** a packaged scene with named costs and a one-way crossing opens in headless play or a browser build
- **THEN** the projected floors, ordered inspection rows, crossings and route costs agree with the bake and an incompatible map identity fails before use

#### Scenario: Repeated elevations across a dense valley

- **WHEN** terrain, buildings and rock formations produce many contour and detail vertices at shared elevations
- **THEN** a map reopened from the compact asset recovers each original coordinate and triangle at the authored sampling density
