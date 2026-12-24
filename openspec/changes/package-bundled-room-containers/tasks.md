# Tasks

## 1. Select and stage the export

- [ ] 1.1 Add `--room-container` and MCP `build_room_container` through the shared server build path. Publish help and input and output schemas. Check AOT conflicts, every other target, missing entry, session input, stale revision, output ownership and ordinary builds.
- [ ] 1.2 Extend the opted-in manifest with sorted runtime file evidence. Compare script, migration metadata, embedded documents, WASM and declared headless data against final bundle outputs and verify size and digest totals for repeated pinned builds.
- [ ] 1.3 Resolve the complete runtime closure in private staging. Test missing or altered files, duplicate names, escaping paths, symlinks, template collisions and unresolved runtime imports. Verify located failures and preservation of the previous output during cancellation or input changes.
- [ ] 1.4 Report the saved receipt, build identity, payload and release totals and template paths through text, JSON and MCP. Compare exports without a running Docker service and verify the result reports only generated files.

## 2. Generate portable runtime files

- [ ] 2.1 Generate a Dockerfile and deny-by-default ignore rules from the validated manifest. Check literal path handling, exec-form launch, the pinned Bun runtime, non-root user and exact allowlist. Inspect image contents and history for extraneous files or sensitive values.
- [ ] 2.2 Generate `ROOM_RUNTIME.md` and `compose.room.yaml` with the active settings, runtime-only secret references, writable mount requirements, health and stop budgets. Validate the rendered service with test configuration, a nondefault port and no deployment-specific labels.
- [ ] 2.3 Exercise the generated launcher with absent credentials, a read-only database location and a valid writable volume. Verify failure context, no premature readiness and successful non-root persistence.

## 3. Qualify the actual image

- [ ] 3.1 Build from the isolated exported context for the starter and Frostline. Record the runtime digest, architecture and effective user. Start with no workspace, dependency tree, warm cache or outbound downloads. Verify real HTTP and WS admission and the first committed room step against the ordinary bundle.
- [ ] 3.2 Check collision, navigation and WASM identity and the migrated database on a cold launch. Exercise SIGTERM during a real room, verify healthy liveness with unavailable readiness, blocked admissions, one persisted result, clean exit, port release and recovery after restart.
- [ ] 3.3 Force settlement beyond its deadline. Verify a bounded failed result and no false image qualification. Rehearse restoring the prior matched server and client release with readable storage.
- [ ] 3.4 Compare ordinary JavaScript, standalone AOT, Worker and all three game builds for isolation. Run `bun run check`, `bun run test` and `openspec validate --all --strict --no-interactive` and retain separate export and image evidence.
