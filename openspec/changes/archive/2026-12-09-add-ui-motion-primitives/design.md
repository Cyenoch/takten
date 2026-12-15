# Design

`createInputGuard` compares the current UI time to a deadline. `guardedPress` supplies `canPress` and `onPress` to a box or other pressable. The pointer controller captures eligibility for each gesture independently of the pressed styling. Keyboard and pad confirm sample the guard immediately before starting the press. A direct `ui.press` evaluates it at the call site. Activation sounds require an eligible press.

`createRejector` shares one cooldown across the nodes passed to it and uses the existing shake primitive and UI clock. It reads the platform display's reduced-motion preference, which is also used for camera shake. Keep all application-specific motion values in the caller's theme. `pressStyle` accepts caller-provided scale and transition, and the node's normal transition controls its release.

The timeline's finish path can bypass callback cues while retaining its existing visual completion and settlement behavior.
