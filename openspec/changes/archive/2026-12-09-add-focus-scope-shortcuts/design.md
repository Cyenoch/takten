## Decisions

`FocusController.bindShortcuts` binds a record of shortcut names to bindings and handlers on the active scope. `FocusChannelOptions.shortcuts` binds a seat's shortcuts at registration. Callers can reuse the physical key codes and pad button indices through `FocusController.shortcutBinding` for prompt construction with the existing input labels.

Evaluate shortcuts on the active scope through the existing keyboard and gamepad filters. A handler returning `false` lets routing proceed. Track physical button edges in the router before masking devices and retain consumption through release, even if the handler closes its scope. Routing remains presentation state. The fixed-step sampler still records the routed input on each runtime target.
