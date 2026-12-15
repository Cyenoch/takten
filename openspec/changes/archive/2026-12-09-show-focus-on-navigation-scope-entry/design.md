# Design

`PlatformInput.touchPrimary` sets the initial focus mode. Web reads the primary pointer media query and mini-game hosts report whether they have mouse support. The router then records whether the last input came from a pointer. Gamepad input updates the global mode even when a seat owns the pad, so a seat shortcut can open a global scope with visible focus. Mouse and pen continue to use keyboard prompts.

A new seat with keyboard routing disabled starts with visible focus if a matching gamepad is attached. Seats that accept keyboard input use the current UI input mode and prefer a matching pad if the UI is using gamepad prompts. Each assigned seat then tracks its own input mode for nested scopes. Matching shortcuts update that mode before invoking their handlers, since a handler can open a scope synchronously. The existing layout settlement selects the initial control.
