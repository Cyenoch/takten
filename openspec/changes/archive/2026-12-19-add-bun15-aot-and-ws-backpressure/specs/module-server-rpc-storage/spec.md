## ADDED Requirements

### Requirement: WebSocket inbound message high-water mark

The Bun RPC protocol SHALL apply a soft per-connection inbound message high-water mark. It SHALL pause a socket only after an actually queued message reaches `maxInboundBacklog` and only when both `pause` and `resume` exist, then resume after draining to a low-water mark. Already-read frames MAY temporarily exceed the mark and SHALL drain in order; non-queued `Ping` messages SHALL NOT pause the socket.

#### Scenario: Queued messages pause at the high-water mark and resume after draining

- **GIVEN** a Bun RPC connection with `maxInboundBacklog` 8
- **WHEN** the client sends a valid frame carrying 8 requests
- **THEN** the protocol calls `pause()` once after enqueueing the eighth message
- **AND** after the dispatcher drains to one quarter of the limit, the protocol calls `resume()` once and returns all 8 responses in wire order

#### Scenario: Pings do not count toward the queued high-water mark

- **GIVEN** an idle Bun RPC connection with `maxInboundBacklog` 8
- **WHEN** the client sends a frame of 8 `Ping` messages, a frame of 7 `Ping` messages plus 1 request, and then another request
- **THEN** the protocol returns 15 `Pong` messages and both responses in order without calling `pause()` or `resume()`
- **AND** closing the client completes server-side connection cleanup

#### Scenario: Already-read frames may temporarily exceed the soft high-water mark

- **GIVEN** a Bun RPC connection with `maxInboundBacklog` 8 and 6 requests already queued
- **WHEN** an already-read frame carrying 2 `Ping` messages and 6 requests is processed before the dispatcher drains
- **THEN** the protocol accepts all 6 requests without `1009`, pauses once at 8 queued messages, dispatches all 12 requests in wire order, and resumes afterward
- **AND** a later request still succeeds and closing the client completes cleanup

#### Scenario: Socket without a complete pause/resume pair keeps working

- **GIVEN** a Bun RPC socket object missing `pause`, missing `resume`, or missing both
- **WHEN** the client sends a valid batch reaching `maxInboundBacklog`
- **THEN** every queued message is dispatched in order without pausing or raising an error

### Requirement: WebSocket inbound frame message cap

The Bun RPC protocol SHALL reject a single WebSocket frame that decodes to more than `maxInboundBacklog` messages with close code `1009` before validation or dispatch.

#### Scenario: Oversized multi-message frame is rejected

- **GIVEN** a Bun RPC connection with `maxInboundBacklog` 8
- **WHEN** the client sends one JSON array frame or one SchemaBinary multi-message frame carrying 9 requests
- **THEN** the protocol closes the socket with code `1009`, dispatches none of those 9 requests, and accepts a new connection afterward
