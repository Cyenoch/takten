# Proposal

## Why

Building an unchanged project can bake the same spatial navigation mesh in a generator, during type generation, and again for tests and releases. Large maps make every iteration pay for the same rasterization and triangulation.

## What Changes

- Expose a project-local build cache for named binary outputs from deterministic project scripts.
- Reuse complete spatial navigation assets across Bun build tools, with independent entries for different map inputs.
- Verify content before reuse, coordinate concurrent builders and recover from interrupted writes or damaged entries.
- Keep type checking independent of the number of entities in a baked scene. Preserve the named document types and exact data seen by the runtime.
- Surface failed renderer probes during Play so an interrupted configuration cannot silently omit the requested renderer.

## Capabilities

### New Capabilities

### Modified Capabilities

- `module-build-packaging` gains persistent reuse for derived build outputs and spatial navigation.

## Impact

`@takten/build` owns the Bun-only script entry and the navigation cache. Build and editor hosts can reuse it when compiling validated documents. Generated runtime modules and replay identities continue to derive from the same baked bytes. The cache lives under the project's disposable `.takten/cache` directory.
