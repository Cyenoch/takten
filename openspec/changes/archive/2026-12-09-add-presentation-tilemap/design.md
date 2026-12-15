# Design

Reuse the map spawn's parent and child creation. Reject generated maps before spawning and register each child in the existing presentation layer table. A registered layer either reads authored cells by map handle and layer index or reads a fixed dual-grid snapshot. Both use the same read-only view and Pixi path. The asset-backed children track replacements at their original indices. Despawn and respawn the group to change its number of layers.
