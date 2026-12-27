# Design

## Context

The regional directory owns the token, refresh lock, selected origin and typed result failures. Prediction observations follow a teammate and may end before a player opens a recap. The local development lobby owns a separate guest session.

## Goals / Non-Goals

Expose completed personal records over authenticated HTTP for Web and local play. Keep selector semantics, storage, disclosure and UI in Suncrest. Simulation, input commands and snapshot packets stay independent of page size.

## Decisions

- Extend `RoomDirectory.result(matchId, page?)` in `@takten/api-client` with a page resource under the existing result path. A distinct route preserves the typed request of ordinary callers. `@takten/server` authenticates both routes and dispatches page requests only to a configured handler. Ordinary settlement polling continues to use its pending window. Completed pages can be served during this window.
- Suncrest associates the authenticated player with the frozen room roster. A completed life freezes damage aggregates, authorized identities and the actual credited killer. Combat visibility is evaluated from each participant's own perspective. Each damage page contains up to 32 records and full-life totals. The selector identifies a life and offset or the caller's settled squad. Reading a record cannot grant visibility of a hidden entity or position.
- Persist projected pages with the player's ordinary result in the existing settlement transaction. Scope live data to the room and hand reads over to stored pages at teardown. Keep development pages readable through the bundled server's lifetime. The development API authenticates with its existing guest session.
- Keep HTTP effects in the connection scope. The HUD reads the current page synchronously, shows a loading or failure state, and ignores obsolete completions after disconnect, navigation or a new life. The offline HUD continues to read its local world. Squad statistics come from the authoritative team projection.

## Risks / Trade-offs

- A new request can race settlement. Publish immutable pages before closing the simulation and commit them with the terminal result. The client accepts a terminal baseline or recovers the squad page when the room closes first. Both paths project the same team members, statistics, placement and settlement step, and a late completion cannot overwrite the finished view.
- An observer could inherit a teammate's view of an enemy. Freeze disclosure before switching observers and scope every page to the owner.
- Long matches can produce many records. Page and persist all records without an arbitrary history cutoff.

## Migration Plan

Apply the additive game migration before accepting rooms. Existing ordinary results stay readable. A match without archived pages reports an unavailable page. Older code can continue using the ordinary result table.
