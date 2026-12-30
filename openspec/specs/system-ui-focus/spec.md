# UI Primitives & Multi-Focus

## Purpose

`@takten/ui` owns the retained UI tree, layout, widget state, themes and focus routing. Text and rendering own measurement and drawing. Platform owns native text input and optional accessibility integration. Presentation reads the world without writing it.

## Requirements

### Requirement: Retained layout and world anchors

The system SHALL support flex and grid layout, virtualized scrolling, paging and clipping, and the primitives that themed controls build on; the themed controls themselves are owned by `@takten/ui-kit`. Invalidate layout by dependency. Update entity anchors and off-screen indicators during camera movement without relaying out unrelated trees.

#### Scenario: Retained layout and world anchors

- **WHEN** a test will run the same HUD on notched and rectangular displays
- **THEN** Controls avoid reserved regions, off-screen markers clamp correctly and anchored labels follow the camera without unrelated layout work.

### Requirement: Seat focus and modal routing

The system SHALL track focus and navigation independently per seat and viewport and define directional ties, nested scope behavior, capture and modal restoration. The system SHALL provide usable defaults for keyboard, gamepad, pointer and touch, including text input and visible focus.

#### Scenario: Seat focus and modal routing

- **WHEN** a test will navigate, confirm and cancel in two simultaneous focus scopes using distinct controllers
- **THEN** Opening and closing a modal restores prior focus. Complete a basic inventory or dialogue flow without a pointer.

### Requirement: Safe areas and accessibility

The system SHALL keep controls within safe areas and outside host-obscured rectangles and support explicit safe-area padding, device preview and predictable scaling. The system SHALL keep the accessibility adapter platform-specific and expose semantic roles, values and actions.

#### Scenario: Safe areas and accessibility case 1

- **WHEN** a test will run the same HUD on notched and rectangular displays
- **THEN** Controls avoid reserved regions, off-screen markers clamp correctly and anchored labels follow the camera without unrelated layout work.

#### Scenario: Safe areas and accessibility case 2

- **WHEN** a test will retarget a control transition midway, then sustain a burst of 200 feedback events
- **THEN** Check visual continuity, bounded widget count, correct clipping and no duplicate feedback after replay. Where supported, inspect a slider's announced name, role and value.

### Requirement: Motion, clipping and feedback

The system SHALL support interruptible visual transitions, group opacity and layout motion. A retargeted spring preserves velocity. Pool high-volume feedback and suppress repeated animation and sound events during rollback. The system SHALL use efficient clip primitives for rectangular progress and scrolling content.

#### Scenario: Motion, clipping and feedback

- **WHEN** a test will retarget a control transition midway, then sustain a burst of 200 feedback events
- **THEN** Check visual continuity, bounded widget count, correct clipping and no duplicate feedback after replay. Where supported, inspect a slider's announced name, role and value.

### Requirement: Consumable focus scope shortcuts

The system SHALL dispatch named key and gamepad button press edges to the active focus scope for the owning seat before masking game input. A consumed press SHALL stay masked through release. The scope SHALL expose the bindings used for dispatch so callers can derive device prompts. Global modal focus SHALL take precedence over seat scopes.

#### Scenario: Independent seat presses

- **GIVEN** two active seat scopes with the same named shortcut bound to button X and different physical keys
- **WHEN** the second seat presses X while the first seat still holds X
- **THEN** the second seat receives one shortcut press and the first seat receives no repeat.

#### Scenario: Consume a press that closes a scope

- **GIVEN** a scope shortcut and a game action on the same button
- **WHEN** the shortcut consumes the press and closes the scope
- **THEN** the game receives the button only on a subsequent press after release.

### Requirement: Seat-owned overlay focus

The system SHALL allow a focus channel to open a scope for an overlay node outside the channel's base subtree. The active overlay SHALL use the channel's keyboard, controller and pointer routing. Closing the active overlay SHALL restore that seat's previous focus while other seats remain interactive.

#### Scenario: Dismiss a seat overlay

- **GIVEN** two active seats and a portaled overlay open for the first seat
- **WHEN** the second seat navigates and the first seat dismisses its overlay with Back
- **THEN** the second seat's navigation is applied and the first seat resumes at its prior focus.

### Requirement: Seat input devices for prompts

The system SHALL track the last input device independently for each focus channel and identify the gamepad when applicable. A key hint resolver inside a channel SHALL receive that channel so it can derive seat-specific prompts.

#### Scenario: Render prompts for two devices

- **GIVEN** two seats with prompts and different assigned devices
- **WHEN** one seat uses a gamepad and the other uses a keyboard
- **THEN** the prompt resolver receives the corresponding device and channel for each seat.

