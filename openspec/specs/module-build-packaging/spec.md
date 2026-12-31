# Multi-Target Build & Packaging

## Purpose

One TypeScript game project builds for web, desktop, WeChat Mini Game and Douyin Mini Game. Target differences live in platform adapters and packaging tools.

`@takten/build` owns target builds, `@takten/desktop` owns desktop packaging, and `@takten/release` owns release archives and upload.

- Target-specific bundles, validation reports, asset budgets, optional packages and runtime capabilities.
- Browser development and reload, native desktop game packaging, mini-game preview and upload.
- Reproducible release archives with upload receipts and private source maps.

## Requirements

### Requirement: Portable runtime dependency graph

Runtime imports MUST work on web and mini-game hosts. The system SHALL reject tool, server, Bun and Node-only modules, unresolved dynamic imports and dynamic code evaluation in device bundles, including transitive dependencies and keep tooling and debug entry points out of shipping graphs.

#### Scenario: Portable target builds

- **WHEN** a test will build the same project for every declared target and inspect each dependency graph
- **THEN** An indirect server import, dynamic evaluation or undeclared preload package fails with source context.

### Requirement: Package metrics and host limits

The system SHALL track project budgets separately from hard host limits and report actual code, assets, subpackage sizes and largest contributors per target and source revision. It SHALL validate preload rules against declared packages, initialize host prerequisites before the game, select WebGL2 for mini games and make host-specific performance flags opt-in until device verification.

#### Scenario: Portable target builds

- **WHEN** a test will build the same project for every declared target and inspect each dependency graph
- **THEN** An indirect server import, dynamic evaluation or undeclared preload package fails with source context.

#### Scenario: Reach a main-package boundary

- **WHEN** a main package reaches 85% of its applicable hard limit, exactly equals it and then exceeds it by one byte
- **THEN** the report identifies the five largest contributing files or all if fewer, equality passes the hard limit and the extra byte produces an error with target, package, used and allowed bytes
- **AND** a project budget overage within the hard limit retains its own warning and a failed candidate preserves the prior release

#### Scenario: Build one revision for three targets

- **WHEN** a project builds Web, WeChat and Douyin with different local assignments and repeats the builds with pinned inputs
- **THEN** every file appears once in its target inventory, package totals reconcile exactly with release bytes, and each target reproduces its own outputs
- **AND** a single-package Douyin build uses its configured main override or the effective total limit

### Requirement: Desktop packaging

The system SHALL keep desktop packaging in the desktop package. Verify downloaded toolchain and core archive digests, stage builds privately and sign whole macOS bundles. The system SHALL use declared copies, disable built-in updates and telemetry, and bundle native graphics libraries only when the target requires them.

#### Scenario: Desktop packaging

- **WHEN** a test will build and run a signed desktop artifact
- **THEN** Check focus loss and display scaling, then confirm normal quit and crash release owned processes and windows. Compare the same recording's step hashes across desktop and web.

### Requirement: Host lifecycle and capabilities

The system SHALL preserve input layout and deterministic configuration across targets and treat host capability absence explicitly and support load retry, safe areas and lifecycle handling. Resume from background without simulating elapsed background time. Defer optional updates until the game reaches an appropriate state.

#### Scenario: Host lifecycle and capabilities

- **WHEN** a device test on real WeChat and Douyin devices covers cold and warm boot, interrupted subpackage loads, background/resume, context recovery, audio unlock, edge touch and save after force-quit
- **THEN** Record device, OS, host version, boot time, frame percentiles, peak memory and sustained frame time.

### Requirement: Release reproducibility and reload

Hash release contents and capture source revision, target, sizes, notices and build configuration. The system SHALL store source maps in the archive outside upload payloads. Redact credentials and expose host tool failures and receipts. A texture-only change can reload without advancing or resetting simulation. Structural changes MUST start from a compatible snapshot or replay.

#### Scenario: Release reproducibility and reload

- **WHEN** a test will rebuild a fixed revision with the same tools and compare artifact hashes
- **THEN** Map a minified failure back to the source line using the private archive. Confirm the upload bundle excludes source maps and secrets.

### Requirement: Consent and entitlement handling

The system SHALL gate privacy-sensitive platform calls on consent and treat ad readiness and completion separately from share. The system SHALL validate payment receipts server-side and grant at most once despite retries and release host-created resources when leaving their feature.

#### Scenario: Consent and entitlement handling

- **WHEN** a test will exercise consent denial and payment retry after client interruption
- **THEN** The game remains playable with restricted services unavailable and grants a paid entitlement exactly once after confirmation.

### Requirement: Workspace dependency declarations

The repository check SHALL reject a runtime import of another workspace package when the importing package does not declare it. A production source import MUST have a runtime dependency declaration.

#### Scenario: A linked package is available without a declaration

- **GIVEN** two workspace packages and a source file importing a sibling's exported subpath
- **WHEN** the importing manifest omits the sibling or declares it only as a development dependency and the workspace check runs
- **THEN** the check fails and identifies the importing file and missing declaration.

### Requirement: Authored documents in server builds

Server, API, and game-server builds SHALL resolve `@project/documents` and `@project/prefabs` from the project's authored documents. The build SHALL generate these modules in memory when imported and SHALL include scenes assigned to client subpackages. Document references SHALL NOT cause the server build to package client asset files.

#### Scenario: Spawn a prefab during a server step

- **GIVEN** a server entry imports a shared system that spawns a prefab from the generated document module
- **WHEN** the server target builds and runs its first simulation step
- **THEN** the step spawns the prefab with its authored component values and the server artifact needs no generated source files on disk.

#### Scenario: Build an API entry independently of scene validity

- **GIVEN** the project has an invalid scene
- **WHEN** an API entry with no document imports is built
- **THEN** the scene does not affect the API build.

### Requirement: Dev engine source changes

The development server MUST refuse game builds whose engine sources disagree with the running tools. It SHALL deliver a restart instruction to open game pages independently of their load state. The CLI SHALL restart its server on the same address after a short debounce, and open pages SHALL reload when it returns.

#### Scenario: Engine source changes while the game loads

- **GIVEN** a browser is loading the game from a development server
- **WHEN** a source file used by the tools or the browser build changes
- **THEN** the page shows that the server needs a restart before the page finishes loading
- **AND** a fresh page request reports the restart with the changed path.

#### Scenario: Resume development after restarting the server

- **GIVEN** a browser page shows the restart instruction
- **WHEN** a fresh dev server starts on the same address
- **THEN** the browser loads the game from that server.

#### Scenario: Restore the original engine sources

- **GIVEN** the server has reported changed engine sources
- **WHEN** all changed sources are restored before the server restarts
- **THEN** the reload channel SHALL clear the diagnostic and reload from the active server.

#### Scenario: Replacement server fails to start

- **GIVEN** the CLI has detected a source change and shown a restart instruction
- **WHEN** the replacement server fails at startup
- **THEN** the CLI SHALL stop its restart attempts and report the failure while open pages retain the restart instruction.

### Requirement: Timeline notification after dev resume

When dev resume successfully moves the App to a different step, the runtime SHALL deliver one timeline seek notification after replay, with the destination step minus the App step before restoring the recording.

#### Scenario: Resume a recording with a retained snapshot

- **GIVEN** a recording with a retained snapshot and App listeners registered before or during replay
- **WHEN** the development page resumes at the end of the recording
- **THEN** each listener observes the final App step and receives its delta from the App's step before restore.

### Requirement: Test project document freshness

`createTestGame` SHALL regenerate stale `.takten/documents.ts` and `.takten/prefabs.ts` files and refresh already-imported document exports in-place by default so tests pass on the first run after scene or prefab edits, and SHALL fail with `StaleDocumentsError` when strict frozen mode (`{ frozen: true }` or `TAKTEN_FROZEN=1`) is requested or an export cannot be updated in-place.

#### Scenario: Pre-imported documents edited before createTestGame

- **GIVEN** a test file imports `@project/documents` before calling `createTestGame` after a scene edit
- **WHEN** `createTestGame` runs in default mode
- **THEN** `.takten/documents.ts` is regenerated, the imported `documents` export reflects the updated scene in-place, and the first test run succeeds.

#### Scenario: Frozen mode detects regenerated documents

- **GIVEN** a scene was edited since `.takten/documents.ts` was last generated
- **WHEN** `createTestGame` runs with `{ frozen: true }` or `TAKTEN_FROZEN=1`
- **THEN** `createTestGame` throws `StaleDocumentsError` instructing the caller to rerun, and the subsequent run succeeds.

### Requirement: Public playtest capture host export

`@takten/build` SHALL expose `@takten/build/play` in its package `exports` map and map `@takten/build/play` in generated `.takten/tsconfig.json` `paths` so consuming projects and scripts can import `PlayedGame`, `defineScreenshotScenario`, `openPlayHost`, `takeScreenshot`, `captureScreenshot`, `loadScreenshotScenario`, `resolveScreenshotOutPath`, and their TypeScript types without internal source paths, while client game bundles continue to reject `@takten/build/play`.

#### Scenario: Consuming project typechecks and runs a playtest capture via `@takten/build/play`

- **GIVEN** a consuming project whose `tsconfig.json` extends `.takten/tsconfig.json` after `takten types`
- **WHEN** a test or script imports `PlayedGame` and `openPlayHost` from `@takten/build/play`
- **THEN** `tsc` resolves full TypeScript types without errors, the script drives `PlayedGame` and closes its scope cleanly, and shipping game bundles still reject importing `@takten/build/play`.

### Requirement: Build-derived UI hot-mount metadata and truthful swaps

