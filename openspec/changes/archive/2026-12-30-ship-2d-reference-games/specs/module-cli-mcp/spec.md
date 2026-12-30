# Spec Delta

## ADDED Requirements

### Requirement: Production-ready 2D learning projects

A fresh action starter SHALL pass project checks without allocating-read warnings and support seeded rollback and all three game builds. The example catalog SHALL offer three independent playable 2D projects with redistributable assets, source-linked tutorials and a reproducible way to change a mechanic.

#### Scenario: Create a fresh starter

- **WHEN** a user creates the action project, checks it, builds Web, WeChat and Douyin and runs 600 steps with seed 42 and rollback depth eight
- **THEN** the checks report zero hot-read warnings and the corrected and uninterrupted final hashes match

#### Scenario: Follow each tutorial

- **WHEN** a user opens each project from the catalog and changes an ability, platform route or construction cost through the documented source
- **THEN** the game visibly reflects the edit, the project checks pass and an original copy reproduces the documented outcome
