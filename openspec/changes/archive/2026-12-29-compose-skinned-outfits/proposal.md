# Proposal

## Why

Three wearable choices currently require eight complete body exports and seven additional visual handles. Artists need to fit each garment to one rig and change individual pieces without interrupting a pose or its attachments.

## What Changes

- Add a per-instance outfit mask to `Model3D`. Named skinned parts can require selected items or hide under them, including fitted variants that depend on more than one item.
- Batch compatible parts before drawing. Keep one set of vertices and use the selected indices for color, shadows, selection and surface sampling.
- **BREAKING** Extend the native host ABI in the coordinated version 8 change to let index sets share resident vertex data.
- Replace the private game's whole-body look table and redundant exports with a single rig, its existing clips, and the authored garment parts.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-content-assets` defines outfit authoring, validation and batching.
- `system-3d-rendering` defines instance selection, continuity and shared resource use.
- `module-native-desktop` defines native indexed views and their lifetime.

## Impact

The model importer, asset descriptors, spatial authoring and both render backends share the same selection rules. Existing scenes select the default appearance. Pose drivers and socket attachments retain their current ownership. Private character assets and visual evidence stay in the local game workspace.
