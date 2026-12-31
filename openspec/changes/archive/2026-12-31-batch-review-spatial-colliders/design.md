# Design

## Context

A [collision review](../../../../packages/tools/media/src/collision/report.ts) reads one recipe, bakes the selected input, plans child edits and checks a candidate against the session revision. The [placement planner](../../../../packages/tools/media/src/collision/placement.ts) normalizes a whole destination document. Combining separately prepared document replacements can lose an earlier edit.

## Goals / Non-Goals

Review a selection of existing spatial recipes with one acceptance and one undo. Keep shape selection, remapping and approximation in each recipe's current workflow. Planar masks keep their pivot-specific operation. No batch job service or new physics format is required.

## Decisions

- Extend the existing collision preview and accept operations with a selection of the same per-recipe inputs. A single selection follows the same planner. Resolve the documents, registered geometry and source bytes at one snapshot. Use the existing source choice for unsaved voxels and the existing project reader for disk proxies.
- Process recipes in stable project path order. Apply each proposed placement to the same draft and preserve disjoint edits to the same document. Use the current name and child ownership rules to identify competing writes. Compare the combined result with the original resolved occurrences, including references and overrides. Submit one preview of the final commands through the edit session.
- Reuse the candidate identity over the ordered reviewed inputs, recipe and source digests and resulting placements. Recheck the normal revision and disk inputs at acceptance. Keep per-recipe geometry paged through inspection. An identical refreshed set produces an empty edit.
- The [editor review](../../../../packages/tools/editor/src/client/viewport/collisionReview.tsx) selects a recipe for detailed inspection inside the combined review. It submits one batch on the reviewing connection. CLI and MCP share the [media requests](../../../../packages/tools/media/src/models/tools/requests.ts) and the same session operations.

## Risks / Trade-offs

A shared prefab can affect many scenes. Bake only the requested recipes and resolve their combined effect once. Compare the accepted catalog with [the normal build](../../../../packages/tools/media/src/collision/plugin.ts) and actual physics queries after save and undo. Mixed project revisions produce a located conflict before the edit. Existing recipe files, saved placements and simulation contracts need no migration.