`@takten/ui` and `@takten/ui/hmr` SHALL expose `mountHot(ui, id, View, props?, options?)`. In development builds, `@takten/build` SHALL derive `{ modulePath, exportName }` automatically from static imports or local exports, emit `ui-hmr` warnings for dynamic/unexported views, and report truthful swap statuses (`swapped`, `partial`, `unmatched`, `error`) falling back to full reload on partial swaps.

#### Scenario: Dev build derives import metadata and rejects partial swaps truthfully

- **GIVEN** a project calling `mountHot(ui, "primary", AliasedView, props)` and `mountHot(ui, "secondary", SecondaryView)` where both views come from `src/hud.tsx`
- **WHEN** the dev build runs and `src/hud.tsx` is edited first with both exports intact and later with `SecondaryView` removed
- **THEN** the dev build attaches `{ modulePath: "src/hud.tsx", exportName }` automatically with zero hand-written strings, the first edit hot-swaps both mounts in-place preserving `props` and `hotSignal` state, and the second edit reports a `partial` swap (`ok: false`) and triggers a full reload rather than falsely succeeding.

### Requirement: Production stripping of UI hot-mount machinery

In release builds (`web`, `wechat`, `douyin`), `@takten/build` SHALL lower `mountHot` directly to `ui.mount` (preserving `props` and `MountOptions`) and `hotSignal` to `signal`, and MUST eliminate all hot-mount registry code from shipping bundles.

#### Scenario: Production build strips hot-mount calls and registry machinery

- **GIVEN** a project using `mountHot` from `@takten/ui` or `@takten/ui/hmr` and `hotSignal` in its UI views
- **WHEN** the project is bundled for a release target (`web`, `wechat`, or `douyin`)
- **THEN** `mountHot` is lowered directly to `ui.mount(...)` preserving `props` and `MountOptions`, `hotSignal` becomes `signal`, and zero hot-mount registry symbols or strings remain in the emitted bundle.

### Requirement: Compile-time TSX auto-reactive tracking

In dev, incremental UI HMR, headless, web, mini-game builds, and `bun test` via `@takten/build/tsx-preload`, `@takten/build` SHALL wrap reactive JSX props, reactive `style` properties, and reactive expression children in `() => (...)` thunks while leaving static literals, event handlers, structural props, callbacks, and non-Takten JSX untouched. The transform MUST preserve line numbers 1:1 for `jsxDEV` `debugSource`, and `@takten/ui` JSX runtimes SHALL support reactive `style` objects cleanly.

#### Scenario: `bun test` evaluates TSX views reactively via `@takten/build/tsx-preload`

- **GIVEN** a Takten project configuring `[test] preload = ["@takten/build/tsx-preload"]` in `bunfig.toml` (or passing `--preload @takten/build/tsx-preload`) and a `.tsx` test mounting `<Box style={{ width: count() * 10 }}><Text>{count()}</Text></Box>`
- **WHEN** `bun test` executes the `.tsx` test and updates `count` via `count.set(...)`
- **THEN** the rendered `Box` layout width and `Text` value update reactively, source line numbers in stack traces remain intact, non-JSX `.ts` and React `.tsx` modules remain unaffected, and repeated imports of `@takten/build/tsx-preload` are idempotent.

#### Scenario: Natural TSX updates UI layout and text reactively while preserving `debugSource` lines

- **GIVEN** a Takten `.tsx` view writing `<Box width={hp() * 200} style={{ height: maxHp() / 2, padding: 8 }}><Text>{`HP: ${hp()} / ${maxHp()}`}</Text></Box>` alongside static props, `onClick` handlers, and manual `() =>` bindings
- **WHEN** `@takten/build` transforms and bundles the module for `web-dev`, `web`, `wechat`, or incremental dev HMR and signals (`hp`, `maxHp`) update at runtime
- **THEN** reactive layout dimensions, style properties, and text children update automatically without manual `() =>` wrappers, static siblings and handlers incur zero extra wrapping or re-evaluation, manual `() =>` props continue to work, and every JSX element's `jsxDEV` `debugSource` line number matches the original `.tsx` line 1:1.

#### Scenario: React and non-Takten TSX files remain untouched

- **GIVEN** a `.tsx` module importing from `react` or declaring a non-Takten `@jsxImportSource` pragma
- **WHEN** the TSX auto-reactive transform runs
- **THEN** the file is returned unmodified without wrapping props or children.

### Requirement: Automatic TSX Fast Refresh preserving signal state and focus

In development builds, `@takten/build` SHALL automatically register ordinary `ui.mount(...)` calls referencing static project views for hot-swapping and preserve `.tsx` `signal(...)` state without shifting source lines. `@takten/ui/hmr` SHALL restore the focused `focusId` and focus-visible modality without scroll clobbering, while release builds MUST keep plain `ui.mount`/`signal` and strip all HMR code.

#### Scenario: Ordinary `ui.mount` TSX view hot-swaps in place preserving signals and `focusId`

- **GIVEN** a project mounting a `.tsx` screen via ordinary `ui.mount(() => <Hud ... />)` with plain `signal(...)` state and a focused control carrying `focusId`
- **WHEN** `src/hud.tsx` is modified in `takten dev`
- **THEN** the dev server incrementally swaps the UI view without a page reload, preserves both component/module `signal(...)` values and the focused `focusId` (without clobbering scroll offsets), and release builds emit plain `ui.mount` and `signal` calls with zero HMR runtime code.

### Requirement: Simulation system snapshot HMR and cold-restart fallback

In development builds, `@takten/core` SHALL expose `App.hotSwapSystems(...)` (and `App.hotSwapPlugin(...)`) to verify `App.layoutHash` and schemas, snapshot and restore the `World` around atomic system replacement, and roll back cleanly on failure. `@takten/build` SHALL deliver `systems-hmr` updates in place, fall back to cold restart with `layout-changed` or `swap-error` on schema change or failure, and keep system-HMR code out of release builds.

#### Scenario: Gameplay system edit hot-swaps in place via `world.snapshot()` and `world.restore()`

- **GIVEN** a running `takten dev` session with live entities simulated past step 0 and an isolated simulation system module whose ECS component layout is unchanged
- **WHEN** the system module's gameplay logic is edited
- **THEN** `@takten/build` delivers a `systems-hmr` update, `App` verifies `layoutHash`, snapshots and restores the `World`, swaps the updated system callbacks in place without reloading or replaying from step 0, and applies the updated system logic on the very next step.

#### Scenario: ECS layout change or broken system swap falls back to cold restart cleanly

- **GIVEN** a running `takten dev` session with live entities simulated past step 0
- **WHEN** an ECS component layout changes (added, removed, or resized component) or a broken system module throws during load, factory creation, or `world.restore()`
- **THEN** the live `World` and active system callbacks remain uncorrupted prior to reload, an explicit diagnostic reason (`layout-changed` or `swap-error`) is reported, and the page performs a clean cold restart from step 0.

### Requirement: Ahead-of-time server executables

Server, API, and game-server targets SHALL support an opt-in ahead-of-time build (`takten build --aot`) that compiles the TypeScript server entry directly into a standalone executable for the build platform while preserving TypeScript type information for AOT optimization and resolving in-memory `@project/*` modules. The default server build SHALL remain the JavaScript bundle and manifest.

#### Scenario: Build and run a standalone server executable

- **WHEN** a project with a server target and a `.env` file in its working directory is built with `takten build --target server --aot`
- **THEN** the output directory contains the platform executable (`server`, or `server.exe` on Windows), `server.json` names it in `script` with `aot: true` and `platform`, and running the executable answers its HTTP routes while loading `.env`.

#### Scenario: Preserve TypeScript type information during AOT compilation

- **WHEN** `takten build --target server --aot` compiles a TypeScript server entry importing in-memory `@project/*` modules
- **THEN** Bun AOT compiles directly from the TypeScript entrypoint without an intermediate JS-only bundle step and without writing generated `.takten/` files to disk.

#### Scenario: Default server build stays a JavaScript bundle

- **WHEN** a project with a server target is built without `--aot`
- **THEN** the output directory contains `server.js` and a `server.json` without an `aot` field, and no native executable is emitted.

#### Scenario: Reject AOT for a client target

- **WHEN** `takten build --target web --aot` runs
- **THEN** the command exits with the CLI usage exit code and reports that `--aot` is only valid for server, api, game-server, or native targets.

#### Scenario: AOT compilation failure leaves no partial artifact

- **WHEN** `takten build --target server --aot` compiles an entry rejected by the AOT compiler
- **THEN** the build fails with diagnostics mapped to the project source file, line, and column and does not replace the previous output with a partial executable or manifest.

### Requirement: Native desktop game target

`@takten/build` and `@takten/cli` SHALL support a `native` client target (`takten build --target native`) that compiles the game entry directly from TypeScript with Bun AOT (`compile: { aot: true }`, trimming, and stripped function sources), rejects `pixi.js` and browser/DOM-only modules from the shipping graph, and packages the executable with the verified native host library, platform runtime libraries, and compiled game assets.

#### Scenario: Build a native desktop game package

- **WHEN** a project is built with `takten build --target native`
- **THEN** the output directory contains the standalone AOT executable, `libtakten_native.{dylib,so,dll}`, required platform shared libraries (such as `libSDL3`), compiled assets, and a build manifest recording `target: "native"`, `aot: true`, and `platform`.

#### Scenario: Reject browser renderer in native build

- **WHEN** a `native` target build graph transitively imports `pixi.js` or a DOM-only backend
- **THEN** the build fails explicitly with the importing module path and source context.

#### Scenario: Package macOS native bundle with ad-hoc signature

