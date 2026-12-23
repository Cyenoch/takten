## Why

An installed CLI should be able to open the project launcher from any directory. The current browser command requires a project and desktop builds reference the build machine.

## What Changes

- **BREAKING** Default to the desktop launcher or the specified project. Select browser editing with --web or an explicit port.
- Publish verified native bundles with the CLI release and cache them locally.

## Capabilities

### New Capabilities

### Modified Capabilities

- `module-cli-mcp` — editor invocation and distribution.

- `module-editor-launcher` — anchored navigation, project menu and motion preferences.

## Impact

CLI, editor, desktop packaging, tool host, release workflow and game scripts.
