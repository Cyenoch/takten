# App structure, RPC, windows and views (v2.0.8)

`P/` = `package/src/`, `S/` = `package/src/sdks/main/`, `D/` = `docs/src/content/docs/electrobun/`.

## Layout

```text
electrobun.config.ts   app, build (mainProcess, bun.entrypoint, views, copy, mac/win/linux), runtime, release
hutch.config.ts        electrobun.version (exact), scripts (tasks), packageManager
src/bun/index.ts       main process (the folder name does not pick the runtime)
src/<view>/index.ts    one entry per build.views.<view>; emitted as views/<view>/index.js
tsconfig.json          upstream: "extends": "./.hutch/devkit/tsconfig.json"; ours: build-and-release.md
```

- `views://<view>/index.html` resolves under `Resources/app/views` (`build.copy` maps the html there). It is read-only. `appdata://` (reads `Utils.paths.userData`) is off unless a view sets `allowedProtocols: { appData: true }` (`S/core/BrowserView.ts:49-52`).
- `viewsRoot: "/abs/folder"` on a window or view replaces that root for it. **Measured:** a page built at run time into a folder outside the app bundle loaded as `views://editor/…`.
- `build.mainProcess` defaults to `"bun"`; the bundled Bun is pinned by the devkit (`P/shared/bun-version.ts`: 1.4.4 in 2.0.8). Cottontail is experimental.
- Vite or other bundlers run as their own task and copy `dist/` into views. Config plugins can't be functions, because the config is serialized (`D/apis/cli/build-configuration.mdx`).
- Electrobun's own preload always runs and provides the tags and the bridge. A view's `preload` runs after it. Bridges exist in the **main frame only** on macOS and Linux system webviews; iframes `postMessage` to the parent. In a WKWebView an iframe still sees `webkit.messageHandlers.*` (measured), but native code drops messages that are not from the main frame (`native/macos/nativeWrapper.mm:2736,2757`). Navigation rules do not cover iframes since 2.0.6, so give privileged pages a CSP with `frame-src 'none'`.

## CSP for a `views://` page

Put it in the first `<meta http-equiv="Content-Security-Policy">`: `views://` responses carry no such header (source, macOS). Start from `default-src 'none'` and keep `script-src` strict. For styles use `style-src 'unsafe-inline'` **without any hash or nonce**. Electrobun's full preload adds `<style>` elements at run time (overscroll, drag regions, the three tags; `P/preload/`), and so may the app. **Measured** in macOS WebKit through `Bun.WebView`: with a hash alone, or a hash next to `'unsafe-inline'`, a `<style>` added at run time is blocked; with `'unsafe-inline'` alone it applies. Setting `el.style.x` always works. Not run inside Electrobun.

## Typed RPC

Schema sides are named by **who handles** them: `bun.requests` run in Bun and are called from the page; `webview.requests` run in the page.

In this repo only the desktop **game** page (`bundledWindow`) uses Electrobun RPC. The editor page is sandboxed and has none; its native actions go page → service → shell (plan, section 3.3). This example is type-checked against 2.0.8, not run.

```ts
// shared/rpc.ts
import type { RPCSchema } from "electrobun/view";
export type GameRPC = {
  bun: RPCSchema<{
    requests: { setFullscreen: { params: { on: boolean }; response: { ok: boolean } } };
    messages: {};
  }>;
  webview: RPCSchema<{ requests: {}; messages: { fullscreenChanged: { on: boolean } } }>;
};

// main process
import { Schema } from "effect";
import { BrowserView, BrowserWindow } from "electrobun/main";
import type { GameRPC } from "./rpc";

const SetFullscreen = Schema.Struct({ on: Schema.Boolean });
const decode = Schema.decodeUnknownSync(SetFullscreen, { onExcessProperty: "error" });

const rpc = BrowserView.defineRPC<GameRPC>({
  maxRequestTime: 10_000,
  handlers: {
    requests: {
      // The static type is only a promise: the page can send anything. Decode first.
      setFullscreen: (input: unknown) => {
        win.setFullScreen(decode(input).on);
        return { ok: true };
      },
    },
    messages: {},
  },
});
const win = new BrowserWindow({
  title: "Game",
  frame: { x: 0, y: 0, width: 1280, height: 720 },
  url: "views://game/index.html",
  rpc,
  allowedProtocols: { views: true, appData: false },
  navigationRules: JSON.stringify(["^*", "views://game/*"]), // nothing else may load here
});
win.webview.rpc?.send.fullscreenChanged({ on: true });

// page
import { Electroview } from "electrobun/view";
import type { GameRPC } from "./rpc";
const rpc = Electroview.defineRPC<GameRPC>({
  maxRequestTime: 10_000,
  handlers: { requests: {}, messages: { fullscreenChanged: ({ on }) => console.log(on) } },
});
new Electroview({ rpc }); // construct before calling
await rpc.request.setFullscreen({ on: true }, { maxRequestTime: 60_000 });
```

