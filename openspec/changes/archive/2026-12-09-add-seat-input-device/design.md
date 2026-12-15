## Decisions

Expose `FocusChannel.inputDevice` as a read signal with a discriminated device value. Gamepad values include the pad index and ID for glyph selection. Update it from the seat's routed keys, gamepads and pointers. The key hint resolver receives the owning channel as an optional third argument. Reactive rich text prompts use that channel when attached and otherwise use the global UI device.
