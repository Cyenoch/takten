# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for tasks 2.4, 3.3. The notes below preserve the original test results and any measurements still outstanding at closure.

## 1. Compile the regional public contract

- [x] 1.1 Add the public region configuration and typed directory schemas. Extend existing ticket conversion to cover the regional response and preserve split and server error contracts. Round-trip maximum uint64 through HTTP and reject malformed wire values at their fields.
- [x] 1.2 Compile selected origins and route prefixes in tools-host and build. Test missing or repeated origins, canonical duplicates, invalid ports, unsafe schemes, credentials and path aliases. Compare file, field, target and revision diagnostics through CLI and MCP check.
- [x] 1.3 Replace the starter parser with the shared origin selection. Preserve Web same-origin proxy and explicit headless tests. Check exact room URL equality in both mini-game environments without URL globals, and document separate HTTPS and WSS registration requirements.
- [x] 1.4 Move signing and provider config validation into the server. Exercise missing, empty, short, predictable, shared and partially configured secrets and mismatched public settings. Inspect generated references, diagnostics and client graphs for disclosure.

## 2. Bind admission to the verified region and principal

- [x] 2.1 Mount typed discovery, session, refresh, match, resume and authorized result handlers through the existing HttpApi and auth services. Verify full, draining and unavailable responses, enabled provider selection, denial across principals and a bounded pending result.
- [x] 2.2 Coalesce concurrent identical reservations using the room manager's capacity and seat rules. Race the last place, changed intent, expiry, cancellation, failed room preparation and roster lock. Verify one place, fresh single-use tickets and exact release counts.
- [x] 2.3 Generate only approved public URLs and enforce bound tickets during Upgrade. Test cross-region and stale-owner rejection, ordinary HTTP, query credentials, replay, expired tickets, duplicate offers, failed upgrade and subsequent valid admission. Verify the original seat survives failure.
- [x] 2.4 Enforce allowed HTTP and WS origins, body limits, no-store and redaction. Verify a browser preflight and denied origin, then exercise real Web, WeChat and Douyin authentication, binary upgrade and protocol selection. Record actual host coverage and any release blocker.

## 3. Bound recovery and integrate callers

- [x] 3.1 Connect the directory to one cancellable recovery budget. With TestClock exercise concurrent loss, one refresh, 429 and 503 delays, permanent 403/409/410, grace exhaustion, cancellation and region change. Verify no stale candidate opens or nested retry worker survives.
- [x] 3.2 Integrate the shared client with the starter and Frostline. Check transport and fence type assignments, typed HTTP and split failover regressions, same-room resume through installed baseline and a player's own result after closure. Remove duplicate conversion and per-game retry code.
- [x] 3.3 Build the server and Web, WeChat and Douyin clients. Verify a cn-only release, unavailable global selection and a matched configuration rollback. Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.

## Verification scope

The local tests cover real loopback HTTP, preflight, binary WebSockets and negotiated protocols on Bun. Both mini-game platform identities use the shared headless adapter without a global URL constructor. Their production HTTPS and WSS approvals, redirect behavior, provider login, Origin behavior and device subprotocol selection still require verification. The example uses placeholder public domains. The three-target audit reports two main-package size failures, deferred until the game migration. Matched release rollback and the repository-wide test run remain open.
