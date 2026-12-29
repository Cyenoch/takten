# Spec Delta

## ADDED Requirements

### Requirement: Screen-space followers

`Follow` with `space: "screen"` SHALL read a position in viewport UI units during placement. A valid position SHALL align the specified fractional origin of the drawn box, defaulting to its centre, with the screen point through the parent transform. Motion of the point alone SHALL leave layout and style bindings idle. A missing or non-finite position SHALL conceal the subtree and remove it from hit testing until placement succeeds.

#### Scenario: Pointer tracking inside a transformed container

- **WHEN** a pointer moves each frame at UI scale two and a follower lies inside a translated, scaled container
- **THEN** its chosen anchor follows the pointer in UI units on each frame with zero additional layout placements or style evaluations

#### Scenario: Losing and recovering a target

- **WHEN** a target becomes unavailable or supplies a non-finite coordinate and later returns a valid position
- **THEN** the follower and its descendants lose visibility and hit testing while unavailable and resume at the current position on that valid frame

#### Scenario: First placement and input

- **WHEN** a follower mounts, including from a hover callback on the current frame
- **THEN** its subtree remains hidden and ineligible for focus or activation until placement succeeds, and a valid point is applied on its first displayed frame
- **AND** focus requested by a child during construction resolves through its mounted seat and respects the request's scroll preference

#### Scenario: Confirmation before popup placement

- **WHEN** a popup anchored to a follower receives input before its anchor is available
- **THEN** the popup's controls and scoped shortcuts stay inactive, and early confirmation preserves the requested initial item for use once placement succeeds

#### Scenario: Dismissing a popup above a pending choice

- **WHEN** a pointer closes a popup above multiple choices with a pending focus request on a follower
- **THEN** the returning scope discards the old request and the first confirmation reveals focus, activating a choice only if it is marked harmless
- **AND** an explicit blur or a restored snapshot with no focus target cancels pending requests in that controller's active scope

#### Scenario: Recycling a dialog trigger

- **WHEN** a focused row leaves the tree while a dialog is open and the same row is later reused
- **THEN** closing the dialog can restore only a continuously mounted control in the returning scope, and the recycled row cannot replay its previous focus request

#### Scenario: Changes to the drawn coordinate system

- **WHEN** motion, shared element handoff, placement callbacks or hover styles change the transform of a follower or an ancestor
- **THEN** the follower aligns to its single sample for that frame, hits use the drawn position, and ordinary placement callbacks run once
- **AND** a shared element inside a newly placed follower begins its flight at the previous holder's screen position, even if an ancestor starts its own flight in the same update

#### Scenario: Immediate disposal during shared handoff

- **WHEN** the previous view disposes itself with `exit: false` from a release handler while a follower takes over its shared ID
- **THEN** the follower appears at its own position and the next handoff starts from that displayed holder

#### Scenario: Cancelling interaction on target loss

- **WHEN** a follower loses its point during a press, capture, long press or keyboard or controller confirmation
- **THEN** the affected subtree relinquishes its own input and focus, the old gesture cannot activate it after recovery, and other seats retain their independent input
- **AND** a tooltip on that subtree stops painting immediately, including during a paused exit

#### Scenario: Restoring focus after world rollback

- **WHEN** world and UI snapshots restore a previously concealed follower with a saved global or per-seat focus target
- **THEN** the saved focus ID resolves after placement on the restored frame, before confirmation, provided that the control is reachable

### Requirement: Offscreen direction after placement

A visible 3D `Offscreen` marker with `onDirection` SHALL report its placed direction and distance once per update, after motion and obstacle avoidance.

#### Scenario: A moving ancestor changes the marker's clearance

- **WHEN** an ancestor's scale changes how far the marker must move to clear a host control
- **THEN** the reported angle and the marker's content state both point from the placed anchor toward the projected target
