# Design

## Context

`packages/tools/cli/src/mcp/playTools.ts` already scopes interactive runs. `packages/tools/cli/src/commands/replay.ts` provides file verification. `packages/replay/src/diff.ts` compares worlds and `@takten/debug` owns inspection. The missing path is a read-only investigation that retains evidence across several queries and can be repeated against a candidate build.

## Goals / Non-Goals

Allow an agent and an Editor user to answer the same questions about a selected interval, entity and failure. Keep exact reproduction distinct from testing a change. General remote execution, arbitrary expression evaluation, hosted recording storage and a new tracing database are outside scope.

## Decisions

### Use the shared playback host

Open a scoped, isolated inspection against a project snapshot through `@takten/build` and the reproduction reader. The CLI supports one-shot file queries. MCP holds an opaque handle owned by the authenticated project session. Live play commands cannot accept inspection handles. The Editor timeline reads the same evidence and routes navigation through its own session. A remote tool never moves the user's playhead.

| Operation                | Bounded inputs                                               | Observable receipt                                                                |
| ------------------------ | ------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Open                     | Artifact, project revision, target                           | Identity, retained and verified ranges, cursor, setup status and missing evidence |
| Seek or inspect          | Exact step, optional stable entity and selected fields       | Actual boundary, trust state, requested values and source when known              |
| Compare                  | Two steps, entity and field selection, limit                 | Added, removed and changed values or unavailable evidence                         |
| Events or object history | Interval, filters and continuation                           | Ordered observations, coverage, lifetime boundaries and next position             |
| Verify                   | Exact replay or an explicit candidate snapshot and assertion | Identities, first difference, covered interval, baseline and assertion outcomes   |
| Close                    | Owned handle                                                 | Released resources with safe repeated close                                       |

Reuse existing CLI and MCP result conventions, finite schemas, diagnostics and transport ownership. Bound active handles, idle time, input bytes, replayed work, result count and response bytes at the host. Publish effective limits and continuation semantics with tool detail. Key continuation to artifact, snapshot, interval and filters. Cancel or close via scoped cleanup. The first version can release expired handles and reopen from the same file.

### Build evidence on demand

`@takten/replay` restores checkpoints and compares recorded evidence. `@takten/debug` samples selected values outside gameplay mutation. `@takten/report` describes available evidence and redaction. Prefer recorded events for transitions, commands, edits and faults. Derive missing state changes only over the requested interval and label the evidence source. Use a stable ordering by step, boundary phase and existing sequence or stable source key. Distinguish a repeated prefab occurrence and a new lifetime in a recycled entity slot. Expose source navigation only where the mapping is known.

Use the nearest valid checkpoint before the range and scan forward in order to find the earliest observed difference. Equal final values can hide transient differences. A binary search over endpoint equality would miss them. Sparse reference hashes give a bounded interval. Return actual field attribution only when both comparable states exist. Cache only evictable observations within the inspection. Passive sampling must preserve the same hashes.

### Separate regression intent from exact replay

Exact verification compares the artifact against compatible inputs and the same code identity. A candidate explicitly selects a different build and a bounded assertion such as reaching step 40 without the recorded fault and observing a named entity value. Require compatible recorded inputs, launch parameters and enough evidence. Start from a reproducible base. Reject an incompatible retained checkpoint. Never infer inputs after the recording ends.

Return the original outcome, candidate identity, assertion step and expected and actual values. An intentional first difference may coexist with a passing candidate assertion. A missing baseline, changed input layout, short recording or budget exhaustion yields an inconclusive non-passing result. Preserve the original artifact and the option to rerun the identical verification in CI.

## Risks / Trade-offs

- Whole-world diffs grow quickly. Require an interval and cap returned fields. Offer stable pages and show any incomplete work.
- A reference may contain only hashes. Return the proven range and avoid guessing a component.
- A recording can contain sensitive payloads. Use the reproduction policy for diagnostics and service isolation. Close an inspection on disconnect, timeout or cancellation.

## Migration Plan

Expose exact inspection and comparison first using the existing replay command and scoped MCP host. Add shared event navigation and explicit candidate assertions over the same results. Update generated tool references and exercise JSON and human output. The commands run in tool hosts and use the matching portable game bundle. Roll back the new operations together without changing recorded data or the live-run APIs.
