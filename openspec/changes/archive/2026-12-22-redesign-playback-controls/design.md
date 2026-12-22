# Design

## Context

`packages/tools/editor/src/client/play/plugin.tsx` currently registers controls in the top and subtop areas. The viewport has another run indicator. A paused step and a “Playing” scene label can appear together. At 1024 pixels the scene name can wrap to a line by itself. The existing layout test in `playbarAndToast.test.tsx` checks overlap and overflow but a wrapped line can satisfy both.

## Goals / Non-Goals

Make the next action and the displayed frame clear during play, rewind, failure and recovery. Reuse Editor controls, tokens, messages and command registration in browser and desktop. Keep the game area's geometry stable during transient state changes. The detailed event and entity investigation tools live in `expose-replay-debugging-to-agents`.

## Decisions

### Place each action where its result is visible

| Surface                            | Controls                                                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Workspace play group               | Project or selected-target start, stop, restart                                                                                     |
| Game viewport footer               | State, first, previous step, play or pause, next step, last, speed, position, timeline and explicit Take over or Return to original |
| Inspector                          | Named Initial value or This step scope beside permitted fields, pending edits and promotion                                         |
| Viewport display menu              | Fit, aspect and display preferences                                                                                                 |
| Recording menu and command palette | Import, export and related diagnostics                                                                                              |
| Sandbox panel                      | Environment, network conditions, service details and reconnection                                                                   |

Place transport above a labelled time ruler. Map the ruler, scene clips, input intervals, event targets and playhead to one coordinate system. A sample at step N covers the interval from N−1 to N. Group subpixel samples for display and look up the exact recorded actions on hover. Keep marked edits, faults and transitions individually reachable through a collision menu. Zoom around the pointer or current step and pan without seeking. Fitting restores the full retained interval.

The scene and UI preview apps run startup so authored presentation can be inspected. Preserve requested music state without opening any music track for those apps. A staged Play session needs reversible suspension until activated.

Use responsive grouping based on available viewport width. At compact widths keep the timeline, play/pause, step position and status directly available. Move secondary actions into a named menu and keep takeover reachable as a distinct labelled decision. Use a deliberate compact row layout with stable dimensions across states. Avoid isolated wrap lines, decorative edge strips and redundant status colors. A top-only design loses space to project navigation and makes keyboard focus drift between unrelated panels.

### Project the session state into every action

Use `PlaySession`'s current action, reason and actual step. The control surface consumes this model and raises intents. It never infers permissions from the playhead or maintains its own running flag. Present live, paused live, paused history, replaying and attempt origin distinctly in words. A pending seek shows a target marker separate from actual elapsed time. A disabled interaction updates pointer, focus, keyboard, menu and appearance together, including the speed selector and ruler.

During a service wait or error, present what is blocked and a valid recovery such as retry, inspect an earlier step or return to a captured tail. Put diagnostic codes and redacted details in an expandable surface. Avoid inline messages that push the game. Keep the first divergence and restored step discoverable after recovery. Never advertise a missing tail.

### Route keyboard input by focus

Use the Editor shortcut dispatcher and existing accessible controls. Give modals, text entry, IME composition, menus, native button activation and captured game input precedence for their own keys. Outside those owners F9 invokes the session toggle. Timeline Space performs the same action. A pointer step returns focus to the timeline while keyboard navigation preserves normal button semantics. Preserve a reachable input-release action.

On the timeline use Left and Right for one step, Shift with either for ten, and Home and End for retained endpoints. Keep command bindings discoverable for hardware where function keys are reserved. Map punctuation shortcuts using physical key identity with appropriate displayed bindings and keep arrow access independent of keyboard layout. Apply the same guards to the command palette.

Use a labelled slider with actual position, first and last bounds and readable time. Announce settled changes without narrating every render. Give small event glyphs larger hit areas and offer an ordered chooser for collisions. Focus remains visible and returns to the invoker on dismissal. No action relies only on color or hover.

## Risks / Trade-offs

- State text expands in translation. Use English and Simplified Chinese, long scene names, large step counts, light and dark themes and both side panels in visual checks.
- Geometry checks miss hierarchy and unintended wrapping. Verify control row membership, full text bounds, stable viewport rectangles and marker hit regions. Inspect full-resolution captures at 1440 by 900, 1024 by 720 and a 390 CSS-pixel viewport.
- Moving controls can disrupt game keyboard input. Exercise actual keyboard, pointer, blur, focus capture and modal routes in browser and desktop.

## Migration Plan

Reuse existing action IDs and route them through the shared action policy before moving controls. Remove the duplicate status and superseded subtop group after viewport integration. Keep panel identity and saved layout recovery for the sandbox. This is a tool-only change. Preserve the safe session policy even if the presentation changes are rolled back.
