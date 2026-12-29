# Animated shores and surface weather

## ADDED Requirements

### Requirement: Animated shoreline material

An authored water surface SHALL use the completed opaque depth to vary transmission, color and contact detail at the bank. Its wave pattern SHALL follow the shared wind direction, strength and presentation time. The material SHALL replace the selected surface in a single draw per eligible primitive on WebGL2, WebGPU and native spatial views.

#### Scenario: A stream below a bridge

- **WHEN** the bed slopes below the water next to a raised deck and the wind changes
- **THEN** the bed remains visible in shallow water and gradually loses contrast in deep water, the surface responds to the wind and the deck remains in front
- **AND** support queries distinguish the deck, the water footprint and dry land at their physical elevations throughout the animation

#### Scenario: An object beside the water

- **WHEN** a visible opaque object rises from a sloping bed and a current or a gust moves across it
- **THEN** the surface uses the view's opaque color and depth for a broken reflection and a refracted bed
- **AND** foreground colors stay out of the refracted bed, unresolved rays use the incident sky and the water tint leaves incident highlights independent of the bed color

#### Scenario: Overlapping ripples at a bank

- **WHEN** raindrops and an interaction reach the same water while the camera moves
- **THEN** bounded rings expand from their contacts, fade with their ages and stay clipped to the visible water
- **AND** a held sample reproduces the same rings and a replacement scene inherits no old contacts

### Requirement: Weather on lit surfaces

An opted-in camera SHALL apply wetness, puddles and snow to lit opaque surfaces in linear light before projected marks. The response SHALL use the surface orientation, material, accumulated weather and local shelter. It SHALL preserve geometry, depth, coverage, emission and other cameras' weather.

#### Scenario: A wet dock and sheltered floor

- **WHEN** a rainstorm wets a porous bank, timber, metal and a depression next to a room whose roof is hidden for display
- **THEN** exposed materials darken and become smoother according to their response, low points hold water and the sheltered floor stays dry
- **AND** removing the roof exposes the floor and drying the scene restores its original appearance

#### Scenario: A snowy step

- **WHEN** a footprint overlaps snow on a lit floor and a wall faces sideways
- **THEN** the mark remains visible over the snow while the steep wall stays free of snow

#### Scenario: Independent views and correction

- **WHEN** two cameras alternate weather samples, the scene is restored or a surface binding is replaced
- **THEN** each refreshed view uses its current input and fresh geometry without leaking the other view's response
