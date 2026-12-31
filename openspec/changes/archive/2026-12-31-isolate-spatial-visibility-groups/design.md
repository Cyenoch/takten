# Design

## Context

[Hierarchy Solo](../../../../packages/tools/editor/src/client/tree.ts) follows parents and children. A [visibility group](../../../../packages/features/graphics3d/README.md#streamed-presentation-parts) follows an explicit part reference. Siblings can belong to different groups and members need not be related by ancestry.

## Goals / Non-Goals

Give authors the same temporary focus for a group as for a subtree. Keep the document whole for validation, prefab expansion and edits. Saving a region uses its existing source file and the normal reviewed save set. A group grants no new file ownership.

## Decisions

- Add a group choice to Solo when the selected drawable has a group. Represent branch and group as alternatives in the existing file-local Solo state. Keep the prior hidden set once. Resolve the group to its occurrence in the accepted document. Matching names, spatial proximity and a renderer's transient entity numbers cannot distinguish repeated prefabs.
- Derive a member set on entering Solo and on relevant document edits. Reuse the existing visibility and editability queries. Evaluate manual hiding through ancestors independently from group membership. Keep transforms and dependencies available even when an ancestor's own drawable is excluded.
- Apply the same predicate to [EditView](../../../../packages/tools/editor/src/client/viewport/editView.ts), [spatial picks](../../../../packages/tools/editor/src/client/viewport/spatialPick.ts), handles and framing. Use the renderer's world-specific visibility filters and existing presentation-part lookup. Filter before requesting display detail. Preserve shared model users and the [edit model loader](../../../../packages/tools/editor/src/client/viewport/editModels.ts)'s required animation inputs.
- Reuse the current document switch and removal cleanup. Reconcile an outstanding pick against the current view. Play, export and the runtime streaming change consume the full scene.

## Risks / Trade-offs

The editor still resolves the scene. Measure avoided model requests separately from document load time. Verify both editor hosts with a cold view, a shared model and repeated prefab occurrences. This edit-only state needs no game migration.
