# Polish Backlog

Features and bug fixes take priority. Polish notes from reviews are collected here to address in batches later; remove each item once done.

## Engine: Editor Schemas (2026-12-03)

- The engine change baseline is only reliable for CLI entry points; embedded hosts (including game-project `bun test`) that load engine modules before importing tools will not detect mid-process edits.

## Engine: Remote Asset Directory (2026-12-03)

- Remote directory pruning deletes by lowercase manifest names; on case-insensitive filesystems, manually renaming a generated `.png` to `.PNG` causes the next prune to delete it. Additions already check actual disk casing; deletions should do the same. Only triggers when manually editing the generated directory.
- On legacy uppercase-extension manifest errors, recovery instructions tell users to delete the entire `dist/<target>-remote` directory, which would wipe user-placed files there; update instructions to delete only engine-managed files.

## Engine: Asset Rename (2026-12-03)

- Once a rename has already taken effect, if cleaning up backups inside `.takten/` fails (e.g., read-only directory), the request still reports rename failure. It should report rename success with a separate cleanup warning. Only occurs on permission errors.
- Upload route checks duplicate names using all-lowercase comparison. On case-sensitive filesystems, uploading `A.png` and `a.png` together appends an extra suffix to one even though `asset.add` accepts both names. Switch to `ProjectFiles.sameName` (`tools/editor/src/fileRoutes.ts:91`).

## Engine: Desktop Sandbox & Archive Provenance (2026-12-04)

- After `hutch clean` removes contents and `.lease`, if deleting the now-empty directory fails (unwritable parent directory), the next cleanup skips that empty directory. Only occurs with abnormal parent permissions.
- Provenance metadata in archives (commit, dependency versions) reads the current checkout and installed packages; saving report A, switching commits or updating dependencies, and then archiving records the newer provenance. Normal CLI flow archives right after building, so this does not occur in practice.
- `takten upload` temporary snapshot directory: if the process receives `SIGTERM` in the few milliseconds between `mkdtemp` creating the directory and registering the exit cleanup handler, an empty directory remains.

## Engine: TS7 LSP (2026-12-04)

- When the host event loop stalls for a long time, a reply already written by `tsc` may sit unread while the deadline callback fires first, causing a false timeout. Not reproduced under normal load.

## Engine: Asset Rename Rollback Path (2026-12-04)

All items below occur only during rename **rollback** (reference write failure or external save triggering `FILE_CHANGED`) combined with a concurrent external save elsewhere; not hit in normal usage.

- Rollback only rewrites files whose own rollback write failed; an externally added `blob.png` reference in a third scene survives rollback, and choosing "Keep Editor" can save a dangling reference to a nonexistent file.
- When a data file contains both old and new keys, translation skips the entire file, leaving another independently added reference saved under the new path.
- Rollback treats every externally added reference to the target name as the same asset and reverts all of them to the old name without per-item selection.
- **Glue code, needs redesign:** `takeRenamed` (`tools/session/src/documents.ts:1309`) runs a normal merge against synthesized disk text and swaps back to real disk text; choosing per-location "Keep Disk" reads raw values and saves the new name. Rollback recovery needs one unified rule defining what references point to and what each conflict option saves.
- Pre-commit project-wide scan drops the list of unreadable folders; an external process saving between scan and commit can still slip through (cross-process atomic commit is not possible).
- Measured scan overhead: 42 documents (~56 KB), guard median 1.2 ms, p95 1.4 ms.

## Engine: Editor Schemas (2026-12-04)

- Branching on `import.meta.env.PLATFORM` inside `authoring` evaluates as `web` in the page and `headless` in the session, yielding different command tables on each side. Only happens when authoring explicitly branches on platform; docs should state that authoring must not branch on platform.
- Replay code hash: creating a new file after hashing and before bundling that changes import resolution (e.g., adding `shared.ts` to shadow `shared/index.ts`) leaves the hash stale.
- `createTestGame` (native Bun tests skip platform suffixes) and headless run different code yet produce the same recording hash.

## Engine: Effect Phase 1 (2026-12-04)

- When mini-game startup aborts midway and the Scope closes, an in-flight native `saveFile` cannot be cancelled and writes the completed download into cache after close; the file itself is intact and reusable on next launch (`platform/src/minigame/fileStore.ts:74`).

## Engine: TS 7.1.1-rc Upstream Behavior Boundaries (2026-12-05 Verified Workarounds, Pending Integration into Production `ProjectLsp`)

