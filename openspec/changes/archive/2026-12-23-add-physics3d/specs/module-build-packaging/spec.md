# Spec Delta

## ADDED Requirements

### Requirement: Optional spatial physics builds

A project SHALL select 3D physics independently of its display backend. Only targets using the service SHALL acquire its solver code, WASM, simulation storage and step work. The active solver binary and authored collision geometry SHALL participate in the build and replay identity of those targets.

#### Scenario: Independent target selections

- **WHEN** a project builds a planar game, a spatial viewer, a physics-only headless simulation and a rendered physics game
- **THEN** only the last two use the solver, the simulation can run without model decoders or a GPU, and the rendered game draws solved poses through its selected renderer

#### Scenario: Changed solver with the same file name

- **WHEN** the active solver binary changes between a frozen build and a later build
- **THEN** the first build uses the bytes it identified, the later build has distinct compatibility evidence and the two cannot silently share a running physics session

### Requirement: Local subpackages for imported WebAssembly

A mini-game project SHALL be able to assign exact logical keys of imported WASM to named local subpackages. The build SHALL publish each used module once, preserve the host's file naming and compression rules and report actual main, per-package and total bytes. Unassigned imports SHALL follow the existing main-package path.

#### Scenario: Physics is the only file in a subpackage

- **WHEN** WeChat and Douyin games assign their active 3D solver to a dedicated local package
- **THEN** each package has a valid host entry, its own solver file and the matching manifest root, with no embedded binary or duplicate main-package copy
- **AND** package reports charge the binary to that package, charge the binding code where bundled and apply the main limit for a game with local subpackages

#### Scenario: Placement errors

- **WHEN** a selected target assigns an absent import, assigns one key twice, collides with another package, requests a remote WASM placement or exceeds an applicable hard limit
- **THEN** the build reports the target and offending assignment or byte totals before replacing earlier output

#### Scenario: Other build targets

- **WHEN** a project with mini-game placement rules is inspected, served, played headlessly or packaged for the web, desktop or a server
- **THEN** each selected target resolves the same solver content through its own loader without a mini-game package dependency

### Requirement: Load a packaged module on first use

The runtime SHALL await an explicitly assigned module's local package before instantiation, even when the service starts before scene entry. Concurrent requests SHALL share one download and one startup progress item per package. The host package loader SHALL own automatic retries. Startup SHALL preserve recoverable download errors and distinguish permanent module errors. Ordinary scene, code and asset packages SHALL retain their own activation rules.

#### Scenario: Cold start before scene selection completes

- **WHEN** a physics layer requests its module during startup and two consumers wait on the same package
- **THEN** the host loads that package once, instantiates from the published local path after success, and starts the first physics step only when the service is ready
- **AND** an unrelated package remains gated

#### Scenario: Interrupted or failed start

- **WHEN** the first host download fails transiently, one consumer cancels and the second host attempt succeeds
- **THEN** the host receives exactly two calls for the shared progress item, the cancelled consumer creates no live simulation and the surviving consumer starts once
- **AND** a later start can reacquire a package whose previous retry window was exhausted

#### Scenario: A permanent module error

- **WHEN** the host successfully loads a package containing a corrupt solver module
- **THEN** startup reports the target, logical key and package after one instantiation attempt and ends without retrying the download or advancing the game
