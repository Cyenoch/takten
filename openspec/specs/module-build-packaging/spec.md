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

The system SHALL track project budgets separately from hard host limits and report code, assets and subpackage sizes, along with the largest contributors. The system SHALL validate preload rules against declared packages and initialize host prerequisites before the game, select WebGL2 for mini games and make host-specific performance flags opt-in until device verification.

#### Scenario: Portable target builds

- **WHEN** a test will build the same project for every declared target and inspect each dependency graph
- **THEN** An indirect server import, dynamic evaluation or undeclared preload package fails with source context.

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

- **WHEN** a contained non-square game on a touch-primary Web device faces the wrong orientation
- **THEN** the player sees a rotation hint, inputs release and the host suspends the game until both the orientation matches and the page is visible, without accumulating play time while suspended