- Source: `P/shared/rpc.ts` (`createRPC`, `defineElectrobunRPC`), `S/core/BrowserView.ts:652` (`BrowserView.defineRPC`), `P/browser/index.ts:337` (`Electroview.defineRPC`). `electrobun/view` does not export `defineElectrobunRPC`.
- Default timeout 1000 ms (`rpc.ts:188`). The timer starts when the transport hands the packet off.
- A handler that throws an `Error` reaches the caller as `error.message` only (`rpc.ts:457-465`). Return typed failures as data (for example an encoded `Exit`).
- `Electroview.defineRPC` also registers `evaluateJavascriptWithResponse`, so Bun can evaluate script in the page (it uses `new Function`, so a strict CSP blocks it).
- One RPC object per window/view. Pages can't call each other; route through Bun (`templates/multi-window`).
- **Transport.** By default (`runtime.rpcTransport: "websocket"`) the page connects to `ws://127.0.0.1:<port>/socket?webviewId=<id>` with a per-view token subprotocol. Payloads are AES-256-GCM with a per-view key (`S/core/hostTransportEncryption.ts`). On Windows, Bun → page messages use `evaluateJavascript` instead of the socket (`BrowserView.ts:33`). `rpcTransport: "native"` uses only native WebView messaging and no localhost listener; use it.
- **Speed (measured, macOS).** A round trip took 16.6 ms on average on both transports, and 100 parallel requests took 17–20 ms in total, so it looks like a wait for a frame; the cause was not found. A 1 MB payload took 17 ms (`native`) or 34 ms (`websocket`). A plain `WebSocket` from a `views://` page to a loopback `Bun.serve` took 0.2–0.4 ms, and 3 ms for 1 MB.
- **Loopback from a `views://` page (measured, macOS).** The WebSocket works and sends `Origin: views://<host>`, so the server must allow exactly that origin. With `Access-Control-Allow-Origin: views://<host>`, `fetch` (also with an `Authorization` header), `<img crossorigin>` into a WebGL texture, and module `import()` all work from `http://127.0.0.1`; without it `fetch` fails. A small `fetch` took 3.5 ms. The page is a secure context with WebGL2, `navigator.gpu`, `localStorage` and `navigator.getGamepads` present; an `AudioContext` starts suspended until a user gesture.
- **Limits.** 32 MiB per message and 64 MiB buffered; anything larger falls back to the native bridge (`P/browser/hostSocketLimits.ts`). Bun → page sends are batched (256 packets / 512 KiB / 8 ms turns, `BrowserView.ts:30-32`). Everything is JSON, so base64 any bytes, or let the page read `views://` and `appdata://` itself.

## Windows and views

- `new BrowserWindow({ title, url | html, frame: { x?, y?, width, height }, rpc, titleBarStyle: "default" | "hidden" | "hiddenInset", transparent, hidden, sandbox, renderer: "native" | "cef", navigationRules, preload })` (`S/core/BrowserWindow.ts:14-77`). A frameless window is `titleBarStyle: "hidden"`. Drag regions use the class `electrobun-webkit-app-region-drag` or CSS `app-region: drag`. There is no `partition` on windows.
- Extra views in a window: `new BrowserView({ windowId: win.id, url, frame, autoResize: false, partition: "persist:name" })`.
- Window methods: `show`/`hide`/`activate`, `minimize`/`maximize`, `setFullScreen`/`isFullScreen`, `setAlwaysOnTop`, `setFrame`/`getFrame`/`setSize`/`center`, `close`/`requestClose`, `webview`, `on(event, fn)`.
- `url: null` creates a window or view without loading anything. For locked pages: create with `url: null` and the constructor's rules, attach listeners, then `loadURL`. (Constructor rules are already installed before a first load from `url`; the order just avoids depending on when callbacks arrive.)
- `sandbox: true` with `allowedProtocols: { views: false, appData: false }` can be set on `BrowserWindow` and `BrowserView` from Bun (`S/core/BrowserWindow.ts:160-175`). `allowedProtocols.views` defaults to `true`.
- A `BrowserView` has no public way to move, resize or hide it after creation (`resizeWebview` and `webviewSetHidden` are internal, `S/proc/native.ts`). Only the tag tracks layout. **Measured** on macOS with the internal `resizeWebview`: a Bun-created view with `sandbox` and both protocols off docked at 60 fps, a mask showed HTML above it, and a 1 s endless loop in it stalled the host page by 13 ms at most. Shipping code must not call the internal function (plan, section 4.2).
- View methods: `loadURL`, `loadHTML`, `executeJavascript` (returns nothing; dropped if the view is not ready), `setNavigationRules(rules: string[])` (an **array**, unlike the constructor), `openDevTools`, `findInPage`, `remove`.
- Navigation rules are a list of globs: `*` is the only wildcard, `^` blocks, the last match wins, no match allows, and matching ignores case. The constructor's `navigationRules` option takes a **JSON string** (`JSON.stringify([...])`) and applies from the first load. For one origin write `["^*", origin, `${origin}/*`]`; `${origin}*` also matches longer ports and `origin@other-host`. To move a view to another address, call `setNavigationRules` first, then `loadURL`; on macOS both go through the same queue, so the order holds (source). `["^*"]` blocks `about:blank` too, so list it when you unload to it.
- `<electrobun-webview src=… partition=… sandbox masks=…>` puts a separate native browser view in the page layout. It is a native layer, so use masks. On Windows, WebView2 needs `renderer="cef"` for masks and passthrough. The main process sees each one through `BrowserView.on("created", fn)`. **Its `sandbox` attribute leaves `allowedProtocols.views` at `true`**: `webviewTagInit` passes no protocols (`S/proc/native.ts:3810-3850`; measured), so a docked tag breaks security rule 2. Use a sandboxed `BrowserWindow`, or patch the devkit to pass the option.
- **An `iframe` is a poor container for a game.** **Measured** in WKWebView: a cross-origin iframe that nobody had clicked ran at about 21 fps (not measured after a click), a same-origin one at 60, and an endless loop in the cross-origin iframe froze the host page for as long as it ran.
- **Measured** on macOS: a docked sandboxed tag with a loopback page ran at 61 fps, its loopback WebSocket worked, only the `eventBridge` handler was present, and a masked HTML panel showed above it.

