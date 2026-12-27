# Design

## Context

`compileScenes` and `compileServerDocuments` resolve fixed collision placements before packaging. Scripted maps and the Editor's renderer probe take the same inputs from documents. Some CLI and Editor operations stage a private copy of the project. Its temporary path changes each run.

## Goals and boundaries

`@takten/build` owns the Bun entry and cache records. Preserve the synchronous, filesystem-free map compiler for the browser and use the runtime's existing surface encoding and digest. A script declares its own source files, dependency inputs and parameters. Final publication, snapshot validation, game modules and asset delivery stay with their existing owners.

## Decisions

- Keep explicit byte imports as binary modules during capture and replay. Bun uses the import attribute `bytes` in source and the loader name `binary` in plugin results. Bind the captured bytes before the bundler chooses a target representation.
- Emit trusted compiled scene payloads as JSON strings with a typed file-name record. A large valley currently expands into millions of TypeScript syntax nodes and expensive literal comparisons. Parse the record once when the generated module loads. Keep the packed decoder's byte conversion independent of the logging, replay and simulation runtimes.
- Play and replay report a failed configuration probe with its source before generating a bundle. The editor logs the same diagnostic and opens the workbench so the author can repair the project.

- Keep immutable records under `.takten/cache/bakes` of the owning project. A private build reads its own captured documents and can reuse the owner's verified intermediates. Its published modules and target outputs stay in its private workspace. Never copy a working cache into a snapshot.
- A script staging a separate copy can pass its original project root explicitly to `openPlayHost`. Resolve the exact owner before opening the snapshot. The project configuration, document names and asset paths cannot redirect cache writes.
- Hash typed, length-delimited inputs with SHA-256. Include file content and logical names, so additions and replacements matter even with identical timestamps. Each output set is one binary value with an integrity check bound to the key. A single atomic replacement publishes every output together.
- Reuse the host's scoped OS lease and atomic file primitives. A waiter checks the entry after acquiring the lease. The media cache already uses content keys and atomic writes but returns one unchecked file and does not coordinate computation. Effect's in-memory cache ends with the process. npm's cacache verifies stored bytes and supports concurrent writers, but its get/put interface would still require a separate computation lease and output codec.
- Resolve scenes and validate map names before lookup. Share the compiler's ordered layer selection and hash the selected shapes, original geometry buffers, fully composed transforms and recipe. Exclude material properties, catalog indices and the map's packaging key. Keep heightfields compact until a miss so a hit can skip mesh expansion and tiling. Include the compiler's reachable engine code, external algorithm dependencies and runtime version in the cache identity.

## Risks and trade-offs

- Warm queries still resolve fixed collision and read its source bytes. Measure against the existing complete bake and check that shared catalog shapes are read once per map.
- Content keys retain old generations until the disposable cache is cleared. Clearing it costs a cold build. No migration is required.
- A generator that reads undeclared files can return stale data. Document the dependency contract and reject detected changes during generation.
