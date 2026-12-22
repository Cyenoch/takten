# Design

## Context

`Timeline.resume` currently trims future inputs. `Timeline.next` can automatically return to live mode at the end. `PlayRun.stepBy` can turn excess steps into new simulation. The existing requirement “The last frame and replay divergence” directs an earlier reproduced frame to discard later steps. This proposal replaces that policy explicitly and keeps the exact live-tail and divergence guarantees.

## Goals / Non-Goals

Make watching a recording safe by default and trying a different action deliberate and reversible. Preserve one original and at most one current attempt per session. A persistent branch tree, arbitrary merging of gameplay histories and network rollback redesign are outside scope.

## Decisions

### One action policy owned by PlaySession

Use a discriminated playback state with a selected recording and an explicit phase. The selected recording identifies original or attempt and whether an exact live tail exists. A pending seek or service follow carries its intended destination and permitted completion. Derive commands, labels, disabled reasons and input routing together. A new selection invalidates pending callbacks from the previous selection.

| User context                               | Play or pause                             | Forward step                         | Explicit alternative                                        |
| ------------------------------------------ | ----------------------------------------- | ------------------------------------ | ----------------------------------------------------------- |
| Live recording                             | Pause at a completed step                 | Pause and advance as permitted       | Open history                                                |
| Live pause, still at its own writable tail | Resume live                               | Record one new step                  | Open history                                                |
| History paused before the end              | Play recorded inputs                      | Advance within the recording         | Take over a verified frame                                  |
| Recorded playback                          | Pause                                     | Pause and step within the range      | Seek                                                        |
| History at the end                         | Replay from the first retained step       | Stay at the end                      | Return to the exact live tail if available                  |
| Waiting for seek or service                | Show the pending action                   | Follow ordered navigation policy     | Cancel or choose another valid target                       |
| Diverged or faulted                        | Keep inspection available on valid states | Stop at the trustworthy boundary     | Return to a saved live tail or an earlier verified position |
| Remote observation                         | Use the room's read-only navigation       | Respect the room's supported actions | Catch up through the room controller                        |

Entering history by dragging, jumping or stepping back protects the whole recorded interval, including its last step. Arriving at the latest position does not grant live input. An empty interval stays paused. F9, timeline Space, menus and buttons all enter the same action path. During continuous playback schedule recorded fixed steps using the presentation rate. A speed change affects scheduling only. Respect service synchronization and input capture, clear and hash order.

### Protect source and attempt

`Timeline` retains immutable source inputs, checkpoints, original cursor, exact tail snapshot and sandbox state within existing retention limits. Use an attempt-local suffix and independent checkpoint identity. Share immutable prefix data where possible. Never truncate the source to create an attempt. Returning restores its saved cursor and corresponding sandbox, then waits for synchronization. An explicit return to live uses the captured original tail. A verified offline import can start an isolated local attempt if the required state is present. A missing live tail cannot be used to resume the original.

A gameplay takeover at K records new input beginning after K. An explicit initial-value or step edit on the original opens an editing attempt, re-evaluates the recorded suffix and pauses at the inspected position. This preserves later input for comparison. Taking control of that attempt replaces only its future after an explicit decision. An initial edit requires an available start at zero. A step edit preserves checkpoints strictly before its boundary. Retain first observed divergence separately for the source and each attempt. Intentional edits need their own expected evidence.

### Keep promotion and authority explicit

`PlayRun` owns game and host resource lifetimes. `PlaySession` checks the action immediately before mutation. `@takten/replay` owns input replay and comparison. A paused attempt may edit permitted fields. Only selected eligible initial edits with valid source mapping enter one revision-checked command transaction. A step override or runtime-only object cannot be copied back implicitly. Initial entity operations need authored identities and an editable target.

For pending work, the existing leave flow covers restart, stop, return, replacement and import. Offer export or discard for attempt-only work and promotion for eligible changes. Returning after a clean experiment releases it. Retain pending work on cancellation or conflict. An attempt cannot silently replace another. Read-only remote viewing and two-player rollback retain their own controller boundaries. Live development services stay detached after history divergence. An explicit supported reconnect follows the existing service guard.

## Risks / Trade-offs

- A second history costs memory. Bound attempts to one, share immutable prefixes and drop derived checkpoints first. Refuse a new attempt if the protected source cannot be retained.
- A repeated input may cross the tail while service restore is pending. Clamp each historical request and discard excess work before synchronization.
- A reproducible final hash can conceal an earlier difference. Preserve the first mismatch after returning to a captured tail and display the trust state separately from cursor position.

## Migration Plan

Replace destructive resume and implicit tail advancement together with updated action labels and shortcuts. Update tests that intentionally encoded truncation. Keep existing recordings readable and route imports through protected history. The viewport redesign builds on this state policy. Desktop and browser Editor hosts share it. The game simulation and fixed-step input format stay portable. Any rollback must retain a guard against destructive ordinary playback.