- **WHEN** `takten build --target native` packages a macOS app bundle
- **THEN** the complete `.app` bundle receives an ad-hoc signature (`codesign --force --sign -`) with no signing certificates required and verifies with `codesign --verify --deep --strict`.

### Requirement: Cloudflare Workers target bundling

`@takten/tools-host`, `@takten/build`, and `@takten/cli` SHALL support `"cloudflare"` mapped to the `"web"` platform (`platformOf("cloudflare") === "web"`). For `fullstack` and `worker` modes, `@takten/build` SHALL bundle `server.workerEntry` for `workerd` ESM with in-memory `@project/*` modules, emit static ES `.wasm` imports to sibling files, and reject Bun-only (`bun`, `bun:*`, `@effect/platform-bun`) or unsupported Node-only imports. `takten build --target cloudflare --aot` MUST be rejected.

#### Scenario: Worker bundle preserves static `.wasm` imports and rejects Bun-only modules

- **GIVEN** a project with `server.workerEntry` importing `@takten/physics2d-box2d` and `@project/tables.data`
- **WHEN** `takten build --target cloudflare` runs
- **THEN** `dist/cloudflare/worker.js` resolves `@project/tables.data` in memory and contains a static ES import to `./wasm/box2d.wasm` with `dist/cloudflare/wasm/box2d.wasm` emitted alongside it
- **AND** if `server.workerEntry` transitively imports `bun`, `bun:sqlite`, or `@effect/platform-bun`, the build fails with source file diagnostics and preserves any prior output

#### Scenario: Reject `--aot` flag for the `cloudflare` target

- **GIVEN** any Takten project
- **WHEN** `takten build --target cloudflare --aot` runs
- **THEN** the CLI exits with usage error status and reports that `--aot` is not supported for `cloudflare`

### Requirement: Cloudflare Workers host-limit checks

`@takten/build` SHALL enforce Cloudflare Workers limits during `cloudflare` builds: 25 MiB per static asset file, plan-tier static file counts (20,000 Free / 100,000 Paid), and plan-tier compressed Worker plus WASM bundle sizes (3 MiB Free / 10 MiB Paid). Exceeding a limit MUST fail the build with file and size diagnostics without replacing prior output.

#### Scenario: Oversized static asset or Worker bundle fails Cloudflare host-limit checks

- **GIVEN** a project configured with `targets.cloudflare.plan: "free"` containing either a static asset exceeding 25 MiB or a compressed Worker + WASM bundle exceeding 3 MiB
- **WHEN** `takten build --target cloudflare` runs
- **THEN** the build fails with an actionable Cloudflare limit diagnostic naming the offending asset or bundle size and the applicable limit
- **AND** does not overwrite the previous `dist/cloudflare` directory

### Requirement: Customizable start screen and engine brand assets

`takten.json`'s `startScreen` config and `@takten/platform`'s `StartScreenOptions` SHALL support declarative branding and timing options (`background`, `foreground`, `accent`, `title`, `subtitle`, `logo`, `favicon`, `backgroundImage`, `engineBadge`, `showProgressText`, `appearDelayMs`, `minDisplayMs`, `texts`, `use`). `@takten/build` SHALL validate and inline web images, emit built-in Takten splash/favicon defaults, and generate signed macOS `AppIcon.icns` with `CFBundleIconFile`.

#### Scenario: Zero-config web and macOS native builds ship Takten brand defaults

- **GIVEN** a project without custom `startScreen.logo` or `startScreen.favicon`
- **WHEN** the project builds for `web` and macOS `native`
- **THEN** `dist/web/index.html` includes the built-in Takten SVG `<link rel="icon">`, `<meta name="theme-color">`, and default splash screen rendering the Takten emblem, game title, accent progress bar, percentage readout, and bottom engine badge
- **AND** the macOS `.app` bundle includes `Contents/Resources/AppIcon.icns`, declares `CFBundleIconFile` in `Contents/Info.plist`, and passes `codesign --verify --deep --strict`

#### Scenario: Declarative start screen customization and validation

- **GIVEN** a project configuring `startScreen` with custom `logo`, `favicon`, `accent`, `subtitle`, `title: ""`, `engineBadge: false`, and `minDisplayMs`
- **WHEN** `takten build --target web` runs
- **THEN** the web page inlines the custom `logo` and `favicon`, respects `title: ""`, `engineBadge: false`, and `minDisplayMs`, and preserves `[role="alertdialog"]` recovery actions
- **AND** a missing, traversing, unsupported, or oversized (> 512 KiB) `startScreen` image fails explicitly with a `ProblemError` pointing to `/startScreen/<field>`

### Requirement: Installable project admin API

The admin export SHALL produce a versioned package archive containing browser ESM, matching TypeScript declarations, declared installable dependencies and an OpenAPI 3.1 document from the same project contract. Consumers SHALL be able to install it outside the game workspace and use only public package exports with an ordinary browser build.

#### Scenario: Verify a clean external consumer

- **WHEN** a project installs the archive in a clean directory with no access to the game's source tree, generated paths or workspace dependencies
- **THEN** a strict TypeScript check and browser build succeed, and the consumer can use the public client without a game host, React, Base UI, TanStack or a caller-managed Effect runtime
- **AND** the package manifest and declarations resolve without local links, source aliases, absolute paths or unpublished workspace versions
- **AND** the API package's dependency graph, public types and JavaScript contain no references to the console controls, their styles or Base UI

#### Scenario: Propagate a custom contract change

- **WHEN** a game adds a protected group, changes a required request field, removes an optional wallet group and exports a new package version
- **THEN** the client, declarations and OpenAPI paths, parameters, successes and declared errors describe the same revised contract
- **AND** a stale caller fails type checking against the new declarations while a corrected caller reaches the running handler
- **AND** removed operations and unrelated game endpoints are absent from the package

#### Scenario: Reject an invalid export before executing service code

- **WHEN** the contract reaches a server-only dependency through a shared module
- **THEN** the export reports the offending import chain before evaluating the server module or replacing a previous archive

### Requirement: Independent console and game builds

Admin source SHALL have its own browser compiler settings and output directory. The game build SHALL exclude admin-only modules and assets. Web client artifacts SHALL exclude server handlers, database drivers, credentials and demo authority. The project API package SHALL expose only the selected public contract and client surface.

#### Scenario: Check the shipping graphs

- **WHEN** an opted-in project builds the console, the exported API client, the production server and its Web, WeChat and Douyin game clients
- **THEN** the console renders through its own JSX pipeline and the game clients contain no admin UI, admin client, operator endpoints or admin-only dependencies
- **AND** web and API artifacts contain no server code, demo credentials, private environment values or raw game assets
- **AND** the production server can mount its selected endpoints independently of the generated web files

#### Scenario: Preserve the ordinary game workflow

- **WHEN** a copied console has an unfinished page or its web dependencies are absent
- **THEN** ordinary game type generation, checks and client builds still work, while the console's own check reports its errors

#### Scenario: Prevent an accidental client import

- **WHEN** a game client entry reaches a project admin module through an intermediate import
- **THEN** the shipping build fails with a diagnostic identifying the importing source and admin dependency

### Requirement: Coherent build inputs for a selected project snapshot

A selected snapshot SHALL bind accepted scene, prefab and asset documents, tables, relevant source modules, configuration, generated inputs and target-specific dependencies to one build. Its result SHALL identify reproducible content and code separately from the session revision. A run handle SHALL retain that snapshot until release. A snapshot build SHALL isolate derived output from the working project.

#### Scenario: Change dependencies while building

- **WHEN** a shared prefab, CSV, asset or imported TypeScript module changes while inputs are captured
- **THEN** the result uses one coherent captured set or fails with a stale-input diagnostic naming the affected input
- **AND** a check, screenshot and fresh run cannot claim the earlier identity for mixed inputs.

#### Scenario: Keep a running inspection stable

- **WHEN** a run starts on an unsaved document and a second client changes the document and code before more frames and a picture are requested
- **THEN** the existing handle observes its original build, a fresh run observes the new input, and closing or cancelling releases temporary outputs and resources.

#### Scenario: Preserve saved release inputs

- **WHEN** a release build or frozen disk check runs while the Editor holds accepted unsaved edits
- **THEN** it reports saved inputs and follows existing freshness rules without publishing or including the unsaved edits.

### Requirement: Consistent launch intent across hosts

Project builds, tests, Editor play, CLI and MCP SHALL distinguish normal project startup from an explicit target request. They SHALL resolve the same effective target, parameters and asset dependencies for equivalent requests and record both intent and effective identity. Existing project paths SHALL keep their layout semantics. A default definition SHALL support projects without a startup layout.

#### Scenario: Normal startup and a direct request share a path

- **GIVEN** Lampwright uses its cellar layout for startup and shows a title until a room is explicitly requested
- **WHEN** the Editor, CLI and MCP run the project normally and then directly request the cellar
- **THEN** all normal runs show the title, all direct runs begin in the room, and matching launches with equal build inputs, seed and steps have matching initial and step hashes.

#### Scenario: Rename a layout used by a definition

- **WHEN** an author moves a layout and updates its reference while retaining the definition ID
- **THEN** the default definition still launches with its original parameters, the content identity reflects the move, and a stale explicit file request names the missing path.

#### Scenario: Check bootstrap dependencies on a packaged target

- **WHEN** a mini-game default definition requires a layout or simulation dependency assigned to an unavailable subpackage
- **THEN** validation reports the entry and offending dependency before publishing
- **AND** a code-only startup with all required inputs available passes without loading unrelated layouts.

### Requirement: Opt-in spatial builds

The configured renderer for each target SHALL determine inclusion of spatial rendering. A 2D-only game SHALL ship without 3D rendering modules, model decoders, 3D preparation, per-frame spatial work or added simulation storage. A build selecting spatial content without a capable renderer SHALL identify the target and originating configuration or asset.

