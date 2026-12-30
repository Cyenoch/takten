# Measure real 2D gameplay across hosts

## Why

The synthetic load suite isolates individual costs. Teams also need reproducible evidence from startup through a crowded fight, a room transition and repeated rounds.

## What Changes

- Compare fixed gameplay recordings using frame distributions, simulation and rendering costs, memory lifetimes and first-use stalls.
- Qualify each shipped host against a pinned workload and device budget with separate build, simulated and physical evidence.

## Capabilities

### Modified Capabilities

- `module-playtest-replay` — Compare fixed gameplay recordings using frame distributions, simulation and rendering costs, memory lifetimes and first-use stalls.
- `module-build-packaging` — Qualify each shipped host against a pinned workload and device budget with separate build, simulated and physical evidence.

## Impact

P1. Playtest recordings, debug measurements, device-check, game builds and regression reports. This change can proceed independently.
