## ADDED Requirements

### Requirement: Reuse lighting pipelines when moving between local lights

For a fixed view, material, pass, shadow configuration and device, WebGPU SHALL reuse warmed lighting pipelines as the identities and counts of ordinary unshadowed point and spot lights change within the view budget, once each participating light type has rendered. Each view SHALL receive the contribution of its currently admitted lights. A local light budget SHALL apply only to local lights.

#### Scenario: Cross a lit area and return

- **WHEN** a receiver first renders under a point and a spot light, then under another point, a full set of local lights, zero lights and the original pair
- **THEN** the pixels follow the active lights, the dark view carries no residual light and the changes after the first frame create zero additional WebGPU render pipelines

#### Scenario: Mix local lighting with sky and sun lights

- **WHEN** a scene also uses more than four hemisphere lights or eight directional lights
- **THEN** the contribution of each visible hemisphere and directional light is preserved independently of the local light budget

#### Scenario: Resume cascaded shadows

- **WHEN** the camera temporarily disables a directional light's cascaded shadows and returns to the same shadow and material configuration
- **THEN** the depth maps can be released while disabled and the restored surface uses the original shading program with current shadow data