#### Scenario: Existing 2D project

- **WHEN** the same 2D game is built, audited and played before and after the engine upgrade
- **THEN** its entry graph excludes 3D code and payloads, its component layout and snapshot hashes match, and warmed frames add no spatial queries, allocations, passes or submissions

#### Scenario: Restricted and optional modules

- **WHEN** a WebGL2-only spatial project and a browser WebGPU variant are packaged from the same source
- **THEN** the WebGL2 package excludes the optional WebGPU renderer, both exclude editor controls and import tools, and the reports charge all reachable renderer code and model data to the correct package

#### Scenario: Native target

- **WHEN** a project selects 3D for a native client without a spatial backend
- **THEN** the build fails with the responsible selection and target before packaging, while the project's explicitly configured native 2D variant builds with a Pixi-free graph

### Requirement: Consistent model delivery

Development, editor, headless inspection and release builds SHALL resolve one logical model path and matching generation of all its resources. Outputs SHALL be reproducible, included in host size reports and subject to the source's subpackage and access rules. Mini-game deliveries SHALL run under the host's image, code-loading and shader restrictions.

#### Scenario: Local and packaged asset parity

- **WHEN** a model is read in development and built twice from identical inputs for a mini-game subpackage
- **THEN** metadata and selectors agree, outputs have identical hashes, access before loading names the subpackage and a loaded package supplies all model data through host APIs

#### Scenario: Restricted hosts

- **WHEN** a packaged WeChat or Douyin game starts and displays a textured animated model on WebGL2
- **THEN** the shipped entry succeeds with browser-only image and URL facilities, runtime code generation and remote decoder downloads unavailable

### Requirement: Renderer capability negotiation

The renderer SHALL verify the selected host and device capabilities for the requested 3D path. Browser WebGPU SHALL prove a real spatial draw and consumption by the 2D compositor on the same device before committing the presentation surface. A failed WebGPU check SHALL select WebGL2 only under the explicit fallback policy while a surface is available, or yield a typed startup error with the failed check.

#### Scenario: A device opens but the mixed draw fails

- **WHEN** a spatial game requests WebGPU and the device opens but the compositor reads incorrect pixels from the spatial test draw
- **THEN** a permitted fallback opens WebGL2 and exposes the reason, strict mode fails before taking the canvas and a 2D-only game runs only its own readiness checks

#### Scenario: Host capability missing

- **WHEN** a restricted host lacks a runtime primitive, graphics feature or image path required by its selected spatial renderer
- **THEN** startup reports the host, capability and affected feature before publishing readiness and the support report distinguishes verified hosts from untested configurations

#### Scenario: Offline configuration and auditing

- **WHEN** project configuration, component discovery or build auditing runs without a display
- **THEN** the configured capability is inspectable and the process acquires no canvas, device, event source or host image

### Requirement: Optional spatial physics builds

A project SHALL select 3D physics independently of its display backend. Only targets using the service SHALL acquire its solver code, WASM, simulation storage and step work. The active solver binary and authored collision geometry SHALL participate in the build and replay identity of those targets.

#### Scenario: Independent target selections

- **WHEN** a project builds a planar game, a spatial viewer, a physics-only headless simulation and a rendered physics game
- **THEN** only the last two use the solver, the simulation can run without model decoders or a GPU, and the rendered game draws solved poses through its selected renderer

#### Scenario: Changed solver with the same file name

- **WHEN** the active solver binary changes between a frozen build and a later build
- **THEN** the first build uses the bytes it identified, the later build has distinct compatibility evidence and the two cannot silently share a running physics session

### Requirement: Local subpackages for imported WebAssembly

A mini-game project SHALL be able to assign exact logical keys of imported WASM to named local subpackages. The build SHALL publish each used module once, preserve the host's file naming and compression rules and report actual main, per-package and total bytes. Unassigned imports SHALL follow the existing main-package path.

#### Scenario: Physics is the only file in a subpackage

- **WHEN** WeChat and Douyin games assign their active 3D solver to a dedicated local package
- **THEN** each package has a valid host entry, its own solver file and the matching manifest root, with no embedded binary or duplicate main-package copy
- **AND** package reports charge the binary to that package, charge the binding code where bundled and apply the main limit for a game with local subpackages

#### Scenario: Placement errors

- **WHEN** a selected target assigns an absent import, assigns one key twice, collides with another package, requests a remote WASM placement or exceeds an applicable hard limit
- **THEN** the build reports the target and offending assignment or byte totals before replacing earlier output

#### Scenario: Other build targets

- **WHEN** a project with mini-game placement rules is inspected, served, played headlessly or packaged for the web, desktop or a server
- **THEN** each selected target resolves the same solver content through its own loader without a mini-game package dependency

### Requirement: Load a packaged module on first use

The runtime SHALL await an explicitly assigned module's local package before instantiation, even when the service starts before scene entry. Concurrent requests SHALL share one download and one startup progress item per package. The host package loader SHALL own automatic retries. Startup SHALL preserve recoverable download errors and distinguish permanent module errors. Ordinary scene, code and asset packages SHALL retain their own activation rules.

#### Scenario: Cold start before scene selection completes

- **WHEN** a physics layer requests its module during startup and two consumers wait on the same package
- **THEN** the host loads that package once, instantiates from the published local path after success, and starts the first physics step only when the service is ready
- **AND** an unrelated package remains gated

#### Scenario: Interrupted or failed start

- **WHEN** the first host download fails transiently, one consumer cancels and the second host attempt succeeds
- **THEN** the host receives exactly two calls for the shared progress item, the cancelled consumer creates no live simulation and the surviving consumer starts once
- **AND** a later start can reacquire a package whose previous retry window was exhausted

#### Scenario: A permanent module error

- **WHEN** the host successfully loads a package containing a corrupt solver module
- **THEN** startup reports the target, logical key and package after one instantiation attempt and ends without retrying the download or advancing the game

### Requirement: Voxel source delivery

Spatial builds SHALL resolve an authored voxel path as one ordinary model with its generated resources under the same package and access rules. Development, check, preview and release SHALL evaluate the selected snapshot and the source's delivery profile. Output names SHALL satisfy target file rules. The package report SHALL attribute each resource and its bytes to the source.

#### Scenario: Same deliverable through both routes

- **WHEN** the same source and settings are exported as GLB and built directly twice with the same pinned tools
- **THEN** geometry, selectors, pivot, paint and sampler behavior agree after model import, repeated builds yield identical resource hashes and each target resolves the original logical path

#### Scenario: Subpackage and filename conflict

- **WHEN** a voxel prop lives in a mini-game subpackage beside a GLB with the same base name
- **THEN** each has a distinct descriptor and resource closure, access respects the subpackage boundary and a physical output collision names the conflicting sources before publication

#### Scenario: Session and release differ

- **WHEN** an accepted session edit changes the model budget while the saved revision still uses exact geometry
- **THEN** the session preview and interactive build use the edited profile, the frozen build uses saved data, and saving the reviewed edit brings the outputs into agreement

### Requirement: Voxel build isolation and recovery

A game SHALL consume only prepared model data from a voxel asset. A target with spatial rendering disabled SHALL omit voxel payloads and diagnose selected spatial references. Missing conversion support, failed budgets, cancellation and invalid output SHALL prevent publication of the affected candidate and identify its origin.

#### Scenario: Reference on a planar target

- **WHEN** a project has an unused voxel source and builds its planar variant, then selects the prop in that variant
- **THEN** the first package excludes the source, model data and compiler, and the second build identifies the target, consumer and required capability

#### Scenario: Conversion unavailable

- **WHEN** a project contains a voxel source for a spatial build and its model importer is missing
- **THEN** checking and building identify the file and required registration before raw authoring data can ship

#### Scenario: A replacement fails or finishes late

- **WHEN** the selected revision fails its triangle limit while an older generation finishes in the background
- **THEN** the build reports the failed limit, live consumers retain their last verified generation and a later valid replacement updates the descriptor and its private parts together

### Requirement: Integrated voxel tooling with bounded startup

The built-in model configuration SHALL activate a single voxel format and its commands across discovery, project scans, generated authoring metadata, sessions and builds. Tool packaging SHALL make the functionality available in an installed consumer. Opening an unrelated project SHALL avoid starting voxel workers or loading the full modeling view.

#### Scenario: Use packaged tools

- **WHEN** a clean consumer opens a project with model support, creates a voxel asset, changes it in an unsaved session and reloads the authoring configuration
- **THEN** the selected revision and active commands agree across tools, one importer handles the asset and the game dependency graph excludes modeling and encoding tools

### Requirement: Linked model generation

The build SHALL prepare each model, motion document, affected game clips and selector checks from one resolved snapshot. It SHALL keep the model's logical path, include motion and compiler inputs in invalidation and publish a complete compatible generation. Supplied GLBs and static models without motion SHALL use their ordinary delivery route.

#### Scenario: Edit, cache and reload

- **WHEN** an artist edits an unsaved key, compares the saved version, saves and rebuilds with a warm cache
- **THEN** both previews and the build resolve their selected revisions, the accepted change replaces the affected resources together and a repeated build reproduces the same content

#### Scenario: Rename and reject stale selectors

- **WHEN** a model is renamed through the asset operation and later a take used by a prefab's secondary playhead is removed
- **THEN** the motion and game references follow the rename and the invalid removal identifies the prefab, placement and missing selector before publication

#### Scenario: Host or generation failure

- **WHEN** binding, validation, cancellation or replacement fails with a character visible
- **THEN** the last complete pose and associated resources stay usable and older completions cannot overwrite newer work

