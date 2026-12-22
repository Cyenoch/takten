# Open projects in a compact loading window and keep workspace updates stable

## Why

Opening a project can expose an empty gray window between the native splash and the first usable editor frame. A later build error adds a full-width row that moves the editor under the pointer.

## What Changes

- Show a compact native loading window while the full-size editor initializes offscreen. Reveal the editor when its content is ready.
- Show build, reload and content messages in the notice layer. Retain details and recovery actions in Background Tasks.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-editor-launcher` covers loading continuity and stable workspace geometry.

## Impact

Desktop loading content, editor HTML, workspace notifications, task status and visual regression checks.