### Requirement: Press entry protection

The UI SHALL allow an activation predicate on a pressable. The predicate SHALL be sampled at the original gesture start or at the instant of a direct activation. A blocked gesture SHALL trigger neither activation nor its sound.

#### Scenario: Drag back into a protected button

- **GIVEN** a pointer starts a press before a screen's input guard opens
- **WHEN** it leaves the target, returns after the guard opens, and releases
- **THEN** the action is suppressed and a new press can activate it.

### Requirement: Shared rejection feedback

The UI SHALL allow a caller to throttle rejection shakes and their companion callback across targets using elapsed UI time, with caller-defined motion values. With reduced motion enabled, it SHALL skip the shake and retain the callback.

#### Scenario: Repeated invalid actions

- **GIVEN** two targets share the same rejection feedback
- **WHEN** both requests arrive within its cooldown
- **THEN** only the first shakes and calls the callback, and a request after the cooldown can do both again.

### Requirement: Silent timeline completion

The UI timeline SHALL allow explicit completion without dispatching pending callback cues. It SHALL settle visual tracks as it would on ordinary completion.

#### Scenario: Skip a timed reveal

- **GIVEN** a running timeline with later visual tracks and a sound cue
- **WHEN** the caller completes the timeline silently
- **THEN** the visual tracks finish, the completion promise resolves, and the sound cue does not run.

### Requirement: Initial focus visibility by input device

A focus scope SHALL show the initial focus when opened for keyboard or gamepad navigation. A pointer-driven scope SHALL keep the initial focus hidden until navigation input. Pointer use SHALL hide focus for the controller that owns the pointer.

#### Scenario: A menu opens before any input

- **WHEN** the first global focus scope settles before the player uses an input device
- **THEN** the initial focus is visible on desktop and hidden when the platform reports touch as the primary pointer.

#### Scenario: Controller takes a seat in a new screen

- **GIVEN** a seat is assigned to gamepad navigation
- **WHEN** its focus scope opens with a focusable control
- **THEN** the initial focus is visible as soon as layout settles and can trigger its tooltip without another input.

#### Scenario: A gamepad seat opens a global menu

- **GIVEN** a mouse press was the last input in a local multiplayer screen
- **WHEN** a gamepad seat opens a global focus scope with a controller shortcut
- **THEN** the global scope shows its initial focus as soon as layout settles.

#### Scenario: Mouse opens a screen

- **GIVEN** a screen opens from a mouse press
- **WHEN** its focus scope settles and the player later navigates with the keyboard
- **THEN** the initial focus stays hidden until the keyboard navigation reveals focus.

### Requirement: Focus wrap default

`UiOptions.wrapFocus` SHALL set whether focus navigation past the last control leads back to the first, for the screen with no scope open and for scopes and seats that do not set `wrapFocus`. A scope that sets `wrapFocus` SHALL keep its own setting. The default SHALL be false.

#### Scenario: A screen without a scope wraps

- **GIVEN** `wrapFocus` is true and no scope is open
- **WHEN** the player moves up from the first control in a column
- **THEN** the focus goes to the last control of that column.

#### Scenario: A scope turns wrap off

- **GIVEN** `wrapFocus` is true
- **WHEN** a scope opened with `wrapFocus: false` has its last control focused and the player moves past it
- **THEN** the focus stays on that control.

### Requirement: Focus on hover

With `UiOptions.focusOnHover`, a mouse moving onto a focusable control in the open scope SHALL move the focus to it without scrolling, so keyboard and gamepad navigation continue from it. A control that appears under a resting mouse SHALL NOT take the focus. Without the option, the mouse SHALL leave the focus unchanged.

#### Scenario: Keys continue from the hovered control

- **GIVEN** `focusOnHover` is true and the first of three stacked controls has the focus
- **WHEN** the mouse moves onto the second control and the player then presses down
- **THEN** the focus moves to the third control.

### Requirement: Skin and theme parts on core controls

Core controls in `@takten/ui-kit` (`Button`, `Toggle`, and `ProgressBar`) SHALL accept per-instance `skin` overrides and theme-level `kitParts` definitions while keeping clean default styles when neither is supplied. Customizing `skin` or `parts` SHALL preserve control-owned interaction, focus, keyboard/gamepad/pointer handling, minimum touch target sizing, press guard (`canPress`), and disabled behavior.

#### Scenario: Theme parts and instance skin customize Button, Toggle, and ProgressBar

