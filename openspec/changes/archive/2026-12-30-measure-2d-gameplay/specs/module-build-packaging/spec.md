# Spec Delta

## ADDED Requirements

### Requirement: Host qualification for recorded 2D workloads

Release evidence SHALL separate builds, headless execution, emulators and physical runs for Web, WeChat and Douyin. Each target SHALL have a versioned budget declared before collection and a verdict per metric. Missing required evidence or changed comparability inputs SHALL prevent a passing qualification.

#### Scenario: Compare like devices

- **WHEN** a candidate exceeds its declared frame tail, memory, first-input or startup limit on a required phone while both mini-game builds succeed
- **THEN** the result identifies the failing device, metric, actual value and budget, preserving other hosts’ independent results

#### Scenario: Resume through repeated rounds

- **WHEN** a device runs ten minutes and 20 room transitions including loss of connectivity, recovery and host suspend
- **THEN** the report records stable resource counts after teardown, one input and audio resumption per cycle, memory trends, failed or missing observations and the matching recording
