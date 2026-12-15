## Why

Menus need to handle their shortcuts on the assigned keyboard and gamepad even while they own input. The same bindings should drive the prompts.

## What Changes

Add named shortcut bindings on focus scopes. Dispatch press edges before navigation and game input routing.

## Capabilities

### Modified Capabilities

- `system-ui-focus` gains consumable scope shortcuts.

## Impact

`@takten/ui` owns shortcut dispatch for global and seat focus scopes on all presentation targets.
