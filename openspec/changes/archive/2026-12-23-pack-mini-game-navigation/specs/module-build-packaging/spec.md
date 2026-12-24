## ADDED Requirements

### Requirement: Lossless baked navigation delivery for mini games

The build SHALL reduce the size of large repeated main-package scene, prefab and baked 3D navigation data in WeChat and Douyin release modules. Each game SHALL receive the original documents, map keys, digests and serialized surfaces before configuration. The release representation SHALL work with the mini-game runtime and the host size report SHALL include the code and data needed to read it.

#### Scenario: A game configures navigation on startup

- **WHEN** a game ships a large navigation mesh with Unicode names to a mini-game host
- **THEN** the map opened during configuration has the same surface data and identity as the one used in the editor and in headless play

#### Scenario: Main scenes with repeated props

- **WHEN** a game ships a large main scene and additional scenes in subpackages
- **THEN** the main scene retains the same entities and references and the additional scenes are delivered through their assigned packages

#### Scenario: Games with small documents

- **WHEN** the savings on the combined data fall below the cost of a decoder
- **THEN** its generated documents can be loaded without a decoder
