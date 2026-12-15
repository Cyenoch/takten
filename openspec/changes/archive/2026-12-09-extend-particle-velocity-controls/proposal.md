# Particle velocity controls

## Why

A particle recipe needs proportional drag across varying launch speeds. A burst also needs to shape its launch independently on each axis.

## What Changes

- Let an effect opt into exponential damping using the existing damping value, range or curve.
- Let a presentation burst scale the X and Y components of launch velocity independently.

## Capabilities

### Modified Capabilities

- `system-rendering-shaders` gains particle damping modes and per-burst axis scaling.

## Impact

`@takten/particles` extends effect definitions and burst options. The particle editor can author either damping mode.
