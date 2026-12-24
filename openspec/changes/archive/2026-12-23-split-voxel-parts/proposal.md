# Proposal

## Why

Artists need to divide a painted solid into touching pieces that they can move or bind independently. Erasing a row changes the silhouette and copying selections by hand can lose colors and joint assignments.

## What Changes

- Split an existing part or selected cells at whole grid planes on X, Y or Z in one undoable project edit.
- Preserve occupied cells, swatches, hierarchy and existing rig assignments. Offer a fine contact line along each cut.
- Preview equal divisions or custom positions in Parts and show invalid cuts before applying them.

## Capabilities

### New Capabilities

### Modified Capabilities

- `module-content-assets` gains a general split operation and persistent, local cut surfaces.
- `module-editor-launcher` gains split preview and confirmation.

## Impact

The voxel document, edit command, mesh builder and editor share cut data. The ordinary model compiler delivers the resulting surfaces and animation bindings.