- **GIVEN** a theme defining `"button.root"`, `"toggle.track"`, `"toggle.thumb"`, and `"progressbar.fill"` via `kitParts` and a control instance providing its own `skin`
- **WHEN** the controls are mounted, focused, pressed, or disabled on phone and desktop viewports
- **THEN** the instance `skin` takes precedence over theme `parts`, theme `parts` take precedence over built-in defaults, and minimum touch target sizing, focus, `canPress`, and disabled state remain enforced.

### Requirement: Consistent scaled bounds in popup placement

Popup placement and collision avoidance in `@takten/ui-kit` (`Positioner`, `Tooltip`, `RichTooltip`, `Popover`, and `keepClearOfPopups`) SHALL compute anchor bounds, focus obstacles, and kept-clear areas using the same effective post-scale visual bounds of each target control and its unclipped subtree.

#### Scenario: Wide scaled control keeps its tooltip visible and non-overlapping

- **GIVEN** a wide row control (including a single JSX child of `Tooltip` or `RichTooltip`) whose visual transform scales above one when focused and is tracked by focus or `keepClearOfPopups`
- **WHEN** the control gains focus and its tooltip opens beside or below it
- **THEN** the tooltip is placed clear of the post-scale visual bounds without overlapping the scaled control or hiding when room exists outside the scaled box.

### Requirement: Scoped shortcut navigation intent and focus-visible activation

Scoped and widget-attached shortcuts (`FocusShortcutBinding.navigation`, supporting `boolean | "takeover" | "yield"`) SHALL coordinate cleanly with focus navigation and enter keyboard/gamepad focus-visible mode when triggered after pointer interaction, unless the shortcut declines by returning `false`.

#### Scenario: Navigation shortcut restores focus-visible mode after pointer click

- **GIVEN** pointer interaction has hidden the focus ring in a focus scope or seat
- **WHEN** the user triggers a scoped or widget shortcut declared with `navigation: true` or `"takeover"`
- **THEN** the scope or seat switches to focus-visible mode and ensures a control has visible focus when accepted.

#### Scenario: Takeover and yield resolve key/button conflicts predictably

- **GIVEN** a shortcut binding shares a key or gamepad button with directional or shoulder navigation
- **WHEN** the shared key or gamepad button is pressed
- **THEN** `"takeover"` runs the shortcut first (passing to navigation only if it returns `false`), whereas `"yield"` runs focus navigation first and invokes the shortcut only if navigation did not consume the input.

### Requirement: Custom Tabs rendering and paging bindings

`Tabs` in `@takten/ui-kit` SHALL support custom tab rendering (`renderTab`), per-part theming (`"tabs.tab"`, `"tabs.indicator"`, and `skin`), and configurable paging keys/buttons (`paging` options with `previousKeys`, `nextKeys`, `previousButtons`, `nextButtons`, `wrap`, `shoulder`, and `navigation` intent).

#### Scenario: Custom tab rendering and skinning preserve interaction and selection state

- **GIVEN** a `Tabs` instance with `renderTab`, `skin.tab` / `skin.indicator`, or theme `kitParts` for `"tabs.tab"` and `"tabs.indicator"`
- **WHEN** tabs are focused, hovered, selected, or disabled
- **THEN** custom tab content renders with reactive `TabRenderState`, styled tab/indicator visuals apply without overriding layout padding/radius, and indicator placement tracks the active tab.

#### Scenario: Paging shortcuts support wrap, clamp, shoulder opt-out, and focus-visible switching

- **GIVEN** `Tabs` configured with `paging` bindings after pointer interaction hid focus visibility
- **WHEN** the user triggers next/previous paging keys or gamepad buttons
- **THEN** tabs step or wrap/clamp per `paging.wrap`, respect `paging.shoulder: false`, and enter focus-visible mode per `paging.navigation`.

### Requirement: Popup Arrow part and VirtualList popover stability

`@takten/ui-kit` SHALL provide a styled `Arrow` part (`arrow.root`, `popover.arrow`, `tooltip.arrow`) that tracks its enclosing `Positioner` side and `anchorOffset` and hides when docked or hidden. `VirtualList` SHALL keep mounted items stable during reordering or list shrinking without prematurely disposing still-visible rows or closing anchored popovers until their anchor unmounts or scrolls out of view.

#### Scenario: Anchored popover survives list rebinding while visible and closes on scroll-out

- **GIVEN** a `VirtualList` using `by` with an open `Popover` anchored to a visible row
- **WHEN** the list items reorder, update, or shrink while that logical key stays in the visible range
- **THEN** the anchored row remains mounted and the `Popover` stays open without spurious `onClose`; once scrolled out of the visible window, the unmounting row invokes `onClose` cleanly.

