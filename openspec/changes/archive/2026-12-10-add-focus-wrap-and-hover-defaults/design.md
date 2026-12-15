# Design

A scope's `wrapFocus` stays optional down to the focus controller, which falls back to its own default from `UiOptions.wrapFocus`; seat controllers take the same default. The screen with no scope open uses the default directly.

Hover focus runs only on a real mouse move without buttons. A control that appears under a resting mouse does not take the focus, so a keyboard player keeps the default focus of a new screen. The deepest focusable control on the hovered path goes to the seat that owns it, or else to the single-player controller, which ignores what is outside its open scope. Hover focus does not scroll and keeps the current focus visibility: the mouse alone does not show the keyboard highlight.
