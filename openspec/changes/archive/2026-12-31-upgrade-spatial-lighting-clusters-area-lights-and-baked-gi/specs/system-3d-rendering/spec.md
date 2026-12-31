## ADDED Requirements

### Requirement: Physically based rectangular area lights

On WebGL2 and WebGPU, `Light3D` SHALL support `kind: "rectArea"` with positive finite `width` and `height` in metres. Standard and physical surfaces SHALL receive cosine-weighted diffuse light and GGX specular reflections from the local −Z face. Dimensions default to one metre. A rectangular emitter SHALL use its sampled orientation, including roll, and contribute no shadow maps.

#### Scenario: Glossy and matte receivers

- **WHEN** a long rectangular panel faces a glossy and a matte receiver
- **THEN** the glossy highlight follows the panel's width and roll, greater roughness broadens the highlight and the diffuse response falls off gradually away from the panel
- **AND** turning the emitting face away removes the direct contribution

#### Scenario: Invalid rectangular light dimensions

- **WHEN** an authored or runtime dimension is non-positive or non-finite at stored precision
- **THEN** validation identifies the owning entity and the invalid field
- **AND** a corrected emitter participates in the next valid view

### Requirement: Independent per-view area light admission

A view SHALL admit at most 0, 4 or 8 rectangular emitters on low, medium or high quality, independently of local light and shadow budgets. Apply layer, intensity and oriented frustum tests before ranking by priority, projected contribution, world domain and entity. Report each admission or rejection. A native wgpu view SHALL identify panels outside its device capabilities and preserve its other lights.

#### Scenario: Mixed view at the local light limit

- **WHEN** a high quality clustered view contains eight visible panels and 256 eligible point and spot lights
- **THEN** all 264 lights remain eligible, each shadowed light contributes once and a ninth, lower priority panel is omitted

#### Scenario: Camera or tier changes

- **WHEN** a panel crosses a frustum edge or its layer is hidden in a second view
- **THEN** the first view considers the whole oriented panel and the second excludes it
- **AND** low quality omits all panels while retaining the four highest-ranked eligible local lights

#### Scenario: Native renderer receives a rectangular light

- **WHEN** native wgpu receives an active panel on a visible layer at medium or high quality
- **THEN** lighting diagnostics identify the panel as `unsupported` and the native light list contains only supported emitters
