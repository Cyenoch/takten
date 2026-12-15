# Design

`spawnPresentationDualGrid` uses the existing dual-grid evaluator to derive display chunks from the supplied cells. The tilemap service owns the display chunks until the presentation entity loses its `TileLayer`. A dedicated lookup keeps presentation and simulation entities distinct even when both worlds assign the same entity ID.

`pixiTilemap` uses the existing presentation sync context. The visual entity follows the regular draw-order and transform rules.
