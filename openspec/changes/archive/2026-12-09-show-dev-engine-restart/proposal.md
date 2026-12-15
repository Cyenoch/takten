## Why

A running development server can detect that its engine sources changed, but an open browser tab may keep showing the loading screen. It needs the restart instruction while the page is still loading.

## What Changes

- Detect engine-source changes relevant to a development build and surface a restart instruction in open browser tabs.
- Refuse to serve a new page built with a mixture of startup and changed engine sources.
- Restart the CLI server on the same address after a short debounce. Reconnect and reload open pages after restart or restoration of the startup sources.

## Capabilities

### Modified Capabilities

- `module-build-packaging`

## Impact

The development server and its browser reload channel gain a restart diagnostic. The CLI restart command stays `takten dev`.
