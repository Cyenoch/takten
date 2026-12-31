# Spec Delta

## ADDED Requirements

### Requirement: Instanced picking and terrain vertex-morphing shader parity

Instanced ID picking (`tkPickId` per-instance attribute) and continuous `Terrain3D` vertex morphing (interpolating fine-to-coarse position and normal targets with the same per-view weight in each vertex pass) SHALL execute identically on WebGL2 and WebGPU in `highp` while preserving exact depth, shadows and displayed-frame picking.

#### Scenario: Morphed terrain shadow and pick alignment across backends

- **WHEN** a morphed `Terrain3D` tile halfway through its LOD morph factor (`morph = 0.5`) casts/receives shadows and receives a displayed-frame pick query on WebGL2 and WebGPU
- **THEN** the rendered surface, shadow depth and picked pixel agree on the exact morphed vertex elevation with zero backend divergence
