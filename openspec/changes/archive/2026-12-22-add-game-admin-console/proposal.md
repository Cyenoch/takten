# Give game teams an editable React console on Bun and a portable admin API

## Why

A team using Takten's full-stack starter can share an HTTP contract with the game, but a support agent still needs a separate identity, permission checks and a reliable answer to “did this ticket already credit the player?” A team with its own web application needs the same operations without taking ownership of a second UI.

## What Changes

- Ship one editable React application. Bun serves the development UI and builds its static assets. TanStack Router, Query and Form handle navigation, server state and input.
- Wrap Base UI in a small set of project-owned controls. A developer can restyle a field once across the console, add a game-specific workflow using those controls or replace the entire web application. Takten supports the public contract and client. The project owns the copied UI source from the first edit.
- Add two project commands. `takten admin init` creates an isolated, runnable starter. `takten admin export` packs the project's typed Promise client, declarations and OpenAPI document for independent use. Both the official console and a plain TypeScript consumer use the same public interface.
- Mount a separate Effect HttpApi under `/api/admin` by explicit server configuration. Resolve the operator through the host's admin session, authorize each action against the target and keep player credentials separate.
- Offer a fixed permission catalog and built-in administrator, support and viewer roles. Permit administrators to create and edit target-scoped custom roles without deploying code. The host binds an authenticated operator to one role.
- Cover exact player lookup, balance and recent entries, a single ticketed credit, receipt recovery and a bounded audit view. Compose only the groups a game can serve. Use the existing SQL ledger for the starter's credit and commit its audit receipt in the same transaction.
- Demonstrate adoption in Eggsplode through its real profile and save metadata services. Keep credits tied to an authoritative wallet. Verify the write path with the ledger-backed starter.
- Keep the template easy to replace. A custom application can install the exported package after deleting the React source. UI plugins, template upgrades that merge user code and parallel framework templates fall outside this change.

## Capabilities

### New Capabilities

- `module-game-admin` defines the operator workflow, editable console source and the support boundary for a custom console.

### Modified Capabilities

- `module-server-rpc-storage` adds operator-scoped HTTP groups, the Web SDK, durable audit receipts and transaction semantics.
- `module-cli-mcp` adds explicit admin scaffolding and export commands with actionable diagnostics.
- `module-build-packaging` defines the installable project API package, contract freshness and isolation from game and server builds.

## Impact

`@takten/api-client`, `@takten/platform`, `@takten/server`, `@takten/build` and `@takten/cli` extend their existing responsibilities. React, Base UI and the TanStack adapters belong to the copied web project. Games opt in by mounting the service. Projects enabling credits or custom roles append the corresponding SQL migrations.

The [design](design.md) records the public interface, developer workflow, authority model and rollback constraints. The [implementation checklist](tasks.md) includes independent package consumption, browser verification, transaction failures and the Eggsplode integration.
