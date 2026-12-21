# Spec Delta

## ADDED Requirements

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

## MODIFIED Requirements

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
