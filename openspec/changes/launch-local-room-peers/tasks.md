# Tasks

## 1. Select and own a paired playtest

- [ ] 1.1 Add `--room-peers 2` to dev and expose `room_dev_start`, `room_dev_status` and `room_dev_close` with shared schemas and help. Compare accepted requests and errors for invalid counts, host, scene, missing entry, `--no-server`, services and revision selection.
- [ ] 1.2 Bind the launch to the authenticated project and scoped run owner. Exercise pinned session and saved inputs, concurrent starts, idle expiry, cancellation and a foreign handle. Verify bounded output and complete cleanup including an opening run.
- [ ] 1.3 Reuse the supervised child, server-ready IPC and existing proxy. Verify port zero, custom route prefixes, the post-bind dev origin, one current backend, invalid IPC rejection and ordinary single-view dev behavior.

## 2. Drive two real clients

- [ ] 2.1 Serve the paired entry with two independent Web game instances. Log in and match through the game's real API, negotiate both WebSockets and verify two authenticated subjects in the same room incarnation on distinct seats. Fail and release a pair with a reused identity or different room.
- [ ] 2.2 Derive the A/B labels, committed seat, room, selected protocol and readiness display from current session evidence. Compare CLI and MCP observations with both game views. Verify a socket open alone cannot mark a player ready.
- [ ] 2.3 Route device input by focus and clear held actions on transfer. Drive different movement and fire commands in a Frostline duel, verify each actor responds only to its own input and both clients observe the same committed outcomes.
- [ ] 2.4 Close B's real bridge during play and resume within grace. Verify continued A progress, an independent fresh ticket, the original B actor, a complete baseline and no stale trigger or late-close effects. Document the single-URL workflow and run it from the normal project entry.

## 3. Verify restart and authority boundaries

- [ ] 3.1 Replace a backend during an upgrade, fail an engine restart and start again on the advertised address. Verify rejection of old routes, tickets and callbacks, truthful restart errors, no orphaned processes and a single current pair.
- [ ] 3.2 Exercise shutdown during login, upgrade and recovery. Check cleanup of both views, pending work, ports, ephemeral credentials and mounted routes. Verify explicit empty credentials fail and secrets stay out of logs, URLs and reports.
- [ ] 3.3 Exercise synchronized playback and an authorized observer. Verify read access and denial of takeover, writes, disconnect and closure. Build Web, WeChat and Douyin releases and inspect their graphs for dev-only code and local configuration.
- [ ] 3.4 Rehearse removal of the paired option with ordinary dev and saved replay behavior intact. Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive`.
