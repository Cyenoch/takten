## ADDED Requirements

### Requirement: Direct a spatial sequence on the shared timeline

The Editor SHALL open and create spatial sequences from project assets. On the shared timeline an author SHALL be able to place cuts, choose and reuse cameras, edit camera and subject paths, lens, depth of field and tracking, and retime actor actions, props, audio, subtitle references and events. Each accepted gesture SHALL be one revision-checked project history entry.

#### Scenario: Cut back to a camera and adjust its focus

- **WHEN** an author cuts back to an earlier camera, keys its focal length, moves a group of keys and reopens the saved sequence
- **THEN** the active camera at each cut, lens samples, key times and referenced actions match the edits
- **AND** undo and redo move the group together without affecting other tracks

#### Scenario: Cancel or lose a gesture

- **WHEN** an author cancels a drag, loses pointer capture, collides with an existing key or receives a competing revision
- **THEN** the workspace returns to the accepted document, explains any conflict and leaves the rejected change out of history

### Requirement: Inspect a sequence in the game scene

The Editor SHALL preview the bound game scene at the sequence's fixed rate. Scrubbing and single-frame navigation SHALL be silent, isolate game input and saves, and show the active shot and poses at the drawn frame. Inspection SHALL report solved contact positions, error and remaining penetration at that frame and distinguish missing samples from a measured zero.

#### Scenario: Drag across a cut in both directions

- **WHEN** an author drags the ruler across a cut, steps back by keyboard and returns to the cut
- **THEN** the drawn scene, camera, actors, props and subtitle match the same game step, without replaying a one-shot or advancing another session
- **AND** an outstanding seek identifies the requested frame independently of the frame on screen

#### Scenario: Review a contact after an edit

- **WHEN** an author adjusts a subject path, seeks to a contact and then undoes the adjustment
- **THEN** the diagnostic names the joint and contact and follows the solved pose for each version
- **AND** closing the document releases its preview and prevents pending work from publishing into a different scene

### Requirement: Align sequence audio and export the reviewed version

The Editor SHALL display waveforms derived from the actual sound assets at the authored times, identify unavailable sources and keep event markers and subtitle intervals on the same scale. Export SHALL capture the selected project revision, report progress, support cancellation and distinguish the delivered file from a failed or cancelled job.

#### Scenario: Align a sound with a subtitle

- **WHEN** an author trims a sound, moves a cue, zooms the timeline and changes the subtitle interval
- **THEN** waveform peaks follow the source offset and playback rate, silence remains silent and the cue and subtitle stay aligned with the chosen frames

#### Scenario: Export from the timeline

- **WHEN** an author starts export, cancels and starts again from a newer revision
- **THEN** the cancelled request cannot replace the new job's progress or output
- **AND** success reports the path and frame count from the finished movie and a rejected request reports its error
