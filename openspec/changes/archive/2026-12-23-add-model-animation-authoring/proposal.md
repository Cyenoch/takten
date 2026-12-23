# Proposal

## Why

A game team needs to turn a rigged model into a playable character. An author should be able to pose an imported skeleton, correct a stride, bind a voxel arm, attach equipment and time a hit to a swing. Those edits must survive model reimport and produce the same game behavior on replay.

## What Changes

- Extend the existing animation workspace with model tracks, transform handles, a pose view, key editing, curve inspection, looping, frame stepping and silent preview. Place an Animate action on eligible models.
- Make skeletal animation editable. Pose joints on an imported GLB, create clips, derive editable takes from supplied animation and key translation, rotation and scale. Reuse an action on another character with a compatible skeleton. Preserve the original file, mesh weights, bind transforms and clips.
- Give voxel characters a joint hierarchy, rest pivots, mirrored limb setup and rigid whole-part binding. Export a standard skin with one joint per vertex. Mechanical props can use a simple animated pivot. Count the surfaces revealed when parts separate.
- Connect model clips to Takten's animation players, state machines, transitions, layered motion, markers and simulation events. Support equipment sockets, two-bone reach, aiming, root motion and fixed-step playback with rollback. Keep direct two-clip playback for simple placements.
- Let agents inspect bones and bindings, preview guarded edits, measure contacts and loops, compare fixed-camera frames and apply one reviewed batch through the project session.
- Build from a motion document linked to one model. Export standard glTF motion, package game-specific data separately and retain the logical model path.

## Capabilities

### Modified Capabilities

- `module-content-assets` gains persistent model motion sources, stable track targets, moving parts and animated export.
- `module-editor-launcher` gains shared model animation editing and playback review.
- `module-cli-mcp` gains conditional animation authoring and sampled motion evidence.
- `module-build-packaging` gains coherent motion dependencies, invalidation and delivery.
- `system-tween-motion` gains deterministic model clips, transitions, layered joint motion, aiming, two-bone inverse kinematics, cues, sockets and root deltas.
- `system-3d-rendering` gains shared posed-model and attachment sampling across views and picking.

## Impact

The Editor owns interaction. `@takten/animation` owns clip editing and gameplay evaluation. `@takten/graphics3d` supplies the rendering contract. Media owns glTF conversion. Build and session integrate authored dependencies. First exercise the existing Fox skeleton, then a voxel character from [voxel modeling](../2026-12-23-add-voxel-modeling/proposal.md). GLB authoring and static modeling can each proceed independently. Both character paths and their game integration are required for this change.

Specialist tools such as Blender own complex rig construction, automatic skinning, per-vertex weight painting, constraint baking and retargeting. Takten consumes the resulting skin and gives the game team control of its motion.

[Design and research](design.md) covers the boundary, export math, reimport and local feasibility experiments. [Game integration](gameplay.md) defines the simulation and rendering contract. [Agent example and acceptance checks](verification.md) follows the character into a game. [Tasks](tasks.md) orders implementation and verification.
