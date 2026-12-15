# Menus, tray, dialogs, files, screens (v2.0.8)

`S/` = `package/src/sdks/main/`, `D/` = `docs/src/content/docs/electrobun/`. All of these are imported from `electrobun/main`.

## Menu items

`{ type?: "normal", label, action?, role?, data?, submenu?, enabled?, checked?, hidden?, accelerator?, tooltip? }` or `{ type: "divider" }` (`ApplicationMenuItemConfig`, `S/core/menuConfig.ts`) is the type for the application menu, context menu and Dock menu. `role` and `action` are exclusive; a submenu parent has neither. The **tray** uses a different type, `MenuItemConfig` (`S/proc/native.ts`, `S/core/Tray.ts`): `type: "normal"` is required, and it has no `role` and no `accelerator`.

`accelerator` takes full combinations such as `"CommandOrControl+Shift+Z"` (`package/src/native/shared/accelerator_parser.h`, used on macOS and Windows). A bare key means Cmd on macOS and Ctrl on Windows. The upstream doc page that says "single key" is wrong. On macOS, roles set their own key equivalent when you give none (undo Cmd+Z, redo Cmd+Shift+Z, cut, copy, paste), so a role can take a shortcut before the page sees it: test which side handles it.

Roles are listed in `S/core/menuRoles.ts`: undo, redo, cut, copy, paste, selectAll, toggleFullScreen, minimize, close, quit, about, hide and others.

| API | Calls | Platforms |
| --- | --- | --- |
| `ApplicationMenu` | `setApplicationMenu(items)`; `events.on("application-menu-clicked", e => e.data.action)`, with `events` from `electrobun/main/events` | macOS, Windows. **Not Linux.** |
| `ContextMenu` | `showContextMenu(items)`; `"context-menu-clicked"`. Pattern: `preventDefault()` the page's `contextmenu` and RPC to Bun. | macOS, Windows (partial roles). No-op on Linux. |
| `Tray` | `new Tray({ title?, image?, template?, width?, height? })`, `setMenu`, `setImage`, `on("tray-clicked")`, `remove` | All. Linux (AppIndicator) has no raw icon click; GNOME needs the extension. |
| `Dock` | `isSupported()`, `setMenu`, `setBadge`, `setProgress(0..1 \| null)`, `on("dock-menu-clicked")` | macOS only |

## Dialogs, shell, clipboard, notifications (`Utils`, `S/core/Utils.ts`)

- `openFileDialog({ startingFolder, allowedFileTypes: "png,jpg" | "*", canChooseFiles, canChooseDirectory, allowsMultipleSelection })` → `Promise<string[]>`, which is `[]` on cancel. **There is no save dialog.** Choose a folder with this and take the file name in app UI.
- `showMessageBox({ type, title, message, detail, buttons, defaultId, cancelId })` → `{ response: index }`. Labels cannot contain a comma: the array is joined with `,` (`S/proc/native.ts:2470`).
- `openExternal(url)`, `openPath(path)`, `showItemInFolder(path)`, `moveToTrash(path)`. None of them filters its input on macOS: any URL scheme, any path. Parse and allow only `https:`, and check paths (SKILL.md, pitfalls) before calling. **On Linux do not call the first three with outside input:** `showItemInFolder` runs `system("xdg-open \"…\"")`, and the other two fall back to the same pattern, so `$(…)` in a folder name or URL runs as a command (`native/linux/nativeWrapper.cpp`, around 10990–11150). Start `xdg-open` without a shell instead.
- Clipboard: `clipboardReadText`/`WriteText`, `clipboardReadImage`/`WriteImage` (PNG bytes), `clipboardAvailableFormats`, `clipboardClear`.
- `showNotification({ title, body, … })` goes through the normal macOS permission prompt, as does `Dock.setBadge`. Click callbacks (`onNotificationClick`) are macOS only. Linux uses `notify-send` (package `libnotify-bin`).
- `quit(code)` runs `before-quit` (which can veto), then exits gracefully. `process.exit` is routed through it.

## Files and paths

- Use Bun's file APIs (`Bun.file`, `Bun.write`, `node:fs`) in the main process; pages have no file access.
- `Utils.paths`: `home`, `appData`, `config`, `cache`, `temp`, `logs`, `documents`, `downloads`, `desktop`, `pictures`, `music`, `videos`, and app-scoped `userData`, `userCache`, `userLogs` (`<base>/<identifier>/<channel root>`). `PATHS` has only `RESOURCES_FOLDER` and `VIEWS_FOLDER` (`S/core/Paths.ts`). There is no `PATHS.userData`.
- `open-url` delivers associated files and custom URL schemes (`app.fileAssociations`, `app.urlSchemes`), on macOS only: the Linux handler is a stub, and JS registers the callback only on `darwin`. Register the listener synchronously at startup, or the URL that launched the app is lost (app-and-rpc.md, Events). `fileAssociations` supports `uti`, `role` and `rank`, so `{ uti: "public.folder", role: "Editor", rank: "Alternate" }` should accept folders dropped on the Dock icon (not run). Any website can trigger a custom scheme: treat what arrives as untrusted.

## Screens, shortcuts, sessions

- `Screen.getAllDisplays()` / `getPrimaryDisplay()` → `{ id, bounds, workArea, scaleFactor, isPrimary }`. There is no refresh rate. On Linux the `id` is the monitor's index, so it can change when a monitor is unplugged. `Screen.getCursorScreenPoint()`, `Screen.getMouseButtons()` (bigint bitmask), `Screen.captureRegion(rect)` (`S/proc/native.ts:3185+`). These have no doc page; read the source.
- `GlobalShortcut.register("CommandOrControl+Shift+K", fn)`, `unregister`, `unregisterAll`.
- `Session.fromPartition("persist:x")`: `.cookies.*`, `.clearStorageData(types)`.
- Windows: `win.setFullScreen(true)` / `isFullScreen()`. Multiple monitors: place windows with `setFrame` using `Display.bounds`.
