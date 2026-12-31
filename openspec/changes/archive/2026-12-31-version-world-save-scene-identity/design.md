# Design

## Context

`WorldSnapshot` v2 contains a version, a byte length and packed Arena bytes. `SceneOrigin` records a scene key, part index and visit. The runtime looks up the index in the destination's scene table. At the same file path, renaming one part while preserving its index and values can produce two byte-identical v2 saves with different source names. The Arena layout describes storage and cannot disambiguate them.

## Goals / Non-Goals

Validate the simulation documents needed to interpret a World save across Web, mini games, desktop and headless runtimes. Raw rollback, local history and ordinary game data saves keep their current contracts. Game code changes and external asset contents under the same path require separate compatibility evidence from their owners.

## Decisions

- `@takten/scene/runtime` owns the referenced targets. At capture, collect the active target, transitions already in simulation state and origins of surviving parts, including persistent entities from prior visits. Deduplicate and sort by stable target identity. Validate only this set during restore. A hash of all loaded scenes varies with subpackage timing.
- Identify a direct layout or a definition by kind and full name. Resolve its file and simulation data, including ordered part IDs, storage types, values, parent indices, references and relations. Preserve declaration order wherever it determines allocation. Use the same projection for paths, embedded data and compiled layouts. Exclude presentation plans, UI overlays, local handles and process-specific definition IDs. Code-only targets have an explicit empty layout.
- Compute revisions from immutable simulation inputs. Keep the revision associated with each originating layout while it has live references. Reject a conflicting replacement before it can relabel those references. Avoid invoking asset resolvers during validation because a resolver may write to the World.
- `@takten/save` owns the versioned envelope and checks scene compatibility before calling `world.restore`. Treat identities and image bytes as one record. Missing, malformed or partially repaired metadata cannot authorize a restore. A runtime `onRestore` check occurs after replacement and observer notification.
- Use the scene runtime entry for this contract. Moving the existing scene development dependency to runtime requires a coordinated package and lockfile change with bundle checks for games that only use data saves. Keep authoring and editor code outside the game dependency path.

## Risks / Trade-offs

- Old readers can repair away an extra field in a v2 save. Advance both the World image version and the embedding save kind version so an earlier game detects a newer record before repair.
- A saved scene may belong to a deferred package. Report the missing target and allow a retry after the game supplies it. Source identity must cover custom compiled layouts through stable semantic data or verified build metadata.
- Recomputing a whole document during every save can be expensive. Reuse the simulation revision of the immutable layout and verify the cost with representative scenes.

## Migration Plan

Coordinate the image version with the next save format release. Preserve existing v2 records and verify their origin with the matching build or an independently retained source manifest before migration. Only a verified migration may attach identities. When provenance is missing, retain the original record for the original build. Scene-free v2 saves remain readable in compatible Worlds without scene support under the existing version and layout checks. For rollback, restore the prior build with its matching records and preserve newer records separately.