### Requirement: Portable and gameplay animation delivery

Portable exports SHALL retain playable visual takes and report game-only metadata separately. Builds SHALL package model resources and deterministic gameplay data under their users' access rules, include gameplay-affecting curves and events in recording identity, and exclude editable motion documents, editor code and platform-specific authoring dependencies.

#### Scenario: Headless and visual consumers

- **WHEN** a headless game loads a model-backed state machine and a spatial game loads the same action
- **THEN** their completed-step events and socket samples agree, the headless path requires no visual decoder or device and the spatial game additionally renders the expected deformation

#### Scenario: Target and package boundaries

- **WHEN** a character lives in a mini-game subpackage and a consumer in another package references a dependent track
- **THEN** the build reports the dependency and charges its bytes to the correct owner or identifies an invalid cross-package edge before publishing

#### Scenario: Replay compatibility

- **WHEN** a gameplay curve, mask, marker or root policy changes while a recording targets an earlier generation
- **THEN** the compatibility check identifies the changed content before mixing recorded steps with new behavior

### Requirement: One collision catalog per project revision

The build SHALL prepare selected recipes and manual entries before resolving shape references. Authoring, preview, playtest and every physics target SHALL use the same ordered names and physical fingerprint for a given snapshot. Generation or compatibility failure SHALL preserve the previous complete publication.

#### Scenario: Clean checkout and offline replay

- **WHEN** a project with manual terrain and a baked ramp is built from empty generated storage and again from a warm cache for web, mini games and a headless verifier
- **THEN** the catalog fingerprints and probe hits agree, the verifier needs only physical data, and targets omitting physics acquire no collision data or baker

#### Scenario: Stale work and same-name edits

- **WHEN** a slow bake is overtaken by a changed vertex under the same name and the newer bake completes first
- **THEN** only the newer candidate can publish and a checkpoint with the older physical fingerprint is rejected before replacing live state

#### Scenario: Unrelated appearance change

- **WHEN** a visual-only texture or decorative mesh changes outside the selected proxy
- **THEN** physical geometry, its compatibility identity and the simulated contact sequence stay the same

### Requirement: Planar collision publication

Builds SHALL verify accepted planar shapes against the selected mask and recipe revision. Standalone 2D packages SHALL carry only ordinary authored physical data for the result. Rendering-only repacks SHALL leave its physical identity intact.

#### Scenario: Stale mask and clean build

- **WHEN** a blocking pixel changes after acceptance and a game is built from clean storage
- **THEN** the build identifies the stale placement and requires an updated acceptance, after which a headless hit agrees with preview and the planar bundle contains no 3D solver or mask decoder for collision

### Requirement: Bake and qualify a spatial walkable surface

A build SHALL derive navigation from selected resolved fixed collision surfaces, scene placement, area and link declarations and an agent clearance profile. It SHALL bound generation work, validate links and include the resulting map and query compatibility in replay and restore identity. Only participating targets SHALL receive the data and query code.

#### Scenario: Fixed ramp and a moving deck

- **WHEN** a scene contains a transformed fixed ramp, a moving platform, a trigger and a decorative roof
- **THEN** the selected ramp contributes its world-space slope once, the other objects create no permanent walkable shortcut and a crossing to the platform needs an authored link

#### Scenario: Move a prefab between builds

- **WHEN** a designer moves a fixed occurrence or changes clearance while an earlier preview is running
- **THEN** the new map and collision snapshot agree, late output cannot replace them, incompatible history fails before restore and an unchanged rebuild yields identical map bytes

#### Scenario: Invalid map or target

- **WHEN** the link lands on an ambiguous floor, the raster exceeds capacity or a packaged map has a mismatched profile
- **THEN** the diagnostic identifies the scene, profile, endpoint or cost, the previous complete result survives and gameplay cannot start with a substitute surface

#### Scenario: Planar and server builds

- **WHEN** an existing 2D game and a navigation-enabled headless game are built from clean inputs
- **THEN** the planar build omits spatial navigation and the headless game can query the same map as the web game without a renderer or bake-time generator

### Requirement: Target-specific effect delivery

Checking, preview and packaging SHALL resolve a selected composition, named recipes and file dependencies from one project snapshot. Reports SHALL include their owning packages and bytes. Purely planar builds SHALL exclude spatial effect code, model payloads and decoders. A selected effect requiring a missing capability SHALL identify the target, source and layer before publication.

#### Scenario: Shared texture and optional package

- **WHEN** a planar game with shared dust textures and an optional effect package builds twice for web and both mini-game hosts
- **THEN** identical inputs produce identical effect resources, the texture is accounted for once per physical copy, access follows the package rules and neither spatial rendering nor editor code enters the planar game

#### Scenario: A spatial effect is selected for a planar target

- **WHEN** an unused spatial composition is present and a target first selects only a planar effect, then explicitly selects the spatial one without a spatial renderer
- **THEN** the first build omits the spatial payload and the second identifies the missing capability and reference before replacing the good build

#### Scenario: Inspect a pending change without a device

- **WHEN** the editor checks a composition with a pending timing edit, a frozen build reads the saved project and a later save makes their inputs identical
- **THEN** each check identifies the matching revision and references without opening a device, and equivalent snapshots resolve the same playable content

### Requirement: Resolve an executable effect profile

For each target and tier, the build SHALL resolve every selected layer to a supported live program, an explicitly authored alternative or an accepted bake. Selection SHALL preserve required interaction and identify all affected assets, capabilities, limits and costs. A missing or incompatible selection SHALL fail before publication. Offline checks SHALL use declared capabilities without opening a device.

#### Scenario: Package the playable encounter

- **WHEN** the 3D example builds for browser WebGL2, browser WebGPU, WeChat and Douyin
- **THEN** all six actions have playable representations, each shield uses live directional impacts, the browser compute profile selects the live volume and the WebGL2 profiles identify their portable or baked selections

#### Scenario: Require an unavailable feature

- **WHEN** the only selected volume needs compute on a WebGL2 profile, a required bake is stale or a selected native profile lacks a spatial provider
- **THEN** the build names the target, effect, layer and failed requirement, preserves the previous release and reports the alternative needed to proceed

### Requirement: Bounded effect closure

The build SHALL include only reachable effect variants and their resources, with attribution for shared and optional packages. It SHALL keep editor graph controls, authoring compilers and bake tools out of games. WebGL2-only releases SHALL exclude compute-only code and payloads. A baked alternative SHALL require only its selected runtime resources.

#### Scenario: Audit two variants of one plume

- **WHEN** an optional live plume and a baked plume share a color ramp, and a third unused effect refers to a large volume
- **THEN** each build includes its selected dependencies once per physical copy, accounts for package placement and compressed and resident costs, and omits the unused volume

#### Scenario: Keep a planar project small

- **WHEN** a planar game uses a graph on a spark and an unselected spatial example exists in the source tree
- **THEN** the game's release excludes spatial providers, model data, compute and volume modules, and its preview and packaged spark use equivalent shader bindings

### Requirement: Device qualification and recovery for effects

Startup SHALL verify the actual selected device, limits, texture formats and requested draw or compute operations before advertising readiness. Only declared alternatives SHALL be eligible after a failed check. Device replacement SHALL invalidate pending reads and stale work and reconstruct a valid sample or report a specific failure without altering gameplay.

#### Scenario: Compute opens but a required operation fails

- **WHEN** the device opens but a requested field format, dispatch or draw-and-sample check fails
- **THEN** a permitted portable profile is selected with the failed check recorded, strict selection fails with a typed diagnostic and neither publishes a partial live composition

#### Scenario: Recover while a shield is hit

- **WHEN** a device is lost with two live hits, a visible plume and an inspection in progress, then a newer asset revision completes
- **THEN** pending evidence from the lost device is stale, the new frame uses one complete compatible generation, the shield resumes at its correct age, and the recorded field recovery policy and simulation hashes are verifiable

### Requirement: Lossless baked navigation delivery for mini games

The build SHALL reduce the size of large repeated main-package scene, prefab and baked 3D navigation data in WeChat and Douyin release modules. Each game SHALL receive the original documents, map keys, digests and serialized surfaces before configuration. The release representation SHALL work with the mini-game runtime and the host size report SHALL include the code and data needed to read it.

#### Scenario: A game configures navigation on startup

- **WHEN** a game ships a large navigation mesh with Unicode names to a mini-game host
- **THEN** the map opened during configuration has the same surface data and identity as the one used in the editor and in headless play

#### Scenario: Main scenes with repeated props

- **WHEN** a game ships a large main scene and additional scenes in subpackages
- **THEN** the main scene retains the same entities and references and the additional scenes are delivered through their assigned packages

#### Scenario: Games with small documents

- **WHEN** the savings on the combined data fall below the cost of a decoder
- **THEN** its generated documents can be loaded without a decoder

### Requirement: Contained interactive web game surface

The project SHALL be able to set `targets.web.fit` to `contain` to center the largest game surface matching the aspect ratio of `viewSize` in the generated Web development, Web release and Cloudflare game pages. The default SHALL fill the viewport. Camera, UI, safe insets and input SHALL use the same surface.

#### Scenario: Window changes shape

- **WHEN** the player resizes a contained game to a wider or taller window
- **THEN** the entire game remains visible with black bars where needed and pressing a bar cannot begin an in-game gesture

#### Scenario: Touch device rotates away from the authored orientation

- **WHEN** a running contained non-square game on a touch-primary Web device faces the wrong orientation and its rotation lock applies
- **THEN** the player sees a rotation hint, inputs release and the host suspends the game until both the orientation matches and the page is visible, without accumulating play time while suspended
- **AND** for a game with a minimum viewport, this rotation lock applies only to a coarse primary pointer without hover and without any fine or hovering pointer

