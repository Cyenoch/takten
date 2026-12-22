# Put playback controls beside the game

## Why

The Editor can show Paused and Playing together. At 1024 pixels a lone scene label wraps to another row, while controls for stepping, editing and exporting compete for space with the scrubber.

## What Changes

- Align scene clips, player input intervals and selectable incidents under a shared time ruler. Zoom and pan independently of playback.
- Keep background music silent outside active Play, including authoring previews and staged imports.

- Keep session actions at the top and group the timeline, transport, speed and explicit takeover below the game viewport.
- Show a single truthful playback state, current and requested steps, and recovery actions. Move edit scope to the Inspector and secondary tools to their owning surfaces.
- Define keyboard and game focus, accessible labels, narrow layouts and visual acceptance in English and Simplified Chinese.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-editor-launcher` Define the viewport controls, Inspector scope, keyboard routing, accessible status and responsive layout.

## Impact

Touches the Editor play plugin, viewport, Inspector, command palette, shortcuts, localized messages and sandbox panel in desktop and browser hosts. Session actions come from the playback changes.

Requires `preserve-reproduction-fidelity` and `separate-replay-from-takeover`.
