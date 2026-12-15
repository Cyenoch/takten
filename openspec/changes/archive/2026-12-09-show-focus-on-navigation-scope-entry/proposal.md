# Visible focus on navigation scope entry

## Why

A new screen needs a visible cursor for players using a keyboard or gamepad. Focus styling and focus-triggered help depend on that cursor.

## What Changes

- Show initial focus for keyboard and gamepad navigation in single-player scopes and local seats.
- Keep focus hidden when opening from pointer input until the player navigates.
- Use the platform's primary pointer to choose focus visibility before the first input.

## Capabilities

### Modified Capabilities

- `system-ui-focus` specifies initial focus visibility by input device.

## Impact

The focus controller and router coordinate scope entry. Existing focus styles and tooltips read the resulting visibility.
