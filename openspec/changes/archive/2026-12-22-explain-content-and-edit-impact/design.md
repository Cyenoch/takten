# Design

## Context

`packages/scene/src/resolve.ts` already computes inherited and effective component maps. `packages/commands/src/locate.ts` locates targets, `rename.ts` traverses dependents and `session.ts` previews batches. The present file-oriented result can hide the difference between a reference and a real value change. Lampwright supplies a two-room fixture with eight lamp occurrences.

## Goals / Non-Goals

Answer “where did this value come from?”, “what will revert reveal?” and “which occurrences will really change?” on the same project snapshot. Limit initial scope to resolvable authoring data and declared references. Arbitrary runtime code effects and a persistent dependency database are outside scope.

## Decisions

### Explain using the existing resolution rules

`@takten/scene` exposes optional tracing during resolution for a selected field. Return the owner document, instance and nested part IDs, component and field path, effective value, inherited value and ordered contributions from default through base, variant and local assignments. Include a location and allowed actions for each applicable source. A component default points to the declaring field. An absent inherited value is distinct from a present null, zero or empty string.

`@takten/commands` combines this information with `locate` and the normalized field policy. A local edit, revert, shared apply or make-local action is available only where an existing command can express it. Reuse `override.revert` and `override.apply` for predicted and actual transitions. A registration or dynamic reference with no known mapping includes its reason. A handwritten inheritance walker would drift on partial overrides and nested references.

### Compare the final draft with the same baseline

Use the existing transaction draft and collect the union of transitive dependents before and after the complete batch, including moved and removed references. Deduplicate by document and full stable occurrence path. Resolve each candidate against both snapshots, using known rename mappings, then compare canonical field values and sources. Keep direct canonical writes, changed values, added or removed occurrences, protected overrides, ownership-only changes and unresolved links distinct. An invalid draft returns located diagnostics and cannot be applied.

Return exact completed counts and bounded details sorted by project-relative path, occurrence, component and field. Bind cursors to the revision, batch identity and query. Enforce scan and response budgets, identify partial coverage and invalidate stale continuations. Preserve ordinary incremental edit latency by tracing only on demand. Never allocate this data during a game step.

### Keep the author in context

`@takten/session` supplies shared query results to CLI, MCP and Editor. The Inspector places source and permitted actions beside the value. Shared operations show affected counts with expandable occurrence paths. Selecting one opens its owning layout and nested part. Cancelling restores the selection. A concurrent change invalidates apply and keeps the proposed input available for a fresh preview.

## Risks / Trade-offs

- A simple reference count overstates impact. Test a local override of 600 while the shared range moves from 520 to 560. Report one written prefab, seven effective changes and one protected occurrence.
- A source can change while its number stays equal. Report changed provenance independently and test equal values and the removal of a link.
- A deeply shared prefab can exceed the request budget. Use stable pages, cancellation and partial totals. Treat invalid references as errors instead of skipping a branch.

## Migration Plan

Extend the existing dry-run response with structured impact alongside its file list and update generated tool schemas and Inspector together. Resolve existing documents lazily with stable IDs. Revert the optional queries and their consumers together if needed. The game targets consume the same compiled ECS content and hashes throughout.
