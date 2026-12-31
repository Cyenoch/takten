# Visibility group verification

## Editing

In Chromium, start the editor with a presentation scene containing two groups of primitives, an instanced marker prefab and a camera. Open the hierarchy menu on a drawable in the first group and choose **Solo Visibility Group**. Only that group's geometry remains. **Shift+F** frames the visible pair. **Exit Solo** restores the other group. The view actions left the session revision, the set of unsaved files and the source bytes unchanged.

At 1440 × 900 and 980 × 700 in both editor densities, the group row's layout width and scroll width were both 256 CSS pixels. The exit control fit inside the panel in all four cases. Hierarchy and pick tests exercise repeated nested prefabs, a locked member, an excluded parent, existing manual hiding, membership edits and undo, deletion and a GPU read completing after the group changed.

## Content, Play and persistence

A live session added two visible placements and one excluded placement of a shared GLB, and a different GLB used only by the other group. The browser recorded one new model generation request during Solo, then one on exit. The ordinary edit view requested both on first display. An asset-loading test also checks the exact paths, including a coarse representation.

The same session modified a second scene and overrode the marker's local height from 0.6 to 1.75 m. Saving only the active scene preserved the second file on disk and kept it dirty in the session. Play displayed both groups and the raised marker. Stopping Play restored isolation. Reopening the project showed the full scene with the override. Repeating the operation outside Solo produced the same 3,414 bytes for the scene.

The macOS arm64 editor bundle built offline and launched to the project launcher. The locked desktop prevented native input. The browser run covers the editor interaction. The desktop interaction is accepted by waiver.
