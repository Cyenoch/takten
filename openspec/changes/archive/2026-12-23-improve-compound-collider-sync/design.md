## Decision

Keep the existing Rapier backend and its ECS definition comparison. Native queries already use a broad phase. Adding a second spatial index would still leave the work of constructing the collision scene. Structural revisions cannot detect writes to existing component columns.

For a child directly attached to its body compare every raw local transform component at full precision, its full entity and body identity, and the collider columns before reusing a previously validated frame. Continue to compose mixed or longer ancestry through the normal hierarchy traversal. The raw pose is a derived hint that belongs to the composed definition. Restored definitions start cold. A body type change always goes through validation.

Build the unique-solid lookup from the next definition map when planning characters. A sensor contributes no solid. A second solid makes that body's result ambiguous until the map changes again. The map's identity changes on edits and restore. The solver still consumes the previous committed contacts for movement.

## Risks and verification

Check direct writes, invalid transforms, hierarchy changes, ambiguous characters and checkpoints with pending edits. Compare a fixed-seed game run frame by frame and measure a warmed portion apart from asset compilation.