#### Scenario: A contained touch game opens in the wrong orientation

- **WHEN** a game with a minimum viewport opens with its rotation lock active and turning the device would make the game playable
- **THEN** the page asks the visitor to rotate before requesting the game, even if the hidden frame meets both minimum dimensions

### Requirement: Cross-target prediction compatibility evidence

The project check and build SHALL compare the declared host and client protocol on one revision. Compatibility SHALL include the mode, rules, shared physical inputs, rates, ordered layouts, quantization, event direction and reliability. Each target SHALL report its own artifact identity separately.

#### Scenario: Compare independently built participants

- **WHEN** one revision builds a headless host and Web, WeChat and Douyin clients, then replaces only a visual texture
- **THEN** matching participants agree on one wire fingerprint across both builds, while the changed output has its own artifact identity
- **AND** replacing the selected collision surface or solver bytes on only one side fails compatibility before publication

#### Scenario: Inspect the complete profile without devices

- **WHEN** an author checks a shared declaration with 60 steps and 30 snapshots per second on a machine without game devices
- **THEN** both roles report the same command, private state, component and event byte costs without opening a socket, starting a game or initializing a device

### Requirement: Located predicted world configuration failures

Project checks SHALL reject missing or conflicting roles, incompatible simulation capabilities, invalid rates, duplicate slots, excess limits, ambiguous projections and server-only imports in shared or device code. Diagnostics SHALL identify the selected revision, target, role, declaration path, offending field and expected constraint.

#### Scenario: Reject conflicts before room creation

- **WHEN** a predicted build enables rollback, deterministic replication or another synchronization plugin, omits one role or sets a host rate different from the declaration
- **THEN** CLI and MCP checks identify the incompatible role and setting and the last complete build remains available

#### Scenario: Find an oversized or ambiguous field table

- **WHEN** a declaration repeats a slot, adds a fifteenth component or a 256th event, exceeds a frame budget or exceeds 255 UTF-16 units in a handshake field
- **THEN** the check identifies the offending registration or field and reports its actual and allowed size before a connection opens

#### Scenario: Select a dedicated host for 32 players

- **WHEN** an author selects 32 remote players for dedicated replication and then requests that count for input synchronization
- **THEN** the first check accounts for the reserved host slot, the second identifies the 16-seat limit and a dedicated request for 64 remote players identifies its 63-player limit
- **AND** a transitive server import from a shared command definition fails at its importing file on both mini-game targets

### Requirement: Frozen simulation inputs for room startup

A scene-backed room SHALL resolve its launch, names, prefabs, collision data, navigation and required files and solver modules from one selected build. Server preparation SHALL load simulation dependencies before admission, independently of display hardware, client package activation and the project working directory.

#### Scenario: Start from an isolated server artifact

- **WHEN** the same room starts in development and from the packaged server in a clean directory with its layout assigned to a client subpackage
- **THEN** both resolve the same scene, spawn identities, navigation probes and physical revision and yield identical simulation projections for the same seed and commands
- **AND** the server uses only declared simulation inputs and opens no display, client subpackage or audio device

#### Scenario: Warm a module and replace the project files

- **WHEN** a host warms the required module and the project changes the file at the same path before two rooms open
- **THEN** both rooms use the selected build's original module with isolated mutable state and a later build identifies the changed bytes

#### Scenario: Reject a missing simulation dependency

- **WHEN** a cold launch lacks a required map, file or matching solver module
- **THEN** startup identifies the logical dependency and build before exposing a playable room, and a server entry with no such dependency can still start

### Requirement: Automatic mini-game startup package

WeChat and Douyin builds SHALL emit a root bootstrap that installs host prerequisites, opens the configured screen and loads a local runtime package. The runtime SHALL own the game entry and its shared chunks. Each emitted script SHALL have an accurate private source map.

#### Scenario: Cold launch with lazy code

- **WHEN** the host loads the root script and completes the runtime download
- **THEN** the screen opens before the request and the game starts once after success
- **AND** later code packages reuse shared modules and errors map to the original source lines

#### Scenario: Startup download fails

- **WHEN** the host rejects the runtime load
- **THEN** the screen reports the package and failure reason and the game stays stopped

#### Scenario: Authored package occupies the default name

- **WHEN** an authored package uses the runtime name
- **THEN** the build selects a distinct local root, preserves authored loading and preload rules and charges every file exactly once in build and check reports

### Requirement: Minimum usable Web game surface at startup

A project MAY set `targets.web.minimumViewport` to a positive integer width and height in CSS pixels. Web development, Web release and Cloudflare pages SHALL wait for both dimensions, excluding black bars and unsafe insets, before showing the loading screen, requesting game code or assets, starting game services or joining a room. The page SHALL choose one localized prompt based on usable space and input capabilities.

#### Scenario: A small touch screen cannot fit the game in either orientation

- **WHEN** a visitor has a coarse primary pointer without hover, no fine or hovering pointer, and insufficient space in both orientations
- **THEN** the page offers to continue on a computer in English or Chinese according to the browser's languages
- **AND** the copy action offers only the origin and path of the game page, with a selectable link if clipboard access fails

#### Scenario: Rotating a touch screen makes the game fit

- **WHEN** the current game surface is too small and rotation would provide enough usable space on a touch-only screen
- **THEN** the page asks the visitor to rotate the device and waits for enough space

#### Scenario: Enlarge a desktop window

- **WHEN** a window with a fine or hovering pointer is too small, including on a touch laptop
- **THEN** the page asks the visitor to enlarge the window
- **AND** reaching both minimum dimensions starts the game once with its original URL and normal loading and error recovery
- **AND** a touch laptop with a fine or hovering pointer can play in a tall window without a rotation prompt
- **AND** subsequent window changes preserve the running session

#### Scenario: Games and tools with independent viewport sizing

- **WHEN** a project omits the minimum or the development tools launch a capture or paired playtest
- **THEN** the page supports the existing startup behavior at the chosen size

### Requirement: Reusable build outputs

A project script SHALL be able to reuse a complete set of named binary outputs across processes by declaring the stage, files and parameters that determine their bytes. The cache SHALL verify both input identity and output integrity before returning a hit.

#### Scenario: Repeat a bake after a file is touched

- **WHEN** two processes run the same stage in one project with identical file contents and parameters at different times
- **THEN** the second receives all the same bytes without running its generator, even if the source files have new timestamps

#### Scenario: Edit one stage

- **WHEN** the bytes or relative name of a declared file, an input parameter or a declared generator dependency changes
- **THEN** the affected stage regenerates and stages with unchanged inputs remain reusable

#### Scenario: Concurrent or interrupted work

- **WHEN** two callers request the same missing entry concurrently
- **THEN** one successful generator supplies both callers and a failed or interrupted generator leaves the entry available for a fresh attempt

#### Scenario: Damaged or misplaced cache data

- **WHEN** a cached output is truncated, modified or replaced by a valid entry for another input
- **THEN** the next bake regenerates the complete set and subsequent requests can reuse it

#### Scenario: Import a published field from a frozen build

- **WHEN** a project imports a generated binary field with `type: "bytes"` and the builder captures or reuses that module
- **THEN** authoring, browser and headless bundles receive the same bytes as a direct import, including embedded zeroes and bytes outside UTF-8
- **AND** replacing the source after capture cannot change the field in a build using those captured inputs

### Requirement: Shared spatial navigation bakes

The build SHALL reuse spatial navigation per map across project scripts, generated types, tests and client and server builds. Reuse SHALL depend on the resolved walkable input, map recipe, compiler implementation and dependencies. Cache state MUST stay outside game packages and replay identity.

#### Scenario: Validate a previously baked map

- **WHEN** a generated map is requested again under another key or after a visual or collision material edit
- **THEN** the same surface and digest are reused and invalid scene references or duplicate map keys still fail

#### Scenario: Change selected collision or map rules

- **WHEN** selected geometry changes under a stable catalog index, a prefab moves, the agent profile, bounds, links or areas change, or the compiler changes
- **THEN** each affected map is baked from the new inputs and its bytes match a clean build

#### Scenario: Inspect a portable build

- **WHEN** the project runs a browser preview or builds for a game host
- **THEN** browser-side editing can bake from in-memory documents and the game receives only its selected runtime map data and query code

#### Scenario: Capture a staged project

- **WHEN** a tool opens a temporary project with an explicit owning project for its bakes
- **THEN** Play uses the staged inputs and publishes reusable intermediates under that owner, while generated modules stay in the private snapshot
- **AND** only the calling tool can select the cache owner, which must be an existing project root

### Requirement: Large scene module generation

Generated scene modules SHALL expose the compiled data and exact scene keys without requiring TypeScript to infer every entity literal. A failed Web renderer configuration probe SHALL be reported before Play emits a bundle.

#### Scenario: Reopen a large scene

- **WHEN** a project generates the TypeScript bindings for a scene with thousands of entities and a navigation map
- **THEN** type checking sees the documented file keys and scene type, and loading the module recovers the original entity order, fields and navigation data

#### Scenario: Failed renderer probe

- **WHEN** configuration fails before renderer selection completes
- **THEN** Play identifies the failing configuration and its source location instead of emitting a renderer configuration based on an incomplete probe

### Requirement: Published native spatial assets

The native game build SHALL select spatial compilation from the configured client and publish renderer-ready model data with the project's validated scenes, materials, skinning, animation and logical asset identity. It SHALL keep the native graph free of browser backends and exclude spatial renderer code and assets from 2D-only clients.

#### Scenario: Launch a packaged spatial game away from the checkout

