# Tasks

## 1. Bake a selected target

- [x] 1.1 Resolve selected source occurrences from a single editor snapshot. Compare transformed and instanced GLB surfaces with the offline helpers, including an overridden material and an input the selected baker cannot express.
- [x] 1.2 Run the directional baker with the reviewed light and caster settings. Check a doorway and roof against the offline depth field before and after saving an unsaved transform.
- [x] 1.3 Run the existing probe bake in volume space. Check a rotated room with a colored wall. Change an emitter, then the wall, and verify surface reuse only for the emitter edit. Document the two coordinate conventions in the media guide.

## 2. Review and save

- [x] 2.1 Add the selected-target action and comparison to the spatial editor. Test dismissal, a changed source and a late result after scene switch. Observe the accepted lighting and asset list after each interruption.
- [x] 2.2 Save the reviewed output through the project session. Test an occupied destination. Assign the saved field, undo just the assignment and check the previous binding and new asset. Verify the probe result exposes the reviewed name and file.
- [x] 2.3 Document and exercise both workflows from the editor through a normal Web build with the project's probe registration. Compare receiver samples against the preview and confirm the offline baker stays out of the runtime bundle.
