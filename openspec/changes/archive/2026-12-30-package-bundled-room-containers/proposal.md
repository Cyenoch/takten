# Proposal

## Why

A successful server bundle can still fail on the first room if its runtime image lacks solver files or relies on the developer's workspace. Authors need an export that can be built and started from the exact published server files.

## What Changes

- Extend `takten build --target server` with `--room-container` and expose the same export through MCP.
- Derive a Dockerfile, ignore rules, runtime variable reference and health and shutdown settings from the staged server manifest and verified runtime files.
- Qualify the result by starting a real room as a non-root user from a clean image and draining it on SIGTERM.

## Capabilities

### Modified Capabilities

- `module-build-packaging` — Validate and atomically publish a self-contained bundled server context.
- `module-cli-mcp` — Select the export and report build evidence and actionable failures consistently.

## Impact

Multiplayer P0. Build owns the manifest and context. CLI and MCP select the export. The generated files consume the lifecycle and configuration from `serve-bundled-room-games` and `configure-room-regions-and-tickets`.

## Non-Goals

Building or pushing images, choosing public domains, configuring proxies, provisioning volumes and deployment orchestration stay with the operator. Other targets and standalone executables keep their own delivery paths.
