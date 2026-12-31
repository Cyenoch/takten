## ADDED Requirements

### Requirement: Target-Aware Model Compression and Geometry Budget Auditing

The build pipeline MUST apply target-appropriate model compression defaults (quantization and `EXT_meshopt_compression`) and report compressed transfer size alongside decoded GPU vertex/index bytes during target budget audits.

#### Scenario: Mini-game build audits compressed model payload against package limits

- **WHEN** `takten build` packages a project targeting Web, WeChat Mini Game, or Douyin Mini Game
- **THEN** build artifacts include Meshopt-compressed binary buffers when enabled, and target budget diagnostics attribute both compressed package bytes and unpacked runtime geometry bytes per model
