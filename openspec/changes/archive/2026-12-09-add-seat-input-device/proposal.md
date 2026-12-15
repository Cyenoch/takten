## Why

Split-screen interfaces need to show prompts for the device each player actually uses.

## Capabilities

### Modified Capabilities

- `system-ui-focus` gains a reactive last-used device per focus channel.

## Impact

`@takten/ui` exposes seat context to prompt resolvers on every presentation target.