#### Scenario: Arrow tracks placement side and clamped anchor center

- **GIVEN** a `Popover`, `Tooltip`, or `RichTooltip` with `arrow` enabled or themed via `kitParts`
- **WHEN** the popup flips sides or shifts along an edge near the viewport boundary
- **THEN** the `Arrow` attaches to the anchor-facing edge, aligns with `anchorOffset` clamped inside the panel bounds, and hides cleanly if the popup docks or hides.

### Requirement: Decoupled PrefabPortrait UI control

`@takten/ui-kit` SHALL provide `PrefabPortrait` and `PrefabPortraitProvider` bound to a backend-agnostic `PrefabPortraitSource` without coupling `@takten/ui-kit` to Pixi internals. `PrefabPortrait` SHALL support reactive `prefab`, `partId`, and `overrides` inputs, `"portrait.root"` and `"portrait.frame"` skinning via `kitParts` and instance `skin`, `loading` and `fallback` slots, and deterministic release of acquired portrait handles on input change or unmount.

#### Scenario: Reactive switching, loading transition, skinning, and unmount release

- **GIVEN** a `PrefabPortrait` connected to a `PrefabPortraitSource` via `PrefabPortraitProvider` with `loading`, `fallback`, and custom `skin` / `kitParts`
- **WHEN** required assets transition from pending to loaded, reactive `prefab` or `overrides` change, and the component finally unmounts
- **THEN** `loading` renders until `"ready"` produces an `Image` with the acquired handle, switching inputs releases the previous portrait handle, `"portrait.root"` and `"portrait.frame"` styles apply with instance `skin` precedence, and unmounting releases all remaining portrait references.

### Requirement: Gamepad buttons of menus

The system SHALL let an application choose which gamepad buttons confirm, go back, hold and switch between groups in menus, with more than one button for the same, and keep the defaults for what is not chosen.

#### Scenario: Start goes back

- **WHEN** back is given to buttons 1 and 9 and each is pressed once in a menu
- **THEN** the menu is asked to go back twice

### Requirement: Component authoring entry

The system SHALL expose the operations that component libraries need and game code does not through a separate `@takten/ui/compose` entry: placing a node without restyling it, running code once per frame after sizes are known, joining host clearance, testing ancestry, and reading a node's rect clipped by its clipping ancestors.

#### Scenario: Placement without layout

- **GIVEN** a node placed through `@takten/ui/compose` in a per-frame placement callback
- **WHEN** its position changes every frame for 60 frames
- **THEN** it is drawn at each new position and no layout pass runs for other nodes

#### Scenario: Clipped rect of a scrolled-out node

- **GIVEN** a row inside a scroll container scrolled so the row is fully outside the container
- **WHEN** its clipped rect is read
- **THEN** the rect is empty

### Requirement: Seat-aware dismissal