The workarounds below are implemented in the standalone module `@takten/tools-host/contentMapper` (`controlledConfig.ts`, `diskScanner.ts`) and pass real `tsc --lsp` / `typescript/async` integration tests, and the `.scene` / `.prefab` / `.messages` extension migration (Phase 1) is complete, but **production `ProjectLsp` has not yet switched over** (`packages/tools/host/src/lsp/service.ts` still starts with `workspace.configuration: false` and `runExternalCode` disabled); enable once production `ProjectLsp` switches over and passes end-to-end acceptance:

- **`customConfigFileName` Snapshot `0→1` race**: After replying to `workspace/configuration`, `tsc --lsp` only queues `DidChangeCustomConfigFileName`. If the first `textDocument/didOpen` follows immediately, Snapshot `0→1` still resolves against the default `tsconfig.json` and may execute `contentMappers` declared there. Workaround: `packages/tools/host/src/contentMapper/controlledConfig.ts` performs full-closure static auditing first (`auditTsconfigContentMappers`), and before the first `didOpen`, uses fail-closed `warmupCustomConfigSnapshot` to wait for the `workspace/configuration` response and require a successful `workspace/symbol` barrier to commit Snapshot `0→1`; remove the warmup barrier once upstream TS 7 applies `customConfigFileName` atomically before the first `didOpen`.
- **`fileNotifications.changed` with `file://` URI causes Go panic and `snapshot.update` does not reload disk edits**: Passing a `file://` URI to `fileNotifications.changed` in TS 7.1.1-rc `typescript/async` panics the server (`invalid file URI: file://file%3A///...`), and calling `snapshot.update({ fileNotifications })` on an existing standalone snapshot does not reload modified files on disk. Workaround: `packages/tools/host/src/contentMapper/diskScanner.ts` enforces raw filesystem paths via `assertDiskFilePath`, rejecting `file://` URIs, and creates a fresh `api.createSnapshot({ openProjects })` per disk scan followed by immediate `dispose()`; re-check once TS 7 GA fixes this.

## Engine: Takten Standalone Extraction Round 1 Non-Blocking Review Leftovers (2026-12-05)

- **Include standalone benchmark and Node release adapter in checks:** `packages/ecs/bench-compare/compare.bench.ts` (standalone third-party ECS comparison benchmark with its own `package.json` dependencies) is currently excluded from the repo's 7-way `typecheck`; similarly evaluate adding static checks for Node release adapter `.cjs` files.
- **`enginePackages.ts` Windows path separator compatibility:** `packages/tools/host/src/enginePackages.ts` (`'/'` splitting in `isEngineSource` and `join(pkg.name, subpath)` producing backslash specifiers on Win32) currently runs only on POSIX; normalize to `posix` paths and specifier joining when verifying on Windows.
- **Polish legacy internal dual-side key names:** The following internal protocol/injection identifiers are consistent across readers and writers and do not affect functionality, and can be batch-renamed to a `takten` prefix later: replay magic/markers (`engine.run`, `engine.resume`), controlled LSP config names (`tsconfig.engine-lsp.json`, `engine-lsp`), desktop shell/editor injection slot (`globalThis.engineToken`), and dev hot-reload globals (`globalThis.engine` / `engineStart` / `engineHot`).
- **Handle checkout paths in docs generation:** `new URL(..., import.meta.url).pathname` at the top of `packages/commands/scripts/docs.ts` can switch to `fileURLToPath` to handle checkout paths with spaces or special characters.
- **Edits before watcher readiness are lost:** In `packages/tools/cli/src/cli.test.ts`, `"changing a plugin replaces its routes"` edits `plugins/text.ts` right after `startDev` returns and the first `/text` response arrives, intermittently failing locally (still returning `"one"`). Adding a 1.5 s wait before the first edit makes it pass 4/4, showing a gap on macOS between `watchFolder` starting and actually delivering events, dropping edits during that window. Make the watcher genuinely active before reporting "ready" (or do a baseline diff on startup) rather than sleeping in tests.
- **File-watcher tests time out under full parallel suite (cause TBD):** In a full `bun test` run (2026-12-05 local, 671 s), `watchStream emits real file changes` and `tools/session … wires ProjectDocuments into ProjectServiceKey watcher` timed out at the 2 s watch timeout while passing standalone; a connection to the watcher-readiness issue remains unverified.
