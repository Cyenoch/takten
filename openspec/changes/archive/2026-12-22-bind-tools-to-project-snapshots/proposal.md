# Run tools against the project revision being edited

## Why

An MCP read can see an unsaved position of 128 while a run still simulates the saved position of 0. Saving to obtain a matching result may publish another author's pending work.

## What Changes

- Bind reads, preflight, commit, check, preview, play, screenshots and run handles to an identifiable project revision.
- **BREAKING** Default interactive tools attached to an Editor session to its accepted edits. Expose an explicit disk selection, and require an exact save scope for automation in shared sessions.
- Reject stale writes and mixed builds. Preserve offline editing, retry identity, undo and file-conflict handling.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-cli-mcp` Define revision selection, conditional mutation and bounded tool results.
- `module-build-packaging` Compile and execute one coherent set of source inputs for a selected revision.
- `module-editor-launcher` Preserve pending edits and shared undo when saving or reconnecting.

## Impact

Affects `@takten/session`, `@takten/commands`, build input loading, Editor project documents, CLI and MCP. Isolated runs use the existing project trust boundary and tool resource lifetimes.

This change can ship independently.
