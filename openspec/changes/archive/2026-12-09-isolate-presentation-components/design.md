## Decisions

- Combine shared and presentation-only definitions in the presentation schema on every App. The clip library uses that schema in both graphical and headless builds. It binds field outputs only in Worlds that contain the component. The animator treats an unavailable binding like a missing target.
- The editor uses the combined schema in its edit World so the viewport, inspector, and pose sampler work with the same entity IDs and snapshots.
