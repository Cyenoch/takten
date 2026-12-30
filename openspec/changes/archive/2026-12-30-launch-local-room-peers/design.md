# Design

## Context

`packages/tools/cli/src/commands/dev.ts` selects live disk development or a pinned preview. `packages/tools/build/src/devServer.ts` already starts the configured backend, resolves local services, issues an ephemeral signing secret when absent and proxies the configured routes. `wsProxy.ts` negotiates the upstream protocol and closes bridges on reload. Two game tabs can accidentally share a logged-in player.

## Goals / Non-Goals

Start one real local room and two separately controlled Web game views from one dev invocation. Preserve the ordinary game launch intent and the selected revision. Link impairment, input injection, performance timelines, bot orchestration and remote mutations are outside this P0 operation.

## Decisions

### One launch contract

Use `takten dev ./my-room-game --room-peers 2`. Absence selects ordinary development. P0 accepts exactly two. `@takten/cli` owns the flag, help, MCP Schema definitions, project selection and status formatting. `@takten/build` extends `DevServerOptions` with `roomPeers?: 2` and owns the paired page, scoped routes, backend generation and current status. `@takten/tools-host` supplies project identity, service approval, route registrations and the listening server.

The build package exports the peer and status schemas. The CLI defines the start input with the shared snapshot fields and the status and close inputs with the scoped run handle. A pinned copy supplies the effective service configuration. Use the original project root to look up service approval and Docker resources.

Expose `room_dev_start`, `room_dev_status` and `room_dev_close` using `defineTool` and the existing snapshot fields. Start returns a scoped handle, the local paired URL and current status. Status is a bounded read of the current pair. Close releases the owned run and reports completion. Authenticate and scope handles to the current project and controller. Use `ScopedRuns` with the playtest lifetime and concurrency limits, including opening and closing runs. An observer can read authorized redacted status only. Reuse existing permission checks for launch and close. Handle MCP interruption and server shutdown through scope disposal.

Validate before side effects. Require a configured bundled room entry, compatible two-player launch and loopback host. Reject `--no-server`, unsupported counts, incompatible scene selection, conflicting prefixes and unavailable revisions with located errors. Honor `--no-services`, existing service approval rules and pinned session inputs. Release a partially opened run on failure. A plain disk session follows its watcher. A selected snapshot stays pinned through lazy requests. The dev supervisor retains its restart address.

### Load a pair through the normal game path

The owner receives a single-use launch code in the URL fragment. The shell removes the fragment and exchanges the code for an in-memory owner session and a generation-specific controller credential. Require both credentials and the exact origin for control requests. Scope the HttpOnly view cookie to the paired routes. A trusted host starts an observer with `--room-observer`. A user-private record keyed by canonical project root and run enables authenticated status reads across local MCP processes. Remove the record when the run closes.

The dev URL serves one paired page. One navigation loads A and B as separate game browsing contexts from that same revision, each with its own App, platform, in-memory session, input focus, directory connection and prediction history. Keep local labels outside game content. Use one active input owner per device, release held input and gestures on focus change, and send neutral commands while unfocused. Each instance reads its local device as player zero. Network control follows the host's committed seat binding. Never use a label or query parameter as a principal or seat claim.

A dev-only frame reports its own observed state to the parent through origin-checked messages. The parent publishes the validated pair to the scoped status route. Bind every report to the expected child window, parent origin and active generation. Expose a local reconnect action for each label only to the paired controller. It closes that client's current proxy bridge and reuses normal recovery. Status reporting cannot issue a network command.

Use the existing backend child and game routes. `server.entry` receives the minimal dev environment, `HOST=127.0.0.1` and `PORT=0`. The parent validates the current child's `takten:server-ready` message. Since the outer listener can acquire its port later, send its actual loopback origin to the current child over private dev IPC once bound. Require the opted-in bundled server to acknowledge that origin and generation over IPC before enabling admission. A missing or mismatched acknowledgement fails startup. Use that origin for the dev manifest and generated public room URLs. The child never waits for this information to send its own listener readiness. Reject a stale generation or non-loopback address. Do not derive the origin from an arbitrary request header.

Run the ordinary enabled guest or configured login flow twice under isolated dev data. Use fresh authenticated subjects, separate match request IDs and one dedicated waiting room with two human slots. The project's normal match policy groups the pair in this isolated local process. Hold roster lock until both resources report ready. Require the same room incarnation and negotiated protocol with distinct committed seats. Fail the pair on a mismatch. The proxy forwards the HTTP and WS prefixes, ticket subprotocol offer, selected `takten.v1` and binary messages. No second backend, fake account, bypass route or in-memory transport participates.

### Report observed state and reconnect one participant

Show A and B, each committed seat, common room ID, selected protocol and readiness in the development shell. The proxy reads the authenticated subject, room incarnation and seat from the upstream upgrade response and keeps them private. Bind the observed client phases to that connection. The game transport reports the assigned seat, completed baseline installation and control handoff in order. An HTTP response or socket open alone cannot indicate play. Validate the reporting context, origin and generation. Keep messages bounded to the status fields. A disconnect test closes one live bridge locally. That client follows the normal resume path with a new ticket and its original authenticated session. The other game continues. There is no persistent control in game code.

Keep signing keys confined to server processes. Preserve explicit environment and dotenv precedence including invalid empty values. Only missing settings may receive ephemeral development credentials. Issue independent session and ticket material through the real API. Keep credentials out of view URLs, local storage, page messaging, output, captures and logs. Constrain each scoped route to the current generation. End the old view's claims before installing its successor.

### Close all owned work

Keep the parent subscribed to lifecycle events. On restart remove both frames and wait for explicit readiness to mount fresh views. A failure renders the error for both peers. End-of-run or sustained stream loss unloads the pair.

On backend replacement invalidate the old generation first. Cancel admission, listener registrations, pending upgrades, reconnect attempts and timeouts. Detach both game views, close registered bridges and reap the child before advertising its replacement. Late IPC, fetch, Upgrade and close callbacks cannot mutate the new run. Renew the pair and retire old scoped routes even when the public dev address is reused. Preserve the supervisor's restart instruction on failure. Let valid art-only reloads follow normal hot reload. A cancelled launch or owner shutdown also releases the outer listener, pinned resources and temporary state.

Effect 4.2.0 Scope owns dev server I/O, listeners, cancellation and subprocesses. Reuse the existing controller, restart serialization and proxy. The game advances via the room's single scheduler with fixed steps, Arena commands and seeded simulation. Keep status and view focus out of rollback state. Synchronized and remote playback cannot take over, edit or issue live writes. Web, WeChat and Douyin releases exclude the paired page, dev IPC, local credentials and test actions. Production uses trusted binary WSS. Only the scoped loopback session uses WS.

## Risks / Trade-offs

- A shared browser profile can merge identities. Isolate each instance's session in memory and verify distinct subjects and seats at the host.
- A restart can finish during a pending upgrade. Fence the bridge on the existing process generation and await disposal before advertising the replacement.

## Migration Plan

### Developer workflow and boilerplate removed

Replace manual duplicate tabs, separate local server commands, copied tickets, per-game seat switches and reconnect buttons with the paired dev URL. Keep project login, match and control rules in the normal game entry. Document the command and MCP operations beside the existing dev and playtest tools.

### Revert boundary

Stop the owned pair and invalidate its routes before reverting the CLI and MCP options, build page, proxy handoff and dev entry together. The ordinary single-view dev path and existing saved recordings require no data conversion.
