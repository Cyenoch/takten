# Focus wrap and hover defaults

## Why

Games want one menu feel across every screen: the focus wraps at the edges and the mouse and the keys share one cursor. Turning wrap on scope by scope misses screens with no scope open, and hover only restyled a control without moving the focus, so the keys started from somewhere else.

## What Changes

- `UiOptions.wrapFocus` sets the wrap for the screen with no scope open and for scopes and seats that do not set their own.
- `UiOptions.focusOnHover` lets a control the mouse moves onto take the focus, so keyboard and gamepad navigation continue from it.

## Capabilities

### Modified Capabilities

- `system-ui-focus` specifies the wrap default and focus on hover.

## Impact

The focus controller, seat channels, `FocusScope` and `Popover` read the wrap default. The pointer controller hands hovered focusable controls to the controller that owns them. Both options default to false.
