## ADDED Requirements

### Requirement: Standalone scene and prefab instances

The scene runtime SHALL support despawning all live entities recorded in a scene or prefab instance from its originating World through the structural command queue. ECS relation deletion rules SHALL apply normally.

#### Scenario: Tear down an instance with independent roots

- **GIVEN** a presentation instance with two independent parts and an unrelated entity in each World
- **WHEN** game code despawns the instance and flushes its World
- **THEN** both parts are gone and the unrelated entities remain alive.

### Requirement: Standalone scene and prefab assets

The scene runtime SHALL prepare the asset dependencies of an explicit set of built scenes and prefabs without consulting or modifying the simulation scene library or changing either World. The effect MUST report failures from the asset service.

#### Scenario: Prepare an overlay and its runtime prefabs

- **GIVEN** a built presentation scene and a prefab with assets declared in component fields
- **WHEN** game code prepares that set before spawning either document
- **THEN** the assets and their dependencies are loaded, and neither document is entered as a simulation scene.
