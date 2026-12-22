# Design

## Context

`@takten/commands` already owns typed command definitions, drafts and atomic history. `packages/features/procgen/src/command.ts` implements `wfc.generate`, while `examples/mapmaker/src/main.ts` uses seeded generation during play. `packages/features/tilemap/src/generated.ts` resolves generator versions, options and chunks. Generated maps reject ordinary paint operations today.

## Goals / Non-Goals

Support a script that populates a level once and a rule-driven map that remains procedural until conversion. Reuse the same editable documents and commands as the Editor. General TypeScript decompilation, tracking every future manual edit and executing arbitrary text submitted by a remote tool are outside scope.

## Decisions

### Plan a command batch in project code

Give a trusted project-local module one authoring function. It receives a read-only snapshot, validated arguments and seed. It returns ordinary typed command calls. Derive the command name and input pairing from the registered definitions, including project extensions. Expose matching completion and diagnostics to TypeScript. Keep this code under a tool entry outside the runtime import graph.

For example, the placement script iterates twelve stable lamp keys in order, computes seeded positions and emits `prefab.instantiate` calls with overrides and references. Return the proposed operations, affected paths, skipped matches, collisions and source revision. A dry run uses the existing session authority. Applying submits the exact reviewed batch with its revision and idempotency identity. A changed script, imported dependency, argument or source view invalidates the plan. Re-executing a script on commit could silently change its result.

The CLI hosts script execution using the project's trusted module-loading boundary and scoped cancellation. The Editor and MCP request named project scripts through the same host. Canonicalize the entry under the trusted root. The planning API exposes no direct writes, secrets or live World. Trusted TypeScript carries the privileges of project code. Transactional guarantees cover returned authoring operations. Keep arbitrary third-party scripts and external side effects outside this contract. Bound execution, result bytes and command count and close the worker on cancellation.

### Make repeat runs conservative

Use the existing document identity as the stable output key. A missing key creates an object. An identical key and authored value is a no-op. A different value at that key produces a protected conflict with the current and proposed value. Allow replacement only for explicitly selected targets after preview. Preserve other keys and references. Never infer deletions from a smaller generated set. This avoids persistent generator ownership tags on ordinary content.

### Convert a declared finite region

`@takten/procgen` owns seeded algorithms and constraint errors. `@takten/tilemap` owns generated maps, cell validation, canonical rows and command registration. Extend the existing map authoring route to preview with generator version, declared options, seed, tileset references and finite extent. For endless maps the author must select the exact finite crop and see its bounds before conversion. Require an explicit confirmation of the new finite map scope within the reviewed operation.

Use the same chunk provider and deterministic order to materialize the previewed cells into the same map path. Preserve representable layer data and references. Reject lossy metadata conversion. Undo restores the generator document exactly. Reuse `wfc.generate` for painting ordinary regions with its protected-cell inputs. Runtime generators remain available on Web, WeChat, Douyin and desktop. Tool execution and Effect resources stay outside fixed-step simulation.

## Risks / Trade-offs

- A seed alone omits rule changes. Bind the plan to dependency identity, generator version and options and test repeatability on two hosts.
- A broad replacement can erase hand edits. Show exact targets and prevent expansion between preview and commit.
- Large regions can exhaust memory. Check extent and layer budgets before allocating and stop with a located error.

## Migration Plan

Add the script route and one conversion command using existing registry and trust mechanisms. Exercise a project-local sample and generated map fixture. Existing authored documents, Mapmaker runtime generation and `wfc.generate` remain valid. Converted output is ordinary map data. Undo conversion before reverting tooling if procedural ownership is wanted.
