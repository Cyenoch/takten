## Context

`DualGridConfig.maskTiles` is indexed by `(TL << 3) | (TR << 2) | (BL << 1) | BR`. Atlas cells are packed with `packCell({ source, column, row })`.

## Decisions

- **A pure function producing the existing input**, not a new config field: the evaluator, linking, serialization and editor keep one representation. Alternative rejected: a `sheet` option on every dual-grid entry point, which would duplicate validation in three places.
- **No built-in named layouts.** Sheet orders differ between artists; the caller states the order once. A named preset can be added when a project ships one.
- **Validation at the authoring boundary:** length 16, integer masks `0..15`, each once; errors name the index and the earlier position of a repeated mask. Atlas range is checked by `packCell`.
- **Ownership and targets:** `@takten/tilemap`, runtime package, no Effect, no allocation after setup.