## Events

`import events from "electrobun/main/events"` and `events.on(name, fn)` (upstream docs use `Electrobun.events` from the default export of `electrobun/main`, which our lint rule bans), or `win.on` / `view.on`. Handlers run synchronously; cancel an action by setting `event.response`.

- App: `application-menu-clicked`, `context-menu-clicked`, `dock-menu-clicked`, `open-url` (URL schemes and associated files as `file://`; macOS only, see below), `reopen` (macOS Dock click), `before-quit` (`{ allow: false }` cancels; not awaited).
- Window: `close`, `will-close` (`{ allow }`), `resize`, `move`, `focus`, `blur`, `keyDown`, `keyUp`.
- Webview, through `view.on(...)`: `will-navigate`, `did-navigate`, `did-navigate-in-page`, `did-commit-navigation`, `dom-ready`, `download-started`, `download-progress`, `download-completed`, `download-failed`. `new-window-open` and `host-message` are **not** in that union (a type error); they arrive only on the global emitter.
- **Every webview event can be forged by the page it belongs to.** `parseWebviewEventBridgeMessage` (`S/proc/eventBridge.ts`) and `isValidEventBridgeMessage` (`P/core/main.zig`) check that the claimed view id is the sender's, not the event name, and `webviewEventHandler` (`S/proc/native.ts:3462`) emits the result exactly like a native event. Run with forged input, the parser accepted `did-navigate`, `will-navigate`, `dom-ready`, `host-message`, `new-window-open` and `download-completed`. Sandboxed views have the bridge too; on macOS child frames are rejected. Never open a window, hand over a token or change trust because of an event or the URL in it.
- **`open-url` on a cold launch (macOS, source).** The native buffer lasts only until `S/proc/native.ts` loads, not until the app listens: that module calls `setURLOpenHandler` at load time (`:3063-3080`), which flushes the buffer into the emitter at once (`native/macos/nativeWrapper.mm`, `setURLOpenHandler`). The JS callback is queued, so a listener added **synchronously** in the entry file still gets it, and one added after an `await` does not. Import `electrobun/main/events` statically, make `events.on("open-url", …)` the first statement, only push the URL into an array, and have no top-level `await` in the entry or its imports. The native side also passes a pointer that may be freed before the queued callback reads it, so validate the URL and fall back to asking the user. (Not run.)
- To hand a secret to a page after load, run on each `did-commit-navigation` and each `did-navigate` (WebKitGTK drops the second after a blocked navigation): `executeJavascript("if (location.origin === <origin>) { const slot = (globalThis.engineToken ??= {}); slot.value = <token>; slot.arrived?.(slot.value); }")`. The page reads `slot.value`, or sets `slot.arrived` and waits, so either side may come first. Do not use `Promise.withResolvers()` in pages: WKWebView before macOS 14.4 lacks it, and Electrobun supports 14.0. The script's own origin check is what protects the secret. Repeat on every load, because a reload loses page memory. Stop when the service behind the page stops (SKILL.md, rule 2) and when the window closes: forget the token and remove the listener with ``events.off(`did-navigate-${view.id}`, fn)`` and the same for `did-commit-navigation`, because `BrowserView` has `on` but no `off`. The code is `packages/tools/desktop/src/shell/windows.ts`; **measured** in real windows on macOS and Linux, forged events included (plan check S4, part A).
- `runtime.exitOnLastWindowClosed` defaults to `true`. Set `false` for tray-only apps, and on macOS for apps that should stay open and answer `reopen`.
- `quit()` asks `before-quit` synchronously, then gives native shutdown 5000 ms. Finish saving before you call it: veto the first `before-quit`, save, then `quit()` and let the second one pass.
- There is no single-instance API (none found in source).
