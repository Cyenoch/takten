# Proposal

## Why

A scene can end while its result screen still fades over the next match. Setting `exit: false` on a box controls only that box. A scene needs to retire its entire mounted view at once.

## What Changes

- Allow `ui.mount(view, { exit: false })` to retire the view, including overlays and pending exits, when its disposer runs.
- Keep animated removal as the default and respect local transitions while the view is live.

## Capabilities

### Modified Capabilities

- `system-ui-focus` adds view-scoped control over when painting, motion and input end.

## Impact

`@takten/ui` owns disposal and hot replacement. `@takten/build` forwards the new mount option in release builds. Scene owners opt in at their existing mount sites.
