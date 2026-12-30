# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for task 3.4. The notes below preserve the original test results and any measurements still outstanding at closure.

## 1. Compose one scoped server

- [x] 1.1 Export `runRoomServer` and the typed directory from the Bun entry. Type-check prepared replication and ordinary starter configurations and reject a starter with a directory. Verify custom bundled composition and a Worker build with no Bun runtime imports.
- [x] 1.2 Build one manager, directory and API layer in dependency order. Admit two players through real HTTP and room upgrades using custom API and WS prefixes. Verify an oversized body is rejected before dispatch. Check one room identity, one prepared App, one simulation loop and one capacity count across both interfaces.
- [x] 1.3 Run the scoped startup hook once before manager creation. Verify migration and preflight error stages and resource lifetime through settlement. Fail each stage, bind an occupied port and interrupt startup. Check located failures, absence of readiness and successful reacquisition without leaked room or native resources.
- [x] 1.4 Gate readiness, liveness and discovery independently. Exercise a full host, loss and recovery of the configured database pool and private maintenance. Check 200/503 responses, no public control route, rejection of new matches and recovery of an eligible original player.

## 2. Complete shutdown and expose outcomes

- [x] 2.1 Connect signals, cancellation and maintenance to one awaitable bundled drain. Race repeated SIGINT and SIGTERM with opening, waiting and running rooms. Verify one cleanup, no late publication and port reuse after a clean exit.
- [x] 2.2 Join natural completion and drain at the manager's settlement boundary. Race a committed game result against shutdown and cancellation of a waiter. Check one persisted result per player, zero later steps and successful retrieval after restart.
- [x] 2.3 Carry shutdown failures through cleanup. Exercise the drain deadline, failed persistence and settlement timeout. Verify distinct close reasons, an unsuccessful process result on failure, released resources and no lingering listeners.

## 3. Migrate both public entries

- [x] 3.1 Replace starter port, secret, IPC, signal and indefinite wait boilerplate. Generate a clean `fullstack-rpc` project and verify direct start, ping, typed profiles, ordinary rollback setup, missing-secret failure, separate type environments and both clean signal exits. Run the documented starter commands.
- [x] 3.2 Send one current readiness message with the actual bound loopback port. Test misleading output, stale IPC, timeout, early exit and corrected replacement with the build supervisor. Verify API and upgrade routing and redacted diagnostics.
- [x] 3.3 Wire Frostline's declared server entry to the prepared branch. Cold-start a real duel through login, ready, simulation, settlement and drain. Verify retirement of game-specific lifecycle code and that the three client graphs contain no host modules.
- [x] 3.4 Rehearse the previous compatible entry and migrated storage, then run the server and three client builds, `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.

## Verification scope

The cold-start test builds the declared server and runs two headless clients over real HTTP and binary WebSockets, resumes the original seat, drains, restarts against SQLite and reads both authorized results. Tests cover SIGTERM and SIGINT on separate processes, concurrent drain waiters, cancellation during startup, a failed natural settlement, occupied ports and timeout cleanup. Pool health transitions use the injected health probe. The three-target client audit reports the deferred mini-game main-package limits. A previous-entry rollback rehearsal and the repository-wide test run remain open.
