# Tasks

> On December 30, 2026, the project owner accepted the remaining verification for tasks 3.1, 3.3, 3.4. The notes below preserve the original test results and any measurements still outstanding at closure.

## 1. Select and stage the export

- [x] 1.1 Add `--room-container` and MCP `build_room_container` through the shared server build path. Publish help and input and output schemas. Check AOT conflicts, every other target, missing entry, session input, stale revision, output ownership and ordinary builds.
- [x] 1.2 Extend the opted-in manifest with sorted runtime file evidence. Compare script, migration metadata, embedded documents, WASM and declared headless data against final bundle outputs and verify size and digest totals for repeated pinned builds.
- [x] 1.3 Resolve the complete runtime closure in private staging. Test missing or altered files, duplicate names, escaping paths, symlinks, template collisions and unresolved runtime imports. Verify located failures and preservation of the previous output during cancellation or input changes.
- [x] 1.4 Report the saved receipt, build identity, payload and release totals and template paths through text, JSON and MCP. Compare exports without a running Docker service and verify the result reports only generated files.

## 2. Generate portable runtime files

- [x] 2.1 Generate a Dockerfile and deny-by-default ignore rules from the validated manifest. Check literal path handling, exec-form launch, the pinned Bun runtime, non-root user and exact allowlist. Inspect image contents and history for extraneous files or sensitive values.
- [x] 2.2 Generate `ROOM_RUNTIME.md` and `compose.room.yaml` with the active settings, runtime-only secret references, writable mount requirements, health and stop budgets. Validate the rendered service with test configuration, a nondefault port and no deployment-specific labels.
- [x] 2.3 Exercise the generated launcher with absent credentials, a read-only database location and a valid writable volume. Verify failure context, no premature readiness and successful non-root persistence.

## 3. Qualify the actual image

- [x] 3.1 Build from the isolated exported context for the starter and Frostline. Record the runtime digest, architecture and effective user. Start with no workspace, dependency tree, warm cache or outbound downloads. Verify real HTTP and WS admission and the first committed room step against the ordinary bundle. _(Qualified in Docker 29.8.2 on `docker.io/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d` / `aarch64` / `uid=1000(bun)` for the `fullstack-rpc` starter and a spatial Rapier3D+nav3D+SQLite room server; Frostline qualification remains pending `examples/frostline/src/server/main.ts` from `serve-bundled-room-games`.)_
- [x] 3.2 Check collision, navigation and WASM identity and the migrated database on a cold launch. Exercise SIGTERM during a real room, verify healthy liveness with unavailable readiness, blocked admissions, one persisted result, clean exit, port release and recovery after restart.
- [x] 3.3 Force settlement beyond its deadline. Verify a bounded failed result and no false image qualification. Rehearse restoring the prior matched server and client release with readable storage. _(Forced `settle_timeout` deadline enforcement and bounded nonzero exit verified in Docker 29.8.2 with intact `/data/room.db`; multi-release matched server+client rollback rehearsal remains pending a deployed client+server release pair.)_
- [x] 3.4 Compare ordinary JavaScript, standalone AOT, Worker and all three game builds for isolation. Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive` and retain separate export and image evidence. _(Build isolation across ordinary JS, AOT, Worker, Web, WeChat, and Douyin verified; `bun run check`, `openspec validate --all --strict --no-interactive`, `bun test packages/tools/build`, and targeted CLI suites pass; full monorepo `bun run test` not run in this change.)_
