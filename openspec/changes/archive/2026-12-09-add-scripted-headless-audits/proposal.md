## Why

Headless verification needs to exercise gameplay input and capture diagnostics across several consecutive frames.

## Capabilities

### Modified Capabilities

- `module-playtest-replay` gains scripted sync tests and render diagnostic frame ranges.

## Impact

`@takten/cli` exposes the flags. `@takten/build` owns headless game loading and sync test execution.
