# Spec Delta

## ADDED Requirements

### Requirement: Shared 3D animation workspace

The Editor SHALL open imported and voxel models from the Content Browser or a scene placement in the existing Animation workspace. Authors SHALL be able to select a scene, clip, bone, rigid target and affected tracks, inspect hierarchy and axes, pose in local or model space, navigate to the rest pose and return to the same placement. Preview SHALL have an independent camera and silent playback controls.

#### Scenario: Start from an imported character

- **WHEN** an author selects a skinned GLB in a scene, opens Animate, selects the head bone in the viewport and rotates it
- **THEN** the corresponding tree and tracks are selected, the weighted mesh follows the provisional pose, and the author can key or discard it without advancing the game

#### Scenario: Focus and lifetime

- **WHEN** a user switches between animation editing, a text input and Play history, then closes the model during a preview
- **THEN** shortcuts act only in the focused context, late preview frames are ignored and the model view releases its jobs, listeners and resources

### Requirement: Pose and clip editing

The shared timeline SHALL support frame snapping, scrubbing, stepping, playback direction, speed, range looping, key insertion and replacement, multi-selection, retiming, copying, splitting, trimming, curves, pose mirroring and auto-key. Quaternion components SHALL move together. An accepted gesture SHALL be a single revision-checked history entry. The author SHALL be able to inspect a sampled path and neighboring poses.

#### Scenario: Make a cycle

- **WHEN** an author copies a pose, mirrors paired limbs halfway through a clip, keys the end, retimes a range and steps across the seam
- **THEN** the editor shows start and end transforms, contact drift and curve changes, reports collisions before overwriting keys and undo restores the prior range together

#### Scenario: Preview a compatible character action

- **WHEN** the author chooses a take from another project model
- **THEN** the workspace shows the target mapping, omitted tracks, joint compatibility and a preview on the destination mesh before the author accepts an independent take

#### Scenario: Cancel or lose a pose edit

- **WHEN** a user cancels a drag, loses capture or receives an agent revision during an auto-key manipulation
- **THEN** the accepted pose is restored, obsolete keys never enter history and the competing edit is shown at its own revision

### Requirement: Whole-part rig workflow

Authors SHALL be able to create a voxel rig manually or from an editable biped template, set joint pivots, parent and mirror limbs, bind, unbind and reassign whole parts. Rest and animation editing SHALL be distinct modes. The tools SHALL highlight assigned cells, unbound parts, hierarchy conflicts and the cost of preserving moving interfaces.

#### Scenario: Diagnose an elbow

- **WHEN** an author bends a mirrored arm and discovers that a cuff follows the torso
- **THEN** selecting the cuff reveals the current joint, reassigning it preserves rest placement and the test pose and its undo show the correct assignments

#### Scenario: Rest edit affects existing actions

- **WHEN** the author reparents a keyed elbow or moves a pivot used by equipment
- **THEN** the workspace previews affected poses, keys and sockets and requires an explicit decision before committing the rest change

### Requirement: Playable character review

The Editor SHALL let authors connect a model take to ordinary game clips and machines, set transitions and masks, edit registered events and markers, preview socket attachments and root trajectories and inspect the resulting in-game pose. Preview scrubbing SHALL suppress gameplay and presentation side effects.

#### Scenario: Inspect a strike

- **WHEN** an author triggers an upper-body attack while walking, scrubs to contact and interrupts the attack before its event
- **THEN** the timeline shows the active layers, weights and marker time, the held item follows the hand, the legs continue walking and the interrupted simulation emits no late contact

### Requirement: Directed limb and aim editing

Authors SHALL be able to position a hand or foot using a target and bend hint, aim a joint and compare the result with the keyed pose. The Editor SHALL distinguish a live adjustment from accepted animation keys.

#### Scenario: Key a grip

- **WHEN** an artist drags a wrist to a prop handle and accepts the solved pose at the contact frame
- **THEN** the editor shows the arm's bend direction and distance error, a single keying action records the affected local rotations and scrubbing back to this frame reproduces the grip
