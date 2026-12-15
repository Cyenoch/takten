---
name: electrobun
description: Electrobun 2.x desktop apps (Bun main process, system webviews, native Dawn WebGPU). Use before writing or reviewing any code that imports `electrobun/*`, touches `electrobun.config.ts` / `hutch.config.ts`, or the engine's editor desktop shell; for `GpuWindow`, `WGPUView`, `<electrobun-wgpu>`, `webgpu`/`WGPU`; for typed RPC between Bun and webviews; native menus, dialogs, tray, windows; Hutch builds, unsigned releases, updates, Linux gaps. Training knowledge is v1-era and wrong for v2.
---

# Electrobun 2.x

Written against **v2.0.8** (tag `v2.0.8`, commit `3a618ef`, 2026-12-01). Paths below are relative to the Electrobun repo.

## Which source wins

The installed version's source wins over this skill and over memory:

1. The exact version is pinned in `hutch.config.ts` (`electrobun: { version }`) and in the `// @hutch` pragma, not in `package.json`. The npm package `electrobun` is only a bootstrap that downloads Hutch: every entry in its `exports` is `lib/moved.cjs`, which throws, and it ships no SDK and no types. We do not install it.
2. The SDK an app compiles against is TypeScript source in the core archive's `api/` folder. Hutch copies it to `.hutch/devkit/`; our type-check reads it from a verified archive without running Hutch ([build-and-release.md](references/build-and-release.md#type-checking-without-hutch)). Read the `.ts` files there. They mirror `package/src/` in the repo: `sdks/main/**` for `electrobun/main`, and `browser/**` for `electrobun/view`.
3. Without an install, read the repo at the matching tag (`git clone --depth 1 --branch vX.Y.Z https://github.com/blackboardsh/electrobun`) into a temp folder.

If something here disagrees with the installed source, follow the source and fix this skill. Lines marked **measured** come from one macOS arm64 machine (mostly single runs with Bun 1.4.5 and no Hutch build; the checks in `packages/tools/desktop/checks` use real Hutch builds). Linux results come from two arm64 VMs, Ubuntu 24.04 and Arch (Omarchy), both on Wayland desktops. Everything else was read in source. Windows, Linux x64 and a real X11 session were never run.

## Mental model

- **Bun main process, on a worker.** App JS runs in a `Worker`. Electrobun Core owns the OS main thread and its event loop (`package/src/launcher/main.ts`). Native callbacks are posted back asynchronously. `before-quit` handlers must be synchronous.
- **Webviews are separate browsing contexts.** System webviews by default: WKWebView (macOS), WebView2 (Windows), WebKitGTK 4.1 (Linux). CEF is optional (`bundleCEF`). Pages hold no privileged API; they reach Bun only through RPC.
- **GPU without a browser.** Dawn, via `bun:ffi`, draws into native `WGPUView` surfaces. A surface is either a whole `GpuWindow` or an `<electrobun-wgpu>` element laid out inside a page. See [references/gpu.md](references/gpu.md).
- **Imports.** Main: `electrobun/main` (subpaths `electrobun/main/<area>`; `electrobun/bun/*` is a deprecated alias). Pages: `electrobun/view`. Config types: `import type { ElectrobunConfig } from "electrobun"`.
- **Two config files.** `electrobun.config.ts` holds the app, build, runtime, release and per-OS settings. `hutch.config.ts` holds the Electrobun version pin, tasks and package manager.

## Rules for this repo

- AGENTS.md splits targets: the **editor and tools** are Electrobun-first. **Games** are Web and mini-games first, with desktop second. Runtime packages must not import `electrobun/*` or depend on anything only Electrobun has. Only `packages/tools/desktop` (`@takten/desktop`) imports it. Before designing a window, a channel or a render path, read `docs/plans/electrobun.md`: the editor page is a locked loopback page, its service is a child process, and native actions go page → service → shell.
- User decisions: no certificates (macOS gets an ad-hoc signature, Windows none, nothing is notarized); macOS, Windows and Linux are all fully supported, for the editor and for games; the frame rate follows the display, with no cap, and the fixed-step simulation does not change with it.
- Effect off hot paths (AGENTS.md). Render loops, input callbacks and per-frame messages stay plain functions.

