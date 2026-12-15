# Build, dev loop, signing, updates, platforms, Linux (v2.0.8)

`P/` = `package/src/`, `D/` = `docs/src/content/docs/electrobun/`. The full config type is `P/config/ElectrobunConfig.ts`, and the validator is `P/config/validate.ts`.

## `electrobun.config.ts`

```ts
import type { ElectrobunConfig } from "electrobun";
export default {
  app: { name: "Editor", identifier: "dev.example.editor", version: "0.1.0", urlSchemes: [], fileAssociations: [] },
  build: {
    mainProcess: "bun",
    bun: { entrypoint: "src/bun/index.ts" },
    views: { editor: { entrypoint: "src/editor/index.ts" } },
    copy: { "src/editor/index.html": "views/editor/index.html" },
    mac: { bundleMode: "expanded", codesign: true, notarize: false, icons: "icon.iconset" },
    // bundleWGPU: true per OS, only for apps that draw with Dawn
  },
  runtime: { exitOnLastWindowClosed: true, rpcTransport: "native" },
  release: { updateAuthority: "none", generatePatch: false },
} satisfies ElectrobunConfig;
```

- **Defaults we override:** `release.updateAuthority` is `"direct"`, `release.generatePatch` is `true`, `build.mac.bundleMode` is `"self-extracting"`, `runtime.rpcTransport` is `"websocket"`.
- Per OS: `bundleCEF`, `bundleWGPU`, `defaultRenderer`, `chromiumFlags`, and icons. macOS adds `codesign`, `notarize`, `entitlements`, `createDmg` and `bundleMode: "self-extracting" | "expanded"`. Windows adds `codesign` + `signing`, which we leave out. Linux adds `flatpak`.
- `runtime` keys end up in `build.json` and are read at run time with `BuildConfig.get()` / `getSync()`. `BuildConfig` also gives `channel: "dev" | "canary" | "stable"` and `isPackaged`.
- `scripts: { preBuild, postBuild, postWrap, postPackage }` are build hooks. Tasks for `hutch run` go in `hutch.config.ts`.
- `P/config/validate.ts` rejects only `build.bunVersion`, `build.bunnyBun` and an `electrobun` key in this file (that pin belongs in `hutch.config.ts`). The other v1 keys are gone from the type but are not rejected at run time: `targets`, `useAsar`, `asarUnpack`, `cefVersion`, `wgpuVersion`, `locales` (`D/guides/migrating-to-v2.mdx:213`). Type-check the config.
- The config can read `ELECTROBUN_BUILD_ENV`, `ELECTROBUN_OS` (`macos | win | linux`) and `ELECTROBUN_ARCH`.

## Getting Hutch safely

Do not install the npm package and do not run its bootstrap (`npm/electrobun/bin/resolve-hutch.cjs`). It looks for Hutch in this order: `ELECTROBUN_HUTCH_BINARY`, its own cache, a download, a global Hutch, and last `installHutch` (`:251-299`), which is an unverified `curl | sh` of `hutch.blackboard.sh/hutch/install.sh` and edits shell profiles. The GitHub release can be changed after the fact and npm has no provenance, so **our recorded digests are the trust anchor**.

`@takten/desktop` has one way in: `packages/tools/desktop/scripts/hutch.ts`. It reads the checked-in `hutch-digests.json`, the only list of archives, sizes and digests. Run it from the repo root:

```bash
bun run --cwd packages/tools/desktop hutch setup                        # once, online
bun run --cwd packages/tools/desktop hutch build <folder> --env stable  # no network
```

What it does, and what any change to it must keep:

1. **The Hutch binary is ours.** It comes from an archive whose size and SHA-256 are checked on every run, is unpacked into a new folder for that run, and is started directly.
2. **No inherited environment.** Hutch gets `HOME`, `USER`, `TMPDIR`, `LANG`, a `PATH` of system folders, `HUTCH_HOME=<private folder, 0700>` (never `~/.hutch`) and `HUTCH_NO_UPDATE_CHECK=1`; offline also `DASH_RELEASE_OFFLINE=1`; on macOS `ELECTROBUN_DEVELOPER_ID=-` (ad-hoc, see Signing). `HUTCH_ELECTROBUN_DEVKIT_ROOT` is not needed, because the core is in `HUTCH_HOME`.
3. **Online once.** `setup` runs `hutch electrobun prepare` on an empty project it generates, in a temporary home. Hutch downloads Bun and the core itself. Then every file is compared: the Bun program with our digest, the core with the files of our verified archive, and nothing else may be there except `state/`. On a match the home is renamed into place (**measured:** a moved home works). On a mismatch it is deleted, and the error names the file and both digests.
4. **Offline ever after.** `build` compares the home again, then runs Hutch with the network denied by the OS: `sandbox-exec` with `(deny network*)` on macOS, `bwrap` (bubblewrap) on Linux, with only the project and `HUTCH_HOME` writable (**measured**). `unshare` cannot work: Hutch ignores `TMPDIR` and takes `/tmp` only if it and `/` belong to root or the user, and in an unprivileged user namespace the real ones belong to `nobody` (`TrustedTemporaryDirectoryUnavailable`). Ubuntu 24.04 needs an AppArmor profile for `bwrap` first (`tools/desktop/README.md`, Linux); if it lacks `mediate_deleted`, Hutch says `failed to load hutch.config.ts: FileNotFound`. **Measured:** macOS profiles that add `(allow network* (local ip "localhost:*"))` still reached `https://1.1.1.1`. A small launcher inside the denial tries `1.1.1.1` first and runs nothing unless that fails **with the denial's own error** on a UDP socket: `EPERM` on macOS (**measured**), `ENETUNREACH` on Linux (**measured**). Bun's TCP sockets report every failure as `ECONNREFUSED`, which proves nothing. `build` has no download code: a missing archive is an error that names the file. On Windows the denial is not written yet, so `build` stops with an error.
5. `~/.hutch` and the shell profiles are compared before and after each run, failed runs too.

**Why setup is online.** **Measured:** offline, Hutch refuses a Bun that we placed in `HUTCH_HOME` ourselves (`could not resolve build runtime: ToolchainDamagedOffline`). Never run `electrobun init`, and never let a build go online because a home is missing.

**Layout of a home (measured, macOS arm64):**

- `toolchains/bun/<version>/<platform>/bun`, with a marker `.hutch-toolchain` that holds the version
- `releases/electrobun/<version>/<platform>/`, the core, with `.core-complete` that holds the archive's SHA-256
- empty `.lock` files, and `state/`

The markers are Hutch's notes, not proof.

**Upgrading.** Download all 18 archives, compare them with the release's own lists, and record the new values in `hutch-digests.json` with the SHA-256 of the `bun` program inside each Bun zip. The x64 `baseline` zips hold the same program as the normal ones in 1.4.4. Change the version in `tools/desktop/tsconfig.json` too. CEF has no entry, because we do not bundle it so far; record its archive before the first CEF build.

## Type-checking without Hutch

The types are the TypeScript source in the core archive's `api/`; `native-devkit.json` beside it lists the entry points (`layout.sdks.javascript.exports`). The `tools/desktop` setup (plan, section 7.3):

- `scripts/devkit.ts` fetches this OS's core archive, checks size and digest on every run, and extracts only `api/` to `node_modules/.cache/takten-desktop/2.0.8/`.
- `tools/desktop/tsconfig.json` maps with `paths`: `electrobun` and `electrobun/main` → `api/sdks/main/index.ts`, `electrobun/main/*` → `api/sdks/main/entries/*.ts`, `electrobun/view` → `api/browser/index.ts`.
- `noImplicitReturns: false`, because upstream source is checked with ours. **Measured** with the repo's `tsc` 7.0.2: two `TS7030` errors with it on (`api/browser/index.ts:178`, `api/sdks/main/proc/native.ts:3462`), none with it off.
- `api/` is byte-identical in all six core archives (compared for 2.0.8; compare again on upgrade).