- **WHEN** the CLI builds a spatial game for native AOT and the resulting signed app is launched from another directory
- **THEN** the executable resolves its host library and compiled asset manifests from the product and can display the game without reading the source project

#### Scenario: Distinguish an invalid dependency from supported spatial content

- **WHEN** a native entry transitively selects a browser-only renderer or audio backend
- **THEN** the build identifies the originating module and stops before publishing the product
- **AND** the same game configured with the native providers can package its spatial content

### Requirement: Bake large fixed surfaces at authored resolution

A build SHALL support a two-kilometre square with a 500 by 500 cell fixed heightfield and distributed collision geometry at half-metre navigation resolution. It SHALL bound local raster work and overall input and output costs, retain the authored clearance and return a scene-qualified issue for unsupported inputs. The generated map SHALL preserve geometry identity, polygon references, costs and crossing attachments when opened on each participating target.

#### Scenario: Hillside settlement

- **WHEN** a large terrain includes walkable slopes, static tree trunks and open buildings across the map
- **THEN** a bake retains the requested cell sizes and a rebuild with the same resolved occurrences in a different enumeration order delivers identical bytes and identity

#### Scenario: More than 131,072 polygons spread across small tiles

- **WHEN** authored settlements raise the aggregate count above 131,072 and every tile remains within its local capacity
- **THEN** a graph of up to 262,144 ground polygons that meets the source, raster and 16 MiB delivery limits can be baked and reopened with every default and custom polygon area and flag preserved

#### Scenario: Transition between a slope and level ground

- **WHEN** a heightfield flattens beside a sloping path and the detail sampler has accepted the height error on its boundary triangles
- **THEN** the compiled surface retains those sampled heights along the path and a foot on the level segment projects within the requested interaction tolerance

#### Scenario: Walk over a change in grade inside a polygon

- **WHEN** a half-metre navigation grid covers a continuous walkable slope that becomes level along the diagonal of a four-metre terrain cell
- **THEN** the solved ground position through the change in grade remains locatable with the normal walking tolerance and the route can cross the bend at the authored speed without restarting
- **AND** additional height samples belong to the same walkable surface and cannot connect isolated decks, create a new portal or lower the required clearance

#### Scenario: An interior sample changes the diagonal across a landing

- **WHEN** the height sampler adds a point on a walkable incline that changes which vertices span an adjacent flat path
- **THEN** a character on that path remains locatable within the walking tolerance across the new diagonal
- **AND** the extra samples respect the local vertex budget and preserve existing contours, floors and clearance

#### Scenario: Walking along a change of grade at a polygon edge

- **WHEN** a walkable slope ends on a diagonal offset from the centre of the heightfield, crossing the outline of a generated polygon
- **THEN** a walker on the level side can project its solved position through the corner and reach the opposite end at the normal walking tolerance
- **AND** the detail samples stay within the per-tile polygon and encoded map limits

#### Scenario: Overlapping levels joined by stairs

- **WHEN** two floors over the same ground are connected by stairs elsewhere in the building and share a region
- **THEN** the compiled heights under each walkable floor match its own support and a local projection with the normal vertical tolerance finds both levels independently

#### Scenario: Stricter ledges on selected solid surfaces

- **WHEN** a selected collider also belongs to a recipe's ledge mask
- **THEN** its walkable spans and the directly traversable neighbours along their edges must satisfy the normal clearance checks and the tighter ledge test at the authored grid resolution, including across tile boundaries
- **AND** a sufficiently broad upper surface remains locatable and walkable while stairs on ordinary layers keep the profile's step allowance

#### Scenario: Walking around an exposed corner on a raised obstacle

- **WHEN** a selected ledge has a non-traversable side with a one-cell change of direction on the navigation grid
- **THEN** a route along the lower approach keeps enough clearance to walk the corner with the intended controller
- **AND** ordinary layers, separate floors below the ledge and a broad landing on top retain their own clearance

#### Scenario: A low approach under a roof or on another marked platform

- **WHEN** an impassable marked wall stands beside a walkable lower surface and the character has headroom on that surface
- **THEN** the lower approach retains its clearance even if the wall has a roof above it or both surfaces use the ledge mask
- **AND** a deck high enough to walk under still admits the lower walk

#### Scenario: Effective membership changes in a cached bake

- **WHEN** a selected collider enters or leaves the ledge mask, or the rule changes or is removed
- **THEN** the next compiled map matches a clean bake with the new inputs and invalid masks or climb limits produce scene-qualified diagnostics even with a warm cache
- **AND** the ledge mask cannot select a collider excluded by the map's ordinary layer mask

#### Scenario: Physical padding

- **WHEN** a recipe selects a two-kilometre rectangle within a wider 2,048-metre collision heightfield
- **THEN** the build samples neighbouring geometry for clearance, preserves paths inside the rectangle and publishes no polygons outside the selected rectangle

#### Scenario: Compact terrain with dense fixed geometry

- **WHEN** the selected collision fits the source budget as sampled heightfields and explicit geometry but exceeds it as one expanded triangle mesh
- **THEN** the build preserves transformed terrain, shared edges and full sampling density and charges terrain and other triangles to the same local limits

#### Scenario: Excessive local density

- **WHEN** overlapping geometry exhausts a local work budget or the raster cannot represent the vertical range
- **THEN** the build reports the scene and limiting resource before publishing an incomplete map

#### Scenario: Reopen a delivered map

- **WHEN** a packaged scene with named costs and a one-way crossing opens in headless play or a browser build
- **THEN** the projected floors, ordered inspection rows, crossings and route costs agree with the bake and an incompatible map identity fails before use

#### Scenario: Repeated elevations across a dense valley

- **WHEN** terrain, buildings and rock formations produce many contour and detail vertices at shared elevations
- **THEN** a map reopened from the compact asset recovers each original coordinate and triangle at the authored sampling density

### Requirement: Compiled public region origins

Region-enabled builds SHALL derive each target's public API origin, approved room origins and route prefixes from the selected project revision. Tools SHALL normalize trusted addresses and reject ambiguous or unsafe entries. Production clients SHALL accept only complete addresses matching the compiled set. Only isolated loopback development and tests may use plaintext origins.

#### Scenario: Build clients without a runtime URL parser

- **WHEN** Web, WeChat and Douyin select the same region with one HTTPS API origin and two WSS origins, including a nondefault port
- **THEN** all three agree on canonical addresses and can validate the exact encoded room path even when the mini-game runtime lacks a URL parser
- **AND** a lookalike domain, extra path, query, fragment, user information or alternate port fails before sending credentials

#### Scenario: Reject a bad public declaration

- **WHEN** a candidate contains a duplicate region, ambiguous host, malformed port, wildcard, plaintext production origin or empty WSS list
- **THEN** CLI and MCP checks name the revision, target, region, file and field and the previous complete release remains available

#### Scenario: Qualify mini-game domains independently

- **WHEN** a mini-game target has HTTPS registration evidence alone
- **THEN** the report identifies missing WSS evidence for that target and cannot claim an approved socket path from a successful Web build or another host

### Requirement: Separate regional public and secret configuration

Only approved public fields SHALL reach the client manifest. The server SHALL check deployed origins against the compiled region and validate separate redacted signing configuration before serving. Configuration diagnostics SHALL identify the missing or invalid field and omit its sensitive value.

#### Scenario: Build and start with separate configuration

- **WHEN** a project builds with server credentials available and starts with a mismatched regional room origin, a missing key ID, identical signing keys, a short or placeholder secret or a partial provider pair
- **THEN** startup fails at the named setting before admission, and bundles, generated references, diagnostics and logs contain no credential values

#### Scenario: Use a local starter and a production game

- **WHEN** the starter uses its same-origin Web proxy and an explicit headless test origin, then a regional client is built for release
- **THEN** local requests reach the intended loopback service and the release contains only selected public endpoints with no dev override or server imports

### Requirement: Manifest-bound bundled room container export

An opted-in bundled JavaScript server build SHALL publish a self-contained Docker context with its server manifest, named script, complete runtime file inventory, Dockerfile, ignore rules, runtime configuration reference and generic stop settings. Every payload SHALL be attributable to one saved revision with a canonical relative path, exact size and digest.

#### Scenario: Rebuild a spatial server

- **WHEN** the same saved project with a migration, authored scenes, navigation and a WASM solver is exported twice
- **THEN** the two contexts agree byte for byte, the entry command names the manifest script, each runtime file is accounted for once and the migration and physical identities match the ordinary server release
- **AND** totals include the templates and manifest separately from the runtime payload

#### Scenario: Refuse an incomplete or unsafe context

- **WHEN** a runtime file is absent, changed, duplicated, linked outside staging or dependent on a workspace install, or a generation is cancelled while publishing
- **THEN** the export fails with dependency or cancellation context, releases its staging resources and preserves the previous complete output

### Requirement: Isolated non-root room image

The generated image SHALL run the declared script with a pinned Bun runtime as a non-root user. It SHALL contain only the allowed runtime closure and permit cold room creation without workspace files, preloaded caches, automatic package installation or outbound downloads. Secret values and deployment-specific routing SHALL stay outside the generated context.

#### Scenario: Create the first room from a clean image

- **WHEN** a clean runtime receives its configured environment and a writable data mount, then admits two authenticated clients
- **THEN** the process runs with a nonzero user ID, the first room resolves the expected collision, navigation and solver data, and the first committed step agrees with the same server bundle outside the image
- **AND** the image contains no project checkout, dependency tree, development key, private map or client-only asset

#### Scenario: Detect a bad mount or missing configuration

- **WHEN** the runtime lacks a required secret or cannot write the configured database location
- **THEN** startup fails before admission with the failing setting or path and no credential disclosure

