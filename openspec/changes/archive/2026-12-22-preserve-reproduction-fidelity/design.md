# Design

## Context

The Editor's `packages/tools/editor/src/client/play/reproExport.ts` writes version 1 with master inputs, initial edits, entity operations and overrides. `PlaySession.importReproRecording` loads the recording and seeks. `packages/replay/src/codec.ts` extracts master inputs from version 1. `packages/tools/build/src/headless.ts` uses requested-scene metadata while the Editor's import path supplies a file explicitly. These paths can recreate different games or silently verify only the unedited inputs.

## Goals / Non-Goals

Reproduce one selected original or attempt at a known boundary on equivalent project inputs. Keep the cursor distinct from the available end. Make the checked interval and trust level explicit. Portable project distribution, production-service execution and recovery of facts absent from old files are outside scope.

## Decisions

### One portable format and one execution path

`@takten/report` owns the versioned reproduction envelope, diagnostic redaction and evidence coverage. `@takten/replay` retains the low-level recording codec, fixed-step player, checkpoints and comparisons. `@takten/build` composes the portable replay driver with the resolved launch, component registry and target-specific game. Move reusable patch application out of the Editor into the corresponding shared scene and replay operations. Keep dependencies directed from reports to recordings. Move envelope dispatch out of low-level input-only interpretation and preserve documented raw codec callers through their supported entry points.

A version 2 file describes one independently replayable selection. Exporting an attempt includes its necessary prefix. The reader does not require another file or session to reconstruct that input history.

| Section     | Required meaning                                                                                                                                                             |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity    | Format, recording or attempt, engine and target, launch intent and descriptor, effective code, content and layout identities, step rate, seed and input resource definitions |
| Range       | First available boundary, paused cursor, last available boundary, original extent and truncation reasons                                                                     |
| Base        | Reconstructible launch state at zero or a complete retained World and sandbox checkpoint with the last included operation boundary                                           |
| History     | Ordered input bytes, initial operations, scoped field edits, between-step changes and necessary recorded service observations                                                |
| Evidence    | Effective initial and step hashes, coverage, optional expected state for field comparison, failed input and last valid boundary where available                              |
| Diagnostics | Bounded, redacted logs, service summaries and fault information                                                                                                              |

Treat project revision as provenance. Equivalent content and code from another valid project session can reproduce. Missing unsaved inputs yield a precise compatibility failure. Keep the existing web-specific target selection for projects with platform overrides. Compare host compatibility explicitly before restoring binary state.

### Define a boundary once

1. Resolve normal or direct startup and validate the project, input layout and environment. Obtain a clean initial state. A base at a later retained step already includes earlier changes.
2. At a fresh start, resolve deletes against the initial scene, create parents before children, resolve references and then apply initial field edits. Use project-relative document, instance, part and lifetime identity. A runtime spawn needs a stable recorded creation identity. A slot index alone is insufficient.
3. At each boundary K apply any remaining between-step storage changes according to existing key precedence, followed by step-K overrides in recorded order. Reuse transform propagation and physics wake semantics. Include K equal to zero. Mark which effects are already in a restored checkpoint so they execute exactly once.
4. Compare the effective boundary state to the selected run's evidence. Consume input for the next fixed step once, retaining the normal first-phase capture and last-phase clear contract. Keep raw step hashes at their original comparison phase and edited-boundary evidence explicitly distinguished. Stop at the exact requested boundary or the first failure.

Compute expected evidence while capturing the selected attempt or by faithfully recording its recomputed suffix before export. When evidence cannot be obtained, report that gap. Copying the original master hashes onto a changed attempt or treating newly computed import hashes as expected would certify the wrong run.

### Import, bounds and legacy evidence

Decode schema, sizes, count arithmetic, ranges, ordering and references before publishing. Enforce the existing 1 MiB default export ceiling, with an explicit configured budget. Cap decoded data and operations before allocation. Drop optional diagnostics first. Trim a prefix only at a complete, safe checkpoint at or before the cursor. Describe any removed suffix and preserve the distinction between attempted and restored steps. If the minimum complete output cannot fit, fail with the budget and required size.

Use an allowlist for portable service evidence. Redact logs, paths and sensitive payloads, including nested diagnostics. A raw snapshot or opaque payload that cannot be safely exported must be omitted with explicit incomplete coverage or cause export failure. Never replace required values with redacted placeholders and claim equality. All imported services run isolated from live credentials and production endpoints.

For version 1, use `askedScene(contentHash)` for direct-file intent and use the project start when absent. Treat `sceneFile` as context. Honor recoverable patches, retained state and step overrides. Disclose limits of older hashes, truncated intervals and missing sandbox evidence. Read existing binary recordings and problem reports through their established decoders. Reject unknown versions and incompatible layouts explicitly.

Stage an isolated candidate and guard the active run during preparation. Route menu, file and command-palette imports through the same pending-edit decision. On promotion, recheck the selected project's identity before swapping. Reject superseded completions. Publish a ready candidate once, close the old scope after handoff and close the candidate on cancellation or failure. If a host cannot stage two games with global hooks, keep the original suspended and restorable until candidate activation succeeds.

## Risks / Trade-offs

- Code, platform and content can differ independently. Report the specific setup field, actual versus expected initial state, first differing simulation step or reproduced fault without a sentinel negative step.
- The Editor opens at the cursor while headless verification can run to the end. Return checked bounds with every verdict. Compare equal intervals and surface unexamined suffixes.
- A log can describe a call without enough data to reproduce it. Identify missing evidence at the first affected step and restrict takeover accordingly.

## Migration Plan

Ship a shared reader and legacy fixtures before the new writer. Verify version 1, version 2, raw recordings and reports through the Editor, headless CLI and web override route. Keep codec and execution logic portable for Web, WeChat, Douyin and desktop game inputs. File I/O stays in scoped tool hosts. On rollback keep the newer reader available for already exported files and stop writing the new version until compatibility is restored.
