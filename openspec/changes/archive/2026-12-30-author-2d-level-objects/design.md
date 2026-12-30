# Design

## Context

The map importer exposes objects separately. Scene already validates prefab defaults, instance overrides and field ownership. One-time seeded placement has established rules for preserving manual edits.

## Goals / Non-Goals

Tilemap supplies source identities, positions and placement constraints. Scene compiles bindings and references. Shared commands own preview and publication. Gameplay behavior stays in registered TypeScript systems.

## Decisions

Resolve classes or entity definitions through explicit bindings to prefabs and typed fields. Allocate stable authoring keys before linking across levels. Normalize axes, tile origins and units once. Refer to unloaded regions through declared scene transitions. Runtime entity numbers cannot serve as persistent keys.

Use the existing seeded generation path for variants and scatter. Reserve manual positions, preview affected references and validate the whole selection before one transaction. Reconcile revisions through the protected map import route. Keep unbound objects discoverable with their source data.

Run desktop and browser editing against identical project inputs. Web, WeChat and Douyin consume a deterministic scene order, with game state restored through normal world checkpoints.

## Risks / Trade-offs

Duplicated IDs and reordered names can silently redirect a link → reject ambiguous bindings, preview deletions and test the same import twice in reversed layer order.

## Migration Plan

Migrate example spawn, trigger and chest factories to authored bindings and remove duplicate spawners. Preserve unrelated custom object behavior in game systems. Restore the previous scene and bindings together.
