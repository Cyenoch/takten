## ADDED Requirements

### Requirement: Automatic mini-game startup package

WeChat and Douyin builds SHALL emit a root bootstrap that installs host prerequisites, opens the configured screen and loads a local runtime package. The runtime SHALL own the game entry and its shared chunks. Each emitted script SHALL have an accurate private source map.

#### Scenario: Cold launch with lazy code

- **WHEN** the host loads the root script and completes the runtime download
- **THEN** the screen opens before the request and the game starts once after success
- **AND** later code packages reuse shared modules and errors map to the original source lines

#### Scenario: Startup download fails

- **WHEN** the host rejects the runtime load
- **THEN** the screen reports the package and failure reason and the game stays stopped

#### Scenario: Authored package occupies the default name

- **WHEN** an authored package uses the runtime name
- **THEN** the build selects a distinct local root, preserves authored loading and preload rules and charges every file exactly once in build and check reports