## Security rules (from our audit of 2.0.8; each one is mandatory)

1. **Hutch comes from a verified archive.** Never run `electrobun init`, and never let the npm bootstrap fetch Hutch: a failed download or checksum falls back to an unverified `curl | sh` that also edits shell profiles. Hutch goes online once, for the first toolchain setup into our private `HUTCH_HOME`; everything it installed is compared with our recorded digests right after, and every later run has no network. Use `packages/tools/desktop/scripts/hutch.ts` and nothing else. Details in [references/build-and-release.md](references/build-and-release.md#getting-hutch-safely).
2. **Every webview is untrusted from the Bun side.** RPC has no origin check, and any non-sandboxed view can run JS in any other view, because `internalBridgeHandler` trusts the view id the caller sends (`sdks/main/proc/native.ts`; **measured**: it changed another window's page). So:
   - A non-sandboxed view loads only our own `views://` content, with an explicit `url`, `allowedProtocols: { views: true, appData: false }`, `navigationRules: JSON.stringify(["^*", "views://game/*"])` and a strict CSP with `frame-src 'none'`. Scripts stay strict (no `'unsafe-inline'`, no `'unsafe-eval'`); styles need `style-src 'unsafe-inline'` and **no hash beside it** (app-and-rpc.md, CSP).
   - Anything that can show remote content, runs project code, or shows HTML from a game or a user (this includes our editor page) gets `sandbox: true` **and** `allowedProtocols: { views: false, appData: false }`. `<electrobun-webview sandbox>` cannot set the second one (app-and-rpc.md).
   - A locked window is created with `url: null` and its rules in the **constructor**, then gets its listeners, then `loadURL(`${origin}/`)`. The rules name the exact origin: `JSON.stringify(["^*", origin, `${origin}/*`])`. Never `${origin}*`: it also allows `http://localhost:43101/` and `http://localhost:4310@evil.com/` (checked by running upstream's matcher).
   - **No webview event proves anything.** Page JS can forge every event of its own view through the event bridge, `did-navigate` included, also in sandboxed views (app-and-rpc.md, Events). Treat an event as a hint to try again; rely on native navigation rules and on an injected script that checks `location.origin` itself.
   - **An origin names an address, not the program behind it.** When the local service behind a locked page stops, another program can take its port. Drop the token, set the rules to `["^*", "about:blank"]`, load `about:blank`, and give a restarted service a new window and a port that no window of this run has used. A successful answer from the port proves nothing, so detect the stop with IPC, or with a connection that lives exactly as long as the server (plan, section 2.1).
   - RPC handlers are an allowlist of narrow actions, each decoding its input with Effect Schema. `Utils` file and shell functions are never handed through.
3. **No `Updater`** (no signature check, and the hash is optional) and **no Insights**. The config defaults enable it, so write `release: { updateAuthority: "none", generatePatch: false }`. Both classes also hang off the default export of `electrobun/main`: use named imports, and take the emitter from `electrobun/main/events`. An oxlint rule enforces this (plan, section 7.2).
4. **No certificates.** macOS bundles get one ad-hoc signature over the whole expanded app: `codesign: true`, `notarize: false`, `bundleMode: "expanded"`, and `ELECTROBUN_DEVELOPER_ID=-` set by our script (`-` means ad-hoc; it is not a credential). Never add signing or notarization credentials. Users confirm the first launch by hand ([build-and-release.md](references/build-and-release.md#signing-and-first-launch)).
5. Set `runtime.rpcTransport: "native"` in every config. The default `"websocket"` opens a localhost listener.
6. `@effect/platform-bun` does not go into `trustedDependencies`.

## Where to look

| Task | Read |
| --- | --- |
| Render with Dawn, GPU windows, the wgpu tag, input on GPU surfaces, adapter gaps | [references/gpu.md](references/gpu.md) |
| App layout, typed RPC, `BrowserWindow`/`BrowserView`, `<electrobun-webview>`, events | [references/app-and-rpc.md](references/app-and-rpc.md) |
| Menus, context menus, tray, dock, dialogs, clipboard, notifications, paths, screens, shortcuts | [references/native.md](references/native.md) |
| `electrobun.config.ts`, Hutch commands, dev loop, debugging, signing and first launch, updates, platform matrix, Linux gaps | [references/build-and-release.md](references/build-and-release.md) |

The upstream docs live in `docs/src/content/docs/electrobun/` (`apis/**`, `guides/**`, `guides/changelog/v2-*.mdx`). The templates in `templates/` (`hello-world`, `multi-window`, `wgpu`, `tray-app`, `react-tailwind-vite`) are runnable references.

## Pitfalls that bite first

- RPC requests time out after **1000 ms** by default (`package/src/shared/rpc.ts:188`). Set `maxRequestTime` per RPC or per call (`Infinity` disables it). Long work should reply at once and report progress with messages.
- RPC payloads are JSON only, with no binary (`BrowserView.ts:407`). Errors cross as a message string, not a typed value. Encode typed failures in the response.
- There is no save-file dialog in any SDK (`apis/utils.mdx:219`). `openFileDialog` resolves `[]` on cancel.
- On Linux there is no application menu and no context menu (`apis/application-menu.mdx:242`). Keep every action reachable from in-app UI or the command palette. The other Linux gaps are in build-and-release.md.
- On Linux, `showItemInFolder`, and the fallbacks of `openExternal` and `openPath`, build a shell command, so a folder name or URL containing `$(…)` runs (source). Start `xdg-open` yourself with the argument passed separately.
- `open-url` on a macOS cold launch is lost unless the listener is registered synchronously in the entry file, before any `await` (app-and-rpc.md, Events).
- `showMessageBox` returns a promise but is a synchronous native call (source): nothing else runs in the main process while the dialog is open. Do what must happen at once before you show it.
- `showMessageBox` joins the button labels with `,`, so a label cannot contain one (`sdks/main/proc/native.ts:2470`).
- Navigation rules cover the main frame only, and on macOS a navigation that becomes a download skips them and lands in Downloads (`native/macos/nativeWrapper.mm`, around 2240–2340).
- `openExternal` opens any URL scheme and `moveToTrash` takes any path (macOS source): check both before calling. For reveal and trash, take a project-relative path and check the text first: refuse empty paths and segments, `.`, `..`, absolute paths, `\`, NUL, `:` (covers `C:x`), and `.git` or `.takten` in any letter case. Then walk from the root with `lstat(path, { bigint: true })` on every segment, refuse links, and compare `dev` and `ino` with the real `.git` and `.takten`. Plain numbers lose precision on Windows file ids (plan, section 3.3).
- Native layers (`<electrobun-wgpu>`, `<electrobun-webview>`) sit above the page. Use `masks` for HTML that must show over them. On Linux, WebKitGTK views have no masks at all. On Windows, WebView2 ignores masks and passthrough on `<electrobun-webview>` unless the view uses CEF.
- GPU acquire and present block the Bun worker for most of every frame, and they run on the native main thread. Keep services out of a process that renders (gpu.md).
- `device.addEventListener("uncapturederror")` never fires, and error scopes are always empty. GPU errors appear only on native stderr.
- Electrobun RPC took about one 60 Hz frame per round trip (**measured**: mean 16.6 ms on both transports), against well under 1 ms for a plain loopback WebSocket. Use RPC for shell actions, not for streams or dragging.
- The launcher logs every URL it loads, including what follows `#` (**measured**, dev channel). Keep tokens, and codes that can be swapped for one, out of URLs.
- `sandbox: true` only removes RPC and Electrobun's full preload (so also drag regions, `<electrobun-webview>` and `<electrobun-wgpu>`). The event bridge stays. It is not an OS process sandbox.
- `hutch electrobun dev --watch` rebuilds and relaunches: state resets and it is not HMR. A page from a dev server belongs in a locked window, unlike upstream's `templates/react-tailwind-vite`.
