# Design

## Context

`features/animation/src/skinDoc.ts`, Bone2D, IK, spring bones and SkinSet already support the runtime. The animation plugin and prefab portraits supply the editing and display entry points.

## Goals / Non-Goals

Animation owns part identity, attachment frames and deformation. The editor owns construction gestures and previews. Scene owns prefab placement. Game code chooses outfits and cosmetic occlusion rules. Spatial outfits and directional baking remain separate consumers.

## Decisions

Begin with named layers and editable outlines. Triangulate using the existing geometry facilities where suitable, seed weights by bone distance, retain at most four influences, preserve locks and normalize residual weights deterministically. Show unbound regions and reject impossible locks. A brush stroke is one reversible transaction.

Resolve named points from the same displayed sample used for skinning, including trimmed frame origins and reflected parent transforms. The same pure resolver supplies the world and TSX portrait. Raw offsets per game would drift across skins. Use stable part IDs, remap topology only on explicit agreement and preview the incoming pose.

Keep editing in desktop and browser tools. Validate exported data on Web, WeChat and Douyin. Presentation reads a pose snapshot. Any gameplay attachment uses fixed-step values and restorable state.

## Risks / Trade-offs

Mirroring, sparse alpha or topology edits can flip a binding → compare landmark positions within one output pixel for both facings, skin switches, IK and spring poses. Probe resource release across repeated equips.

## Migration Plan

Migrate Eggsplode’s WearAnchors, wearable followers and hero portrait together. Move generic transform math into the owner and keep equipment selection and eyebrow rules in the game. Preserve the pre-edit asset revision for rollback.
