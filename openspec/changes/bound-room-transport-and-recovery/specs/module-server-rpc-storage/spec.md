# Spec Delta

## ADDED Requirements

### Requirement: Negotiated room socket admission

Production room connections SHALL use a binary WSS socket to an approved room origin and offer the single-use ticket and `takten.v1` as subprotocols. The selected protocol SHALL be exactly `takten.v1` before Hello. A connecting client SHALL retain at most one handshake intent and reject gameplay data. Diagnostics SHALL exclude credentials and raw protocol headers.

#### Scenario: Open on the three game hosts

- **WHEN** a web, WeChat or Douyin client opens with a valid room ticket, including a socket that opens before the adapter subscribes
- **THEN** one verified open sends one Hello, an exact binary view reaches the host and neither the URL nor emitted diagnostics contain the ticket

#### Scenario: Reject unsupported negotiation

- **WHEN** a host omits the selected protocol, returns an unexpected value, sends text or reports an asynchronous send failure
- **THEN** the connection ends once with a typed stage and safe reason, no unverified Hello or queued gameplay escapes and any pending reservation is retired

### Requirement: Truthful room transport accounting

Room sends SHALL distinguish acceptance, queued backpressure and failure. Delivery tracking SHALL count each accepted packet once. The host SHALL resume a backpressured peer only as capacity becomes available. Unobservable socket backlog SHALL be reported as unknown. An unsent reliable outcome SHALL trigger bounded recovery.

#### Scenario: Exercise every binary send result

- **WHEN** nonempty sends report positive bytes, a queued send, a drop or an exception
- **THEN** only the first two enter sent history, a drain never repeats the queued payload and the last two cannot acknowledge an unsent component
- **AND** a failed reliable result terminates that connection and the next authorized view contains its committed outcome

#### Scenario: Distinguish host capabilities

- **WHEN** one host reports zero buffered bytes, another exposes no byte counter and a Worker exhausts its per-step outbound allowance
- **THEN** the first reports zero, the second reports unknown and uses acknowledgement and state age, and the rejected Worker send counts as failed

#### Scenario: Maintain a predicted view without movement commands

- **WHEN** an authenticated player or observer receives an eight-part baseline over more than 150 ms on a host without a byte counter
- **THEN** the host can finish sending the frozen view within one second without waiting for intermediate receipts
- **AND** after installation, ordinary ping and pong headers can advance delivery while the client has no input to submit, including for distant changes
- **AND** a transport receipt cannot replace `baselineApplied`. If installation remains unacknowledged for one second after the tail, the host closes only that connection.

### Requirement: Bounded room traffic under pressure

Each room peer SHALL bound bytes, entries and queue age. Under pressure the sender SHALL prioritize control and reliable results and coalesce only replaceable state before submission. Exceeding inbound limits SHALL force resynchronization without partial publication. Exceeding reliable limits or remaining blocked for one second SHALL close the slow connection.

#### Scenario: Degrade and rebuild one peer

- **WHEN** one connection accumulates 4 KiB, exceeds 16 KiB and later falls to 2 KiB while its neighbour keeps up
- **THEN** distant updates yield first, ordinary deltas then pause, control and results keep priority and a fresh baseline precedes resumed deltas
- **AND** the healthy peer continues at its configured rate and an undrained peer closes within the stall limit

#### Scenario: Drain a transient queued write

- **WHEN** a predicted socket queues a baseline tail or delta and drains before reaching a pause threshold
- **THEN** control waits for drain, start uses the actual send tick, and the latest deferred change resumes without repeating accepted bytes or advancing the control generation
- **AND** a reset requested during the wait precedes its replacement baseline, and a permanently blocked write or missing receipt cannot leave an unbounded queue

#### Scenario: Hit queue limits independently

- **WHEN** the next item would exceed 64 inbound frames or 64 KiB per client, or 128 reliable outcomes or 16 KiB per recipient
- **THEN** each limit applies independently before retaining that item, a missed removal cannot leave an apparently current entity and the recovery view restores the authoritative result

### Requirement: Scoped room recovery and activation

Recovery SHALL use one cancellable retry budget per room and identity within the remaining grace period. A replacement SHALL validate its ticket, role, seat and Welcome against the intended match before promotion. Play SHALL resume only after complete baseline publication, event reconciliation, acknowledgement and a new control start. Terminal rejection or departure SHALL cancel outstanding work.

#### Scenario: Race a live switch with stale callbacks

- **WHEN** the current connection is active, a candidate fails its Welcome and a subsequent valid candidate succeeds
- **THEN** the failed candidate cannot displace the active view, only the successful candidate is promoted and late data or close events from earlier candidates cannot change it

#### Scenario: Recover after a cut

- **WHEN** a player loses connectivity for one to ten seconds within grace, several recovery signals coincide and the replacement receives a fragmented baseline
- **THEN** one recovery obtains a fresh ticket per attempt, the old view stays noninteractive until all fragments validate and the original seat, actor, inventory, active objects and results become visible together
- **AND** older events and held actions stay silent, newer events are released once in order and an eliminated player resumes in a result-only view

#### Scenario: Interrupt or abandon recovery

- **WHEN** a fragment times out, a player leaves during a ticket request, the host switches region or a permanent denial, expiry or match end arrives
- **THEN** an incomplete view never commits, only a recoverable failure with remaining budget can retry, and a terminal transition releases all sockets, timers, listeners and attempts even if an earlier response arrives later
