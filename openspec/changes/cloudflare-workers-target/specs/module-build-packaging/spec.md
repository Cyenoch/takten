# Spec Delta

## ADDED Requirements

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
