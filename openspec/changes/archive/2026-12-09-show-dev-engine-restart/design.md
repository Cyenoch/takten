## Context

The tools compare engine files with their startup content and reject incompatible authoring builds. The browser's generic reload waits for the page's load event to preserve a running game. That path cannot show the diagnostic if the game is still loading.

## Decisions

- Reuse the startup-content check for the browser bundle's inputs, including its loading screen and hot UI chunks.
- Send the restart diagnostic through the existing development event stream. Show it immediately with the existing error overlay and keep serving the last successful page's resources.
- Use the same diagnostic on new page requests. Allow a replacement server to recover existing browser tabs via the reload event, even when startup is still pending.
- The CLI supervises a child server and preserves its bound port across restarts. The child returns a dedicated exit code after the debounce and closes its scope first. A failed replacement exits and leaves the browser diagnostic visible.
- Recheck the engine on source changes while the diagnostic is visible. Restoring the startup sources cancels a pending restart and reloads the page.