## Hutch

- `hutch install [--frozen-lockfile]` uses `hutch.lock` and runs no lifecycle scripts, unless `packageManager` selects bun, npm or pnpm.
- `hutch electrobun dev [--watch]` rebuilds and relaunches. `hutch electrobun build --env=dev|canary|stable [--arch=…]`. `hutch electrobun run --inspect[=9229] | --inspect-brk` runs the Bun main process with the inspector.
- `dev` builds only the inner app. `canary` and `stable` add the self-extracting wrapper (not with `bundleMode: "expanded"`, where the DMG holds the complete app), a zstd update archive, a bsdiff patch against the previous release (downloaded from `release.baseUrl`; off with `generatePatch: false`) and the installer: DMG on macOS, `Setup.zip` on Windows, `Setup.tar.gz` on Linux (`D/guides/bundling-and-distribution.mdx`).
- `--arch` cross-builds within one OS only. `run` and `dev` need the native architecture. Build each OS on that OS (CI matrix).
- `hutch electrobun prepare [--env=…] [--arch=…]` writes `.hutch/devkit` without building.
- Hutch keeps cores and toolchains in `HUTCH_HOME` (`releases`, `toolchains`, `state`) and writes `.hutch/devkit` in the project. Both are git-ignored.
- Debugging pages: `view.openDevTools()`. CEF dev builds open remote debugging on 9222–9232. Console output from pages is forwarded to the terminal in dev.

## Signing and first launch

We buy no certificates, so nothing is notarized and Windows builds are unsigned. Do not add signing or notarization credentials to scripts, CI or docs.

