# Design

## Context

The paired controller owns authenticated WebSocket admissions, bridge lifetimes and a serialized status channel. Today a generation binds each player to the first room forever. The game alone knows when a final baseline or a result fetched after disconnection ends participation.

## Goals / Non-Goals

Keep the two live Web views and a single backend generation across matches. Matchmaking, ticket issuance, result validation, session closure and simulation remain game or server responsibilities. This feature runs outside simulation steps.

## Decisions

- Declare optional `PlatformApi.roomPlaytest` in `@takten/platform`. The existing paired Web observation wrapper in `@takten/build` provides `settled(roomIncarnation)` and interruptible `nextRound(pool)`. Only the game can distinguish a recovery refusal followed by result retrieval from a terminal failure. The first control mapping transfers input from the lobby to play. Losing live control suspends input through recovery, while a pending assignment can close with the lobby still in focus.
- Reuse the authenticated controller and ordered reports. Check settlement against the latest connection and its server-supplied incarnation, including after the bridge closes. Expose settled and waiting phases to the existing status consumers. The focused view can use its results and lobby after confirmation. An interrupted wait withdraws consent before the controller grants the next round.
- Compare the two opaque, game-supplied pool keys for equality. Resolve incompatible requests with `mismatch` for both views and clear both votes. Only matching votes with both bridges closed release the next round with `ready`. Publish the decision and request numbers over the existing event stream so both views can proceed even after a stream reconnect. Keep pool keys private to the controller. Keep each label's subject and retire previous incarnations. Recheck admission, protocol, seats, baseline and control for every new connection.
- Before either player installs a baseline, an admission holds a provisional seat. Identify the connection when the view starts its handshake. After the server confirms that a reservation has been withdrawn or rejected, the game closes its session and awaits `cancelled(roomIncarnation)` before queuing again. The controller retires that attempt for this round and checks the incarnation against any registered admission before releasing the bridge and seat. A socket close alone preserves the seat. The first baseline or settlement fixes the roster through recovery.
- Browser-only coordination would miss pending server upgrades and the lifetime of upstream bridges. A second actor system would duplicate the controller's serialized event handling and still need the same admission and bridge evidence. Effect interruption and the existing host messages cover the wait.

## Risks / Trade-offs

- Late callbacks could claim a later seat. Bind reports and upgrades to the generation and round, and check bridge identity during cleanup.
- A missing settlement leaves the peer in recovery. Require explicit game participation in the optional contract and surface rejected waits as platform errors.
- Cancellation races with the joint grant. Sequence each view's requests and bind withdrawals and results to the request they name. A committed grant remains valid only for its pool until admission.

## Migration Plan

Use the hooks in games that opt into paired rematches or support cancelling a provisional seat. Ordinary Web and packaged platforms require no setup. The host generates both views and the controller together. Restarting a development run clears its transient state.
