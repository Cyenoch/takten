## Decisions

- `p0x`, `p0y`, `p1x` and similar keys identify zero-based coordinate slots. `slot-0`, `slot-1` and similar keys identify zero-based scalar slots for any element type. Lists with ordinary item IDs keep their existing lexical order.
- Resolve positions after applying prefab overrides. Fill gaps before encoding scalars, so typed defaults follow the same encoding path as written values. Reject conflicting positions, out-of-capacity positions and mixtures of positional keys and ordinary IDs with the field location.
- Show positions and default values consistently in the inspector and point handles. Removing a row compacts the remaining rows through the existing edit command.
