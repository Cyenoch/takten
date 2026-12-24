# Proposal

## Why

Artists need fingers that touch in the rest pose and move independently when a character grips a prop. Building every finger segment by hand makes it easy to leave gaps or assign adjacent cells to one part.

## What Changes

- Generate a left or right palm, four touching fingers and an opposed thumb from a wrist and two palette entries. Supply joint pivots and parent IDs for binding.
- Allow grids with up to 256 cells on one axis within the existing total cell budget. A 190 cm arm span can then use 1 cm cells and keep both hands in one T-pose.
- Preview and insert the whole hand from Parts in one edit. Report blocked placements and retain individually editable parts after reopening.

## Capabilities

### New Capabilities

### Modified Capabilities

- `module-content-assets` gains a reusable articulated hand recipe.
- `module-editor-launcher` gains hand placement and review in the voxel workspace.

## Impact

The voxel tools package and editor use the existing document, edit command and whole-part animation workflow.
