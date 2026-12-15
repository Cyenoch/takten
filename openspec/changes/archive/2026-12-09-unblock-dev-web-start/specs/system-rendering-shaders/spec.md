## ADDED Requirements

### Requirement: Shader warmup under browser timer throttling

When the host supports message tasks, shader warmup SHALL yield to other browser work without depending on recurring timers or display frames. Development and release starts SHALL both use this warmup.

#### Scenario: Release startup with throttled timers

- **GIVEN** a web release with a shader whose parallel link is initially pending and zero-delay timers that are delayed during warmup
- **WHEN** the shader link completes and the browser can display a frame
- **THEN** the game SHALL finish warmup and dismiss the start screen after drawing without waiting for the delayed warmup timers.