- **macOS:** Apple silicon runs only signed code, and an ad-hoc signature is enough. Use `codesign: true, notarize: false, bundleMode: "expanded"` and `ELECTROBUN_DEVELOPER_ID=-`; upstream's own test does the same for expanded bundles (`package/scripts/test-updater-lifecycle.mjs:487`). Hutch skips signing in `dev` builds. The whole bundle must be signed, not only its files: **measured**, a bundle whose executable has only the linker's signature fails `codesign --verify`. Check `codesign --verify --deep --strict` and `Signature=adhoc` in `codesign -dv`. `spctl` rejects the app, as expected.
- **Offline (measured, macOS 27.2, network denied):** `codesign --force --sign - --timestamp --options runtime` works. Hutch does the same for `stable` builds with the network denied (**measured**, plan check S1).
- **First launch, macOS:** double-click once and dismiss the warning, then System Settings → Privacy & Security → Open Anyway (offered for about an hour). Right-click → Open works only up to macOS 14: macOS 15 removed it ([Apple](https://developer.apple.com/news/?id=saqachfa)).
- **First launch, Windows:** SmartScreen → More info → Run anyway.
- **Linux:** no signing. Install the packages below first. The `canary` and `stable` program is a self-extracting installer (**measured** for `stable`): it installs to `${XDG_DATA_HOME:-~/.local/share}/<identifier>/stable/app`, adds `applications/<name>.desktop` and, if `~/Desktop` exists, an icon there, and does not start the app. `<identifier>/stable/uninstall --quiet --delete-data` removes it.
- Publish a SHA-256 next to each download. Plan check S9 runs these steps on clean machines.

## Updates

Do not use `Updater` or `release.baseUrl`, and write `release: { updateAuthority: "none", generatePatch: false }` because the defaults turn both on: the updater checks no signature, and its hash is optional, so whoever controls the host controls the app. Ship installers only. The app may at most read a version file and open the download page with `Utils.openExternal` on a fixed HTTPS address.

## Platform matrix

| | macOS | Windows | Linux |
| --- | --- | --- | --- |
| Versions, arch | 14+, x64/arm64 | no minimum stated, x64/arm64 | x64/arm64; GTK3, WebKitGTK 4.1, AppIndicator required even with CEF |
| Webview | WKWebView or CEF, chosen per view | WebView2 or CEF, chosen per view | WebKitGTK **or** CEF per process, not mixed |
| GPU surfaces | Metal layer | D3D (ships `d3dcompiler_47.dll`) | X11/XWayland only, no native Wayland |
| App/context menu | yes | yes | **no** |
| Dock, notification clicks | yes | no | no |
| Masks/passthrough on webviews | yes | CEF only | WebKitGTK: no masks (`applyVisualMask` is empty; upstream docs only mention transparent windows) |
| WGPU pointer/char events | yes (internal API) | char via `WM_CHAR` | none found in source |

## Linux gaps

We support Linux fully, so each gap needs the workaround in the plan (section 3.7). All in `package/src/native/linux/nativeWrapper.cpp`. Read in source unless marked **measured**; versions and results per machine are in the plan.

- No application or context menu. `open-url`, `reopen`, Dock and notification clicks are stubs or missing.
- X11 only: startup forces `GDK_BACKEND=x11` (`:6598`), so a Wayland desktop needs XWayland. **Measured** on GNOME and Hyprland: every window goes through XWayland, also with `GDK_BACKEND=wayland` set. Without `DISPLAY` the program ends with `cannot open display`, exit code 1. The scale comes from `GDK_SCALE`: on Omarchy with a monitor scale of 2, `devicePixelRatio` is 2 with the session's `GDK_SCALE=2` and 1, at half size, without it.
- `did-navigate` is dropped when a navigation of the view was blocked (`lastNavigationWasBlocked`, around `:3757`). `did-commit-navigation` still comes. Listen to both (**measured**; app-and-rpc.md).
- WebKitGTK has WebGL2 and no `navigator.gpu` (**measured**, 2.52.6 and 2.54.1).
- WebKitGTK views created with `autoResize: false` have hardware acceleration off (`:3136-3142`), and no WebKitGTK view has masks. A docked WebGL view is therefore not usable; use a separate window, or CEF.
- A process uses WebKitGTK or CEF for all views, not both.
- With Ctrl held, any main-frame navigation, a reload included, is cancelled and reported as `new-window-open` (around `:3660-3700`).
- WebKitGTK views have `javascript_can_access_clipboard` off (`:3130`). Check that `navigator.clipboard` still works from a key press.
- File and link functions go through a shell (native.md).
- Runtime packages, needed with CEF too:
  - Ubuntu, Debian: `libgtk-3-0 libwebkit2gtk-4.1-0 libayatana-appindicator3-1 librsvg2-2`, plus `libnotify-bin` for notifications
  - Fedora, RHEL: `gtk3 webkit2gtk4.1 libappindicator-gtk3 librsvg2`
  - Arch: `gtk3 webkit2gtk-4.1 libayatana-appindicator librsvg`
  - Ubuntu 24.04 desktop and Omarchy have all of them (**measured**). `GpuWindow` also needs a Vulkan driver (gpu.md).

CEF is pinned per Electrobun release (2.0.8: CEF 156.0.7 / Chromium 156.0.8078.17, `P/shared/cef-version.ts`). Bundling it adds roughly the size of Chromium, so use it only where a system webview fails a measured gate.

## Size

**Measured** on macOS arm64, assembled by hand and not a Hutch artifact: 98 MB unpacked, of which Bun is 85 MB and Dawn 8.9 MB; 33 MB as tar + zstd -19.

## Network at build and run time

- Builds: left alone, Hutch downloads its host archive, the core, the devkit and toolchains from GitHub Releases and from `electrobun-artifacts.blackboard.sh`. It checks them against an index from the same place, so that does not replace our digests.
- Run time: nothing by default. The updater runs only when called. `insights.enabled` defaults to `false`. RPC listens on 127.0.0.1 unless `rpcTransport: "native"`.
