# Coordinate building spaces

## Why

A view can open a building to show an occupant while the roof still casts a shadow, keeps rain outside and muffles sound. Floors at the same horizontal position need distinct identities so that opening a stairwell, closing a door or removing a slab changes the right paths and surfaces.

## What Changes

- Expose deterministic indoor space queries over authored transforms and live building parts. Associate rooms, open terraces, storeys, spans of solid flooring, openings and stair connections with stable building identities.
- Derive sections for a selected building and storey separately from physical coverage and transmission. Support floors with holes, adjoining structures and live edits or restores.
- Add explicit shadow-only selection for spatial drawables. Preserve existing camera distance limits, shadow reach, layer masks and view-local cutaways on Web and native renderers.
- Let grid routes distinguish coincident floors and use explicit links between landings, with floor-local obstacle updates.

## Capabilities

### Modified Capabilities

- `system-3d-rendering` — Shared building spaces, physical shelter, inter-storey propagation, selective sections and independent camera and shadow visibility.
- `system-navigation-ai-procgen` — Same-coordinate floor identity and controlled transitions in grid navigation.

## Impact

`@takten/graphics3d` owns building geometry, queries and presentation policy. Both spatial render backends consume the same authored visibility setting. `@takten/navigation` owns pathfinding. Games provide asset mapping, construction rules, sound mixing choices and authoritative part and door state. Existing rooms and openings keep their unit-box transforms and face conventions.
