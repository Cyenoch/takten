# Proposal

## Why

Rain, snow, leaves and surface contacts need one account of wind, accumulated water, snow and physical shelter. Inferring these from visible geometry lets precipitation enter a room during a camera cutaway and leaves impacts on removed floors after a restore.

## What Changes

- Share a world-space wind sample, precipitation intensities and persistent cover between surfaces, plants, water, impacts and spatial particles.
- Accumulate moisture, dry exposed surfaces, melt snow and identify shallow pools from local relief and material absorption.
- Place seeded rain and snow against the highest physical receiver, clip occluded views, drain roof edges, splash in puddles and leave oriented tracks on snow.
- Migrate the consuming game to its authoritative building and support queries, fixed-step weather history and existing particle outputs. Retire local roof lists, water levels and per-camera estimates of surface state.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `system-3d-rendering` gains spatial weather sampling, sheltered precipitation and surface contact responses.

## Impact

`@takten/graphics3d` supplies the shared data, sampling and bounded presentation work. The game supplies climate, elapsed time, material properties and art. The building and support changes own geometry and query invalidation. The surface weather and water changes consume the resulting coverage for shading and wave response. Existing spatial particle bindings retain responsibility for drawing, resource release and view ordering.
