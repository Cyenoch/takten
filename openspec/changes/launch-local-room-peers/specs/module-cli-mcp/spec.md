# Spec Delta

## ADDED Requirements

### Requirement: Paired local room launch through development tools

`takten dev --room-peers 2` and MCP `room_dev_start` SHALL select two Web peers, one real bundled backend and one loopback development URL for a single project revision. The tools SHALL validate the request before launch, respect service permissions and expose the same launch and readiness evidence.

#### Scenario: Start a pair on a selected revision

- **WHEN** an authorized developer starts a two-player project through either entry and opens the returned URL
- **THEN** both views use the selected project, launch intent and revision, one backend serves the configured HTTP and WS prefixes and both clients reach the same playable room
- **AND** a pinned preview continues using its selected inputs after a later project edit

#### Scenario: Reject an incompatible request

- **WHEN** the caller chooses a count other than two, a non-loopback address, a missing server entry, `--no-server`, an unavailable revision or an unauthorized service start
- **THEN** the tool identifies the offending argument or project field, reports failure and leaves no new listener, child or peer
- **AND** omitting the option retains the ordinary development launch

### Requirement: Bounded local room handles and status

MCP SHALL expose `room_dev_status` and `room_dev_close` for project-scoped handles. Status SHALL report the selected revision, current generation, peer labels, observed phase, assigned seat, room and protocol as available. Ownership, cancellation, concurrency and idle limits SHALL apply through completion.

#### Scenario: Inspect from the controlling session and an observer

- **WHEN** the controller and an authorized observer read the same active pair, then the observer attempts closure or a foreign project presents the handle
- **THEN** both authorized reads agree on the current pair, observer closure is denied and the foreign handle reveals no peer details

#### Scenario: End an in-flight launch

- **WHEN** an authorized close, idle expiry, cancellation or tool shutdown races a pending login or WebSocket upgrade
- **THEN** both views, routes, credentials, pending work, child process and owned ports are released and the expired handle cannot revive them

### Requirement: Paired room restart isolation

A backend or engine restart SHALL invalidate the prior pair's routes, bridges and pending work before exposing a replacement. The development address SHALL remain reusable. Only the current generation may report readiness or accept an upgrade.

#### Scenario: Replace the backend during a handshake

- **WHEN** the developer triggers a restart after A connects and B's upgrade completes late
- **THEN** the old route and ticket cannot attach to the replacement, the stale callback cannot alter its status, and one current backend serves the new pair at the advertised development address

#### Scenario: Recover from a failed replacement

- **WHEN** the replacement cannot start and a later explicit launch succeeds
- **THEN** the failure is visible with no false ready peers or orphan process and the corrected launch can bind the same port
