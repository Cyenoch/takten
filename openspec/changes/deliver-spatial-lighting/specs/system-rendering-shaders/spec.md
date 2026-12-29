## ADDED Requirements

### Requirement: Spatial lighting resources across devices

WebGL2, WebGPU and native wgpu SHALL shade the same authored lighting inputs in linear space within published device and quality limits. A renderer SHALL keep light lists, shadow coverage and probe samples scoped to the receiving view, targets and device. Runtime toggles SHALL avoid recompiling physical materials when the shader layout stays fixed. Allocations and uploads SHALL be measurable and released with their owner.

#### Scenario: Swapping differently sized views

- **WHEN** two cameras with different layers, projection, viewport rectangles and targets alternate, and their order changes on the next frame
- **THEN** each retains the same direct and indirect result as an isolated capture, for conventional or reversed depth, and no previous-view data remains after retirement

#### Scenario: Dense lamps on a small device

- **WHEN** a view contains more lights than a single mask word and integrates local shadows, decals, environment and material maps
- **THEN** supported layouts stay within hardware limits, all admitted lights are evaluated in the relevant regions and unavailable capabilities have explicit diagnostics

#### Scenario: Static and dynamic depth overlap

- **WHEN** a static edge and moving geometry cover complementary parts of a filter footprint
- **THEN** each shadow tap uses the nearest valid occluder before filtering and samples stay within the correct light face
