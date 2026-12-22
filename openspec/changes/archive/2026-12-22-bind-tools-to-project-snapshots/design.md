# Design

## Context

`packages/tools/cli/src/editing.ts` constructs a separate preview and uses the project session for edits. `mcp/tools.ts` and `mcp/playTools.ts` describe disk-only execution and a shared save. The session already has a serialized document owner, versions, managed buffers, conflict handling, bounded undo and save planning under `packages/tools/session/src/documents/`. A history revision alone misses changes to source code or build dependencies.

## Goals / Non-Goals

Let a local Editor and attached tools inspect and run the same accepted changes. Preserve deliberate disk workflows, including release builds and frozen checks. The snapshot covers acknowledged project inputs. Unsubmitted keystrokes, distributed collaboration and permanent historical builds are outside scope.

## Decisions

### Select one revision

| Entry point                                                           | Default input                  | Override                                   |
| --------------------------------------------------------------------- | ------------------------------ | ------------------------------------------ |
| Attached read, preflight, interactive check, preview, run, screenshot | Current authenticated session  | Saved project or expected session revision |
| Unattached invocation                                                 | Saved project                  | Explicit session selection must resolve    |
| Release, publish or frozen disk check                                 | Saved input                    | Fail on incompatible source selection      |
| Existing play or inspection handle                                    | The snapshot captured at start | Open another run to use later input        |

`@takten/session` owns an opaque revision identifying project, session incarnation, accepted document state and relevant input versions. Include undo, redo, conflict resolution, source ownership changes, disk reconciliation and project reload. Use input identity for disk views. A build receipt separately reports target, code and content identity, launch and seed. Equal effective inputs may reproduce across sessions. Exclude ephemeral session identifiers from simulation hashes.

### Freeze inputs at a short serialization point

Capture immutable document values and versions under existing session serialization. Apply accepted managed-source or visual ownership per file. Reject unresolved conflicts and invalid managed inputs with paths. If a dirty code buffer cannot participate, name it and require an explicit resolution or disk selection. Silently reading its old bytes would falsify the revision.

Pass a read-only source view to `@takten/build`. Derive generated documents, prefab exports, tables, catalogs and code from it. Pin source bytes and asset dependencies for lazy reads, including subpackages and target variants. Validate the full discovered input set, additions, removals and dependency versions before publishing. A changed or missing dependency fails the request unless the earlier complete version is retained. Timestamp and size alone cannot prove equality.

Keep execution, rendering and captures outside session locks. Key caches by effective inputs and target. Use the existing scoped tool hosts for temporary artifacts and child runs, with cancellation and bounded lifetimes. An isolated build may materialize a private view where a host needs files. It cannot regenerate into the working project. Desktop and browser Editor clients use the same session transport. Game runtimes receive portable compiled data only.

### Preview, commit and save

1. Route preflight to the session's command authority. Evaluate `dryRunBatch` over a draft at one revision with the same ownership, references and exclusive asset rules as commit. Include base revision and full operation identity in the response.
2. Under serialized commit, check the existing bounded idempotency record for an identical request first. Reuse its receipt even after the successful mutation advanced the revision. Reject a key with different project, operation, payload or base. For a new operation require the expected revision and revalidate before applying the atomic batch. A failed preview never consumes a key.
3. Bind a reviewed save to the complete file set, contributor list and revision. An agent saving a file with multiple authors must explicitly accept that combined scope. Never split individual files by author or expand the requested set silently. Reuse `savePlan`, disk guards and staged rollback. Surface a recovery conflict with paths if an external writer prevents rollback. Preserve other dirty entries and server history.

Forcing a save to preview exposes other people's work. Copying files individually on demand can mix generations. The short capture and validated read view avoid both costs at the expected local scale.

## Risks / Trade-offs

- Long builds retain inputs. Share immutable bytes where safe, release on close and fail bounded requests explicitly on resource exhaustion.
- An attached client can disappear between requests. Reconnect to the same authenticated owner or return a stale result. A replacement owner cannot inherit a pending conditional write.
- Editor hot reload is intentionally mutable. Treat a reload as a new build identity and keep pinned automation handles isolated.

## Migration Plan

Change session protocol, Editor and CLI/MCP selection and save schemas together. Document attached defaults and explicit saved input in generated help. Retain the existing standalone edit and save flow and Editor save-all. Reject incompatible shared-session clients before writes. Restore matching client and session versions together on rollback and keep pending documents available through normal save or recovery.
