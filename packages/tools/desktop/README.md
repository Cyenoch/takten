# @takten/desktop

The only package that imports `electrobun`. It has the windows of desktop programs, the messages their shell accepts, and the scripts that build them. Load the `electrobun` skill before changing this package. See [Editor & Launcher UX](../../../openspec/specs/module-editor-launcher/spec.md) and [Multi-Target Build & Packaging](../../../openspec/specs/module-build-packaging/spec.md).

```bash
bun run --cwd packages/tools/desktop hutch setup                        # once, with a network
bun run --cwd packages/tools/desktop hutch build <folder> --env stable  # without one (reads <folder>/desktop.json; JSONC comments & trailing commas supported)
bun run --cwd packages/tools/desktop hutch clean [folder]               # remove build sandboxes left by crashes; with a folder, also its old builds
bun packages/tools/desktop/checks/hutchOffline.ts                       # plan check S1, 8 minutes; the code must not change meanwhile
bun packages/tools/desktop/checks/locked.ts --phase A                   # plan check S4, opens about 160 windows
```

- **Windows.** `lockedWindow` is for anything that can run code we did not write, the editor's page included. `bundledWindow` is for the page packaged with a game. Nothing else makes a window.
- **Services.** `startService` runs an editor service as a child process and knows in the same moment when it is gone. `serviceWindow` keeps a window on it and replaces both after a stop.
- **Messages.** `@takten/desktop/protocol` has the schemas of everything that crosses between the shell and a service. It does not import `electrobun`.
- **Programs.** An entry file calls `startApp` once. It owns the process's `ManagedRuntime` and lets the program end only after everything is released.
- **Tests** use `src/shell/testing/`, which needs no Electrobun. What needs real windows is in `checks/`.
- **Toolchain.** `hutch-digests.json` is the only thing we trust about downloads. Archives and the private `HUTCH_HOME` are in `node_modules/.cache/takten-desktop/`. Each offline build generates a private 0700 packaging directory guarded by an OS-backed exclusive `flock` lease (generated configs plus real copies of declared `copy` and per-platform `icons` inputs — `.iconset` directory on macOS, `.ico`/`.png` on Windows, `.png` on Linux — with no symlinks and no startup files), runs Hutch in its own process group (ending the group on CLI death via stdin EOF / `bwrap --die-with-parent`, and sweeping only unlocked crash-left sandboxes at the start of the next build or via `hutch clean` without ever signalling processes by PID, reporting any deletion errors explicitly with paths). A folder without a `.lease` file is not a sandbox, whatever its name, and is never removed.
- **Published builds.** `dev` and `stable` work the same way. `<buildFolder>/<env>-<os>-<arch>/` is one release stream of `@takten/tools-host/publish`: every build is a new folder `<id>/` in it, with the app in `bundle` and the installers of `stable` in `artifacts/`, and `release.json` names the current one. It is replaced in one rename, so after a crash it names a complete build. `build` returns the build it published, and `hutch build` prints its paths. Anybody else reads it once with `readDesktopRelease(project, env)`, which takes the build folder from the project's `desktop.json`, as `hutch build` and `hutch clean` do. Use the paths you get; never search the folder for an app, and never put the folder's path together yourself. A new build removes none of the earlier ones, because a program or a script may still use them, so they pile up, about 100 MB each. `hutch clean <folder>` keeps the current and the previous build of each channel and removes the others. Close programs that were started from older builds first. It only touches folders that carry our ownership mark.

## Linux

Programs need GTK 3, WebKitGTK 4.1, Ayatana AppIndicator, librsvg, and XWayland on a Wayland desktop. A `GpuWindow` also needs a Vulkan driver: without one it stays black, and JavaScript gets no error.

Building also needs `bubblewrap`, which denies the network. Ubuntu 24.04 does not let it, until it has an AppArmor profile. Ubuntu ships one, but not active, and it lacks the flag `mediate_deleted`, without which Hutch fails with `FileNotFound`:

```bash
sudo apt install bubblewrap apparmor-profiles
sed "s/flags=(attach_disconnected)/flags=(attach_disconnected,mediate_deleted)/" /usr/share/apparmor/extra-profiles/bwrap-userns-restrict | sudo tee /etc/apparmor.d/bwrap-userns-restrict
sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
```

Only `bwrap` may then make user namespaces, and what it starts gets no capabilities. The restriction for all other programs stays on. What was measured on which machine is in the plan, section 3.7.

The editor's own entry file, its menus and the native actions come with phases B1 and B2.