With focus channels, a press SHALL belong to the seat whose pointer region holds it, and SHALL close only the dismissables owned by that seat (the seat of the dismissable's node or of its anchor) and those owned by no seat. A press that no pointer region holds SHALL close every dismissable outside of which it lands, as without channels. A press inside an open dismissable of any seat SHALL close nothing below it.

#### Scenario: Another seat's press keeps a popover open

- **GIVEN** two seats with pointer regions on the left and right halves, a popover of the left seat, and a dismissable of no seat
- **WHEN** the right seat taps a control in its half, then the left seat taps empty space in its half
- **THEN** the first tap presses the control and closes only the dismissable of no seat, and the second tap closes the left seat's popover

#### Scenario: A press of no seat closes every seat's popover

- **GIVEN** two seats whose pointer regions cover only part of the screen, each with an open popover
- **WHEN** a pointer presses neutral space outside both regions and outside every seat's nodes
- **THEN** both popovers close

#### Scenario: The owner's press on its blocked base

- **GIVEN** a seat with a popup open in the overlay layer on a seat-owned scope
- **WHEN** that seat presses a control of its own base panel behind the popup
- **THEN** the popup closes and the control does not react

#### Scenario: A mouse of no seat on a seat's panel

- **GIVEN** two seats without pointer regions and an open popover of the second seat
- **WHEN** the mouse presses a control in the first seat's panel
- **THEN** the control reacts and the second seat's popover closes

#### Scenario: A press inside another seat's popover

- **GIVEN** a popover of the right seat that reaches into the left seat's region, and an older popover of the left seat
- **WHEN** the left seat presses inside the right seat's popover
- **THEN** neither popover closes

### Requirement: View-scoped immediate unmount

`Ui.mount(view, { exit: false })` SHALL return an idempotent disposer that synchronously removes the mounted view, its overlays and its pending exits from painting and input. It SHALL cancel their motion and discard their shared element origins. Other views keep their own transitions. Omitting the option SHALL preserve animated unmounts. Removing content within a live view SHALL still follow its local exit settings.

#### Scenario: Dispose during a nested exit

- **GIVEN** a child and a portaled overlay are fading within a live view mounted with `exit: false`
- **WHEN** the owner disposes the view while another control has focus and a held press in that view
- **THEN** the view and its overlays disappear before the disposer returns, the press and focus are released, and their animations stop even with time paused

#### Scenario: Replace a shared element repeatedly

- **WHEN** a view is disposed immediately and a new view reuses its shared element ID at a different position in the same frame
- **THEN** the new element starts at its own position, including on successive replacements, and invoking an earlier disposer again leaves it visible

#### Scenario: Keep other views independent

- **WHEN** one view starts a default exit and another view is disposed immediately
- **THEN** the first view stays visible until its exit finishes and controls in a third live view continue to respond

### Requirement: Spatial follow and offscreen indicators

A spatial HUD anchor SHALL resolve a point, displayed entity or socket in the specified view. Inside points SHALL place the follow node. Outside points SHALL place the indicator in the safe viewport with its own bounds and host obstructions accounted for. Lost anchors, unavailable views, hidden subjects and behind, near, far or invalid projections SHALL hide both.

#### Scenario: Orbit an actor under a scaled panel

- **WHEN** two seats follow a rotating socket under translated and scaled parents through camera motion, zoom and UI scale changes
- **THEN** each visible origin follows its projected point within one UI pixel with no unrelated layout, and loss or slot reuse hides the old marker

#### Scenario: Aim past the host menu

- **WHEN** the target moves outside toward an obscured corner, then behind the camera and back
- **THEN** the whole indicator stays within the usable viewport clear of the host menu, reports clockwise direction from screen right and distance in metres, disappears behind the eye and yields to the returning label

### Requirement: Occurrence-aware spatial floating numbers

Floating feedback SHALL capture the world hit point at delivery, suppress duplicate occurrences per view and merge only matching full target identities and looks within the configured window. Untargeted entries SHALL stay distinct. Capacity retirement SHALL follow priority and be observable. Timeline replacement SHALL clear invalid samples.

#### Scenario: Eight targets in one step

- **WHEN** eight distinct targets are hit with capacity available, one hit repeats, a new occurrence strikes the same target and two untargeted entries arrive
- **THEN** all eight targets remain visible, only the new matching hit accumulates, the two untargeted values stay separate and moving the camera reprojects their captured points

#### Scenario: Rewind across slot reuse

- **WHEN** two seats display hits on the same actor, the pool fills, the actor is recycled and the timeline rewinds
- **THEN** each view has independent totals, retirement identifies its priority decision and the replacement and restored view inherit no stale value

#### Scenario: A second value appears while the first is rising

- **WHEN** hits with different looks arrive at the same visible point in a stationary view and one total grows during the overlap
- **THEN** placement SHALL keep their animated digits apart when a free candidate exists and preserve the captured world point through zoom and reprojection
- **AND** an optional offset SHALL move the label in layer units after projection without changing visibility of the source point

#### Scenario: Turn the camera toward another target

- **WHEN** a rising number would overlap a game-reserved screen region after reprojection
- **THEN** placement SHALL clear the region within the current view and safe area, or conceal the number until it fits again
- **AND** the number SHALL keep its original world point and lifetime

#### Scenario: Correct one hit in a total

- **WHEN** a rollback removes or replaces one of several merged once-event deliveries
- **THEN** the displayed amount SHALL include each surviving delivery once, anchored to the earliest surviving hit
- **AND** when a correction spans several displayed frames, the pool SHALL exclude unconfirmed amounts and restore reclaimed deliveries once within their original lifetime, subject to pool capacity

### Requirement: Host-aware 2D screen rehearsal

Authors SHALL exercise the same TSX screens with host safe areas, text scaling, CJK fallback, long translations, portraits, modal focus and input prompts. The rehearsal SHALL locate clipped interactive content and identify unavailable font coverage.

#### Scenario: Resize a localized inventory

- **WHEN** a portrait and Chinese labels load after opening a scrollable modal and the host rotates beneath a reserved system control
- **THEN** glyphs and targets stay within the usable area, focus stays on the same available action and returning to the prior view restores its selection

#### Scenario: Compare a missing glyph

- **WHEN** the selected locale needs a glyph absent from the primary font
- **THEN** the preview and host choose the declared fallback or report the missing glyph and affected source control
