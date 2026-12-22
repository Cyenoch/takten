# @takten/build

Builds, serves, runs, tests, and audits Takten projects.

## Public Entrypoints

| Entrypoint                                                                                                                                                                                                 | Purpose                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@takten/build`                                                                                                                                                                                            | Tool host build/asset/audit plugins (`buildTools`), bundling, dev server, and headless runners.                                                                                                                                                                                  |
| `@takten/build/play`                                                                                                                                                                                       | Browser/WebView playtest and screenshot scenario API (`PlayedGame`, `defineScreenshotScenario`, `openPlayHost`, `takeScreenshot`, `captureScreenshot`, `loadScreenshotScenario`, `resolveScreenshotOutPath`). Mapped into consuming project tsconfigs (`.takten/tsconfig.json`). |
| `@takten/build/testing`                                                                                                                                                                                    | In-process headless test runner (`createTestGame`, `GameRun`) for `bun test`. Mapped into consuming project tsconfigs.                                                                                                                                                           |
| `@takten/build/tsx-preload`                                                                                                                                                                                | Bun runtime/test preload registering Takten's compile-time TSX auto-reactive transform for `bun test`. Mapped into consuming project tsconfigs.                                                                                                                                  |
| `@takten/build/runtime`                                                                                                                                                                                    | Game runtime app bootstrap (`createGameApp`, `startGame`).                                                                                                                                                                                                                       |
| `@takten/build/atlas`, `@takten/build/audit`, `@takten/build/images`, `@takten/build/messages`, `@takten/build/navigation`, `@takten/build/overrides`, `@takten/build/subpackages`, `@takten/build/tables` | Built-in project build/audit plugins configured in `takten.json`.                                                                                                                                                                                                                |
| `@takten/build/content`                                                                                                                                                                                    | Content-hash helper for generated run metadata.                                                                                                                                                                                                                                  |

## Project snapshots

`captureBuildInputs(root, select)` in `@takten/build` returns a private project host and a receipt in the caller's Effect `Scope`. Supply the authenticated session snapshot as an effect, or omit `select` to capture saved files. Capture verifies the input paths and bytes around selection, applies accepted text and deletions, and keeps generated files and lazy asset reads in that scope. The receipt carries `source`, `revision`, `codeHash`, `contentHash` and `assetHash`.

`openPlayHost(dir)` captures saved inputs. Keep the scope open until the final frame, picture or query. Release builds use `savedBuildInputs(project)` and verify the staged build against the captured inputs before publishing.

## `@takten/build/play`

Use `@takten/build/play` in project tests and screenshot scenarios to launch a real renderer WebView, drive deterministic inputs (`actions`, `keys`, `keyEvents`, `pointer`, `tap`, `uiFocus`, `uiClick`), wait conditionally (`waitUntil`, `waitForText`, `waitForFocus`, `waitForScene`), inspect entities/UI trees, and capture PNG screenshots (`shot`, `picture`):

```ts
import { defineScreenshotScenario } from "@takten/build/play";

export default defineScreenshotScenario(async (game) => {
  await game.waitForText("Play");
  await game.uiClick({ focusId: "play-button" });
  await game.waitForScene("arena");
  await game.frames({ actions: { "move.right": true } }, 30);
  await game.shot("arena.png");
});
```

Or run `PlayedGame` directly inside an Effect `Scope`:

```ts
import { openPlayHost, PlayedGame } from "@takten/build/play";
import { Effect } from "effect";

const png = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* openPlayHost(import.meta.dir);
      const { game } = yield* PlayedGame.open(host, { width: 1280, height: 720 });
      yield* Effect.tryPromise(() => game.waitForText("Play"));
      yield* Effect.tryPromise(() => game.uiClick({ focusId: "play-button" }));
      yield* Effect.tryPromise(() => game.waitForScene("arena"));
      return yield* Effect.tryPromise(() => game.picture());
    }),
  ),
);
```

Closing the Effect `Scope` releases the WebView, ephemeral HTTP server, and project host even if a step or capture fails.

## `@takten/build/tsx-preload`

Add `@takten/build/tsx-preload` to `[test]` in `bunfig.toml` so `bun test` runs `.tsx`/`.jsx` UI views with the same compile-time auto-reactive tracking used by `takten dev` and `takten build`:

```toml
[test]
preload = ["@takten/build/tsx-preload"]
```

Or pass it on the command line via `bun test --preload @takten/build/tsx-preload`. New projects created with `takten new` include this `bunfig.toml` configuration automatically.

## Component Auto-Discovery

`@takten/build` scans project `src/**/*.{ts,tsx}` (excluding tests, `.d.ts`, `node_modules`, `dist`, and `.takten/`) with `@babel/parser` to discover exported `defineComponent(...)` and `defineTag(...)` declarations and their inline `authoring` metadata. Projects can omit `src/authoring.ts` completely, or keep a legacy `src/authoring.ts` alongside discovered components (merged cleanly, rejecting only distinct conflicting definitions sharing the same component name). Discovered component source files are tracked by type freshness (`detectStaleTypes`).
