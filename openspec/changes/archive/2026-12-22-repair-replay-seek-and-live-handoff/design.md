# Design

## Context

`packages/tools/editor/src/client/play/timeline.ts` restores the start state before constructing a player. `packages/replay/src/player.ts` can then observe a zero-length seek and issue no notification for a real move from 10 to 0. `sandboxServer.ts` checks increasing epochs. `PlayRun.stepBy` reads a cursor before pending slices settle. Returning live enables only `input.sample` even though playback may suspend both that hook and `scenes.sample`.

## Goals / Non-Goals

Give every navigation route the correct origin, signed movement and service request. Restore the exact input sampler state on all exits. Keep the existing time budget, nearest-checkpoint policy and standalone player behavior. The policy for preserving a future suffix belongs to `separate-replay-from-takeover`.

## Decisions

### One ordered navigation path

`PlayRun` owns resources and forwards intents. `PlaySession` owns pending targets, queued actions, service readiness and cancellation. `Timeline` owns the actual replay cursor and snapshots. Capture the last committed position **before** constructing or resetting a player. Keep requested, intermediate and committed positions distinct.

A new absolute intent replaces a pending target and invalidates work associated with it. Settle the latest target before consuming a relative intent or starting playback. Compute single-step, negative and ten-step destinations from that settled value and apply the current mode's bounds. After a drag, publish panels and service follow once at rest or release. Reaching a target via a hot checkpoint, initial restore, retained start, exact tail or fault recovery goes through the same settlement path.

For Editor-controlled seeks, move publication of the final seek to the outer operation. Avoid double-counting notifications from inner player restores. Standalone `ReplayPlayer` calls retain their observable notifications. Retain local preview reconciliation needed by renderers during sliced dragging. A real jump reports destination minus pre-jump step. A true no-op without invalidated state needs no additional jump.

### Preserve service ordering

| Situation                                | Result                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Same run and target already following    | Share the in-flight restore                                                                     |
| New target, run switch or disposal       | Cancel old work, clear obsolete step debt and ignore late callbacks                             |
| Current acknowledgement                  | Publish readiness and drain only the pending actions for that target                            |
| Refusal or timeout                       | Stay at the inspected position, clear queued live work, expose reason and permit explicit retry |
| Retry at the same position after failure | Renew the request epoch without inventing cursor movement                                       |

Preserve strict epoch checks at the server. Use the existing App timeline epoch mechanism for a new restore generation, including re-synchronization after failure. Bind follow responses to the owning run and request. A new same-position restore uses zero movement. Do not infer readiness from the presence of a panel or from releasing the pointer. A service wait blocks gameplay callbacks, with inspection still available.

### Suspend input by ownership

Let `@takten/core` expose registration and prior enabled state through its hook owner. `@takten/replay` uses the existing default list when omitted and validates every explicitly supplied name across App and reference before any changes. Keep ownership per App and hook so nested sampling or a replaced player cannot reactivate an outer suspension. Acquire before playback and release once on handoff, disposal or failed setup. Restore only a hook that was enabled on entry and has no remaining owner.

Use this same mechanism for ghost baselines and both dev resume paths in `packages/tools/build/src/runtime/hotReload.ts`. Remove the Editor's hard-coded single-hook reactivation and redundant unconditional enabling. Catching missing-hook messages or unconditionally enabling defaults loses the previous state. Keep the work outside per-step execution, with synchronous cleanup for pure replay and scoped cleanup for hosts.

## Risks / Trade-offs

- A slice can expose partial state. Exercise 153 to 8 followed immediately by -1, superseding drags, and failure during seek. Check the 600-to-590 checkpoint budget.
- An early response can unlock the next run. Include an old delayed acknowledgement, a refused retry and disposal during follow in the real service fixture.
- Scene input can be silently lost. Assert completion of an actual `requestSceneChange` on the next step after playback and after ghost sampling, including games with no input plugin.

## Migration Plan

Introduce reversible hook ownership and ordered navigation across all callers together. Track the existing standalone player tests and dev-resume notification contract. Keep current recording bytes and portable game targets. Roll back paired lifecycle changes together if an owner leaks. Preserve strict service validation in either direction.
