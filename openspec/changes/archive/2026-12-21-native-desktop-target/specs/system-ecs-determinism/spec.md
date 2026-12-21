# Spec Delta

## ADDED Requirements

### Requirement: AOT determinism parity and typed-array hot paths

Engine simulation steps (including `box2d.wasm`) SHALL produce bitwise-identical state hashes across Bun JIT and Bun AOT builds for the same seed and inputs. Core ECS and built-in simulation hot paths that suffer measurable accessor overhead under Bun AOT SHALL read and write Arena data through direct typed-array columns (`world.columns(...)`) rather than dynamic prototype-getter cursors or per-entity closure helpers.

#### Scenario: Identical state hashes across JIT and TS-to-AOT

- **WHEN** the same seeded gameplay recording runs under Bun JIT, Bun JS-to-AOT, and Bun TS-to-AOT (with and without `--trim`) for 10,800 steps including `box2d.wasm` physics
- **THEN** every checkpoint hash and the final `world.stateHash()` match bitwise across all runs.

#### Scenario: Transform hot paths use typed-array columns without changing hashes

- **WHEN** `transform.savePrevious` and `transform.propagate` execute across hierarchical and root entities under Bun AOT
- **THEN** matrix copies and local-to-world propagation write directly through typed-array columns, reduce AOT per-step time compared to cursor-getter loops, and produce identical state hashes and interpolation poses (including `Inherit2D` entities).