### Requirement: Container health and bounded stop contract

The generated health probe SHALL observe liveness at the effective port. The container SHALL deliver SIGTERM to the server process and provide a stop allowance covering the documented drain, settlement and cleanup budgets. Readiness SHALL be observed independently of liveness.

#### Scenario: Drain an active image

- **WHEN** a running image receives SIGTERM during a match on a nondefault port
- **THEN** readiness becomes unavailable while the liveness probe succeeds, new matches are refused and the active room can finish
- **AND** the committed result survives restart, the process exits within its allowance and the previous listener is released

#### Scenario: Exceed a settlement deadline

- **WHEN** a persistence operation cannot finish inside its settlement budget
- **THEN** the owner reports a timed-out settlement within the stop allowance and the qualification record cannot indicate a clean shutdown

### Requirement: Host qualification for recorded 2D workloads

Release evidence SHALL separate builds, headless execution, emulators and physical runs for Web, WeChat and Douyin. Each target SHALL have a versioned budget declared before collection and a verdict per metric. Missing required evidence or changed comparability inputs SHALL prevent a passing qualification.

#### Scenario: Compare like devices

- **WHEN** a candidate exceeds its declared frame tail, memory, first-input or startup limit on a required phone while both mini-game builds succeed
- **THEN** the result identifies the failing device, metric, actual value and budget, preserving other hosts’ independent results

#### Scenario: Resume through repeated rounds

- **WHEN** a device runs ten minutes and 20 room transitions including loss of connectivity, recovery and host suspend
- **THEN** the report records stable resource counts after teardown, one input and audio resumption per cycle, memory trends, failed or missing observations and the matching recording

### Requirement: Target feature and dependency audit

Offline audit SHALL identify selected features by dimension, required inputs, provider resolution, reachable imports, package placement and simulation fingerprint. Missing inputs, duplicate providers, cycles, conflicts and incompatible selections SHALL identify the target and originating declaration. Reports SHALL distinguish declared capability from measured host support.

#### Scenario: Compare four small games

- **WHEN** planar, physics-only headless, spatial viewer and mixed games are audited repeatedly without devices
- **THEN** the planar game excludes spatial modules and storage, the viewer omits the solver and the matching headless and mixed simulations share their solver identity and fingerprint
- **AND** configuration opens no canvas, sound device or solver, and an untested host stays identified as unverified

#### Scenario: Resolve an invalid graph

- **WHEN** a project selects a missing service, conflicting providers, a cycle or an undeclared preload
- **THEN** the failed feature, dimension, source path, dependency chain and corrective requirement are available before release publication

### Requirement: Audit actual solver placement

The report SHALL reconcile each imported solver key with its physical file, compression and declared package per target. Duplicate payloads SHALL fail publication. Startup SHALL wait for the selected module and retain a single shared download and progress item per package across concurrent consumers.

#### Scenario: Duplicate or interrupt a solver package

- **WHEN** a candidate embeds a second copy of a locally packaged module and a corrected build later encounters an interrupted first download
- **THEN** the failed audit names both copies, the corrected release charges one binary and the surviving requests start once after host recovery with zero premature simulation steps

### Requirement: Explain a game script's size

The target report SHALL identify the largest contributing source modules and generated inputs for a bundled game script. It SHALL label the measurement stage, distinguish unavailable evidence from a zero contribution and use the final staged file size for package limits.

#### Scenario: Follow a generated scene into a split build

- **WHEN** an author checks a game with a large generated scene module, a shared import and a feature used only in a code subpackage
- **THEN** each script shows contributors from its own emitted chunks, the shared chunk follows its physical placements and the feature appears only in the script that includes it
- **AND** wrappers and later transforms cannot change the package total reported from the final files

#### Scenario: Move scene data out of the startup module

- **WHEN** the author assigns a scene to a subpackage and checks the new revision
- **THEN** the report shows the revised module contribution and the staged scene payload in its selected location, with the release's local totals counted once

### Requirement: Target-Aware Model Compression and Geometry Budget Auditing

The build pipeline MUST apply target-appropriate model compression defaults (quantization and `EXT_meshopt_compression`) and report compressed transfer size alongside decoded GPU vertex/index bytes during target budget audits.

#### Scenario: Mini-game build audits compressed model payload against package limits

- **WHEN** `takten build` packages a project targeting Web, WeChat Mini Game, or Douyin Mini Game
- **THEN** build artifacts include Meshopt-compressed binary buffers when enabled, and target budget diagnostics attribute both compressed package bytes and unpacked runtime geometry bytes per model

### Requirement: Ahead-of-time camera post programs

Builds and checks SHALL compile reachable managed post shader entries and reflect their stage, color, depth, inverse projection and parameter layout for each configured backend. They SHALL reject incompatible cameras, conflicting mappings, missing inputs and excessive layouts with target and source locations before replacing valid output. Offline checks SHALL require no graphics device.

#### Scenario: Inspect a bad source

- **WHEN** a program lacks its entry, exceeds a uniform limit, requests depth on a planar view or combines conflicting camera and color-adjustment tone maps
- **THEN** the diagnostic names the backend, asset, original line and column or responsible camera field, and required and available capacity where relevant
- **AND** the last accepted generation remains usable

#### Scenario: Compile a reachable depth helper

- **WHEN** a shader accesses world position through a helper and another has the same helper unreachable
- **THEN** the first declares depth and inverse projection in both generated variants, the second incurs neither read and both share uniform offsets and source locations

### Requirement: Spatial HDR profile qualification

The selected profile SHALL require renderable, blendable and filterable floating-point attachments for HDR. A lower-precision selection SHALL report `hdrUnavailable` and use a declared alternative for effects requiring highlights above one. Unsupported mandatory effects SHALL fail qualification.

#### Scenario: An endpoint cannot blend floating-point color

- **WHEN** a build profile lacks HDR or the device fails the blend check for the requested profile
- **THEN** the declared alternate layer or threshold runs on linear RGBA8 with the reason visible, or a mandatory HDR configuration fails before publication or readiness

### Requirement: Multi-mip compressed texture delivery audits

Target budget audits SHALL classify pre-baked multi-mip ASTC assets as compressed textures, compute total compressed GPU residency bytes across all encoded NPOT mip levels, verify that each compressed asset retains a declared uncompressed fallback image, and confirm that shipping game bundles exclude runtime universal texture transcoder modules.

#### Scenario: Audit a mini-game build with multi-mip 3D ASTC variants

- **WHEN** a WeChat or Douyin target build ships a 1024×1024 color texture with a pre-baked multi-mip `8x8` ASTC variant and fallback image
- **THEN** the target audit reports the compressed transfer bytes and full compressed mip-chain GPU bytes, rejects any orphan compressed variant missing its fallback, and confirms zero runtime transcoder payload is bundled

### Requirement: Reproducible spatial level delivery

Builds SHALL produce a versioned presentation index from one project snapshot. It SHALL identify exact sources, authored alternatives, bounds, error and distance limits, seam compatibility, mandatory coverage, deferred dependencies and costs per target. Physical and navigation data SHALL derive from their own exact inputs. A failed build SHALL preserve the accepted generation.

#### Scenario: Package a coarse base and optional refinements

- **WHEN** an editor preview, a clean release and a cached release use the same resolved content with two chunks sharing a texture and separate packages for finer geometry
- **THEN** their selectors, bounds and dependencies agree, repeated releases reproduce the same bytes, each physical copy is charged once and the base can display before either optional package loads
- **AND** a required fallback that depends on an unavailable package fails with the target, chunk, level and dependency path

#### Scenario: Revise only an approximation

- **WHEN** an author replaces a simplified mesh and rebuilds a scene with collision, navigation and an exact model export
- **THEN** the presentation index changes, the exact export, collider and walkable surface retain their geometry and fingerprints, and the headless build runs without a model decoder or spatial device

#### Scenario: Reject incompatible detail

- **WHEN** a proposed level understates a verified bound, reverses the level thresholds, loses a required opening or material slot, or has no valid seam with its allowed neighbor
- **THEN** checking and packaging identify the source, level and violated constraint before replacing any usable output

#### Scenario: Verify a detailed building

- **WHEN** a building has thousands of spatially separated triangles in the same material slot
- **THEN** unrelated triangles outside the tolerance region do not exhaust the distance test allowance
- **AND** verification rejects an opening that exceeds the bound inside a patch even when all three corners have matching vertices

#### Scenario: Reuse a verified pair

- **WHEN** a later build selects the same scene from the same delivered model pair at the same tolerance
- **THEN** the build may reuse a successful verification across placements, processes and project snapshots
- **AND** changing either descriptor, its resource bytes, the scene selection, the tolerance or the verifier requires a fresh check before publication

### Requirement: Reachable preparation sets by target

Projects SHALL be able to declare named sets of model selections, material combinations, particle outputs and sound variants independently of active views. Tools SHALL resolve their transitive dependencies, target profiles, required capabilities, declared alternatives and package costs offline. Generated references SHALL identify the selected revision.

#### Scenario: Include a variant absent at startup

- **WHEN** a set names a model slot with a masked material, a ribbon and a multi-clip sound absent from the starting scene
- **THEN** preview and release resolve the same selected assets and required passes, including the alternate clips, without instantiating a scene or opening a device
- **AND** an unused spatial set adds no spatial code, payload or preparation work to a planar build

#### Scenario: Diagnose an impossible preparation set

- **WHEN** a requested variant needs a missing shader input, an invalid program output, an inaccessible sound file or a capability absent from the target
- **THEN** the build uses only a declared compatible alternative with its reason or identifies the target, set, variant and failing dependency before publication
