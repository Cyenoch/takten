# Spec Delta

## ADDED Requirements

### Requirement: Comparable 2D production traces

A run SHALL identify game and content revision, seed, host, device, graphics and physics configuration, input recording and workload boundaries. Reports SHALL pair per-phase counts and P50, P95 and P99 durations with frame, simulation, correction, submission, upload, memory and available GPU evidence.

#### Scenario: Repeat a crowded match

- **WHEN** five warmed runs of at least 600 rendered frames each follow a fixed battle, room transition and restart, with cold startup captured separately
- **THEN** the report retains the raw samples, first playable input and response, first-use costs, draw breaks, memory peak and comparable distributions by phase and marks missing GPU measurements unavailable

#### Scenario: Detect drift through correction

- **WHEN** compatible JavaScript runtimes run identical Box2D contact, moving platform and network inputs with 0, 1 and 10 steps of correction
- **THEN** each confirmed step has matching simulation and event evidence or the first divergent step, runtime and affected identity are reported with rerunnable inputs
