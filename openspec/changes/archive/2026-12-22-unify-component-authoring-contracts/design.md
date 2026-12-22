# Design

## Context

`packages/tools/build/src/registerDiscovered.ts` maps field visibility to `state` and skips an identical already-registered definition. `packages/scene/src/registry.ts` builds field types and labels from the explicit hints. The Editor checks those labels in `play/edits.ts` while command validation and the session catalog can accept or describe a different set of fields. `examples/lampwright/src/authoring.ts` marks `Lamp.lit` as state.

## Goals / Non-Goals

Make the component registry the one contract consumed by validators, authoring tools and generated outputs. Preserve the current binary component schema, deterministic defaults and inline-only discovery. The policy governs authoring and explicit debugging. Ordinary simulation writes retain the existing ECS APIs.

## Decisions

### Normalize once in the registry

`@takten/ecs` owns layout and declaration facts. `@takten/build` collects inline and explicit sources with locations. `@takten/scene` composes them when registering the same component object, including explicit-only registration and package authoring entries. Distinct definitions with the same name remain errors. Resolve per property before validating combinations.

| Input                                                    | Rule                                                                                                                           |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Representation, length, enum symbols, structural default | Use the original field definition and its existing codec                                                                       |
| Minimum, maximum, references, semantics, role            | Keep complementary information. Equal declarations coalesce. Reject contradictory overlaps and impossible combined constraints |
| Label, description, group, unit, step, visibility        | A supplied explicit presentation hint wins for its key and locale. Preserve other locales and inline hints                     |
| Version, migrations, relations, presets and data kinds   | Keep the existing authoring entry as owner                                                                                     |

Order-dependent last-write-wins loses constraints. Rejecting all repeated declarations breaks legitimate enrichment. Map the existing `state: true` to system ownership. Treat `hidden` as discoverability in ordinary authoring views. Keep explicit package exclusion separate from visibility so internal definitions cannot silently become editable.

### Decide operations from role and context

| Role                   | Source, initial sandbox edit and promotion            | Read in play | Step override                                 |
| ---------------------- | ----------------------------------------------------- | ------------ | --------------------------------------------- |
| Authored initial value | Allowed subject to type, source mapping and operation | Yes          | Where the existing runtime writer supports it |
| System state           | Denied                                                | Yes          | Explicit debug opt-in only                    |
| Derived value          | Only recompute through its owning compound operation  | Yes          | Denied                                        |

A writable type alone never grants ownership. An initial field used later by systems is still authorable. Classify count/list pairs from the owning codec and validate their consistency. Keep debug opt-in outside simulation storage. Check the same role for imported sandbox edits, direct file payloads and promotion. A runtime-only entity requires an explicit valid authoring target before promotion.

### Validate at ingestion and export a single view

Migrate a document's supplied fields and sparse overrides first. Validate the presence and role of supplied keys before filling defaults or canonicalizing. Use the same rule in presets, entity creation, component addition, batch edits, whole-document replacement, compile-from-disk and play writeback. Reuse validation of resulting documents as the final transaction boundary. Report file, entity or preset, component, field and denied operation. Keep read models separate from writable generated types and preserve strict scalar encodings and existing conditional display rules.

`@takten/session` projects the registry into the catalog. The Editor, command reference, CLI and MCP use that same projection. Refresh cached authoring on metadata changes. Metadata and tool-only helpers stay outside hot loops and serialized game state on Web, WeChat, Douyin and desktop.

## Risks / Trade-offs

- Some fields labelled state may be legitimate starting values in existing games. Audit actual system reads, shipped scenes, prefabs, overrides and presets before restricting each. Correct misclassification at the declaration.
- Even a stored default may encode intent. Diagnose unsupported cases without removing keys. Preserve supported defaults through a versioned migration and test canonical round trips.
- A hidden component can be registered only to provide runtime storage. Preserve explicit exclusion from document kinds and verify discovery against package registrations.

## Migration Plan

Run the existing project checks with source-located diagnostics over examples and template output. Add owner-specific migrations for known stored fields, including partial overrides. Expose remaining violations with remediation before a save. Apply source updates through reviewed commands and regenerate schemas together. Roll back a migration with the original content and registry version as a pair.
