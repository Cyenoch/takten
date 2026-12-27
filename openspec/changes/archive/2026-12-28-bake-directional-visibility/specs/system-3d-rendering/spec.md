## ADDED Requirements

### Requirement: Persistent directional occlusion from a baked depth field

A directional light MAY declare a baked shadow texture for fixed geometry. A visible receiving surface SHALL use the field outside the live shadow budget. The transition SHALL blend the two visibility estimates without applying the same blocker twice. Other lights and emission SHALL keep their own intensities.

#### Scenario: A roof remains visible across the shadow range

- **WHEN** a camera approaches a room shaded by a roof and lit through a real opening
- **THEN** the roof blocks its sun beyond the real-time range and a clear opening admits light
- **AND** moving through the fade retains occlusion and allows nearby moving shadows

#### Scenario: Independent views and targets

- **WHEN** one view disables shadows or a surface opts out of receiving them
- **THEN** its direct light stays unoccluded and other views retain their own shadow settings
- **AND** a project without a field spends no additional texture unit in its Web materials

#### Scenario: Sparse pages

- **WHEN** the projected sample lies outside the field or on an empty page
- **THEN** its baked visibility is one and subsequent frames reuse the resident array
