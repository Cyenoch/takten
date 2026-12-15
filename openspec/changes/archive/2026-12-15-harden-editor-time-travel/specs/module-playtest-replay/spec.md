## ADDED Requirements

### Requirement: Scrubbing a paused run

While the pointer holds the timeline scrubber, the system SHALL pause the run and move the game to the requested step within a per-frame time budget, replaying only from the nearest state kept at or before that step, including states kept while the run was played. Panels that show entities and values SHALL follow once the scrubber rests or is released. A jump that has not arrived SHALL arrive before a single step or a resume is carried out.

#### Scenario: Scrubbing back in a long run

- **WHEN** a run of 600 steps is paused and the scrubber is moved to step 590
- **THEN** fewer than 120 steps are replayed and the state equals the one recorded for step 590

#### Scenario: Stepping right after a jump was requested

- **WHEN** a jump to step 8 is requested and a single step is asked for before the jump arrived
- **THEN** the run is at step 9

### Requirement: The last frame and replay divergence

The system SHALL restore the exact state the run was paused on when the scrubber returns to the last step, whether or not replaying reproduces it. When replaying without edits ends a step in another state than the one recorded, the system SHALL report the first such step for every frame after it, and resuming on such a frame SHALL continue from the last frame without discarding recorded steps. Resuming on a reproduced earlier frame SHALL discard the later steps and say so beforehand.

#### Scenario: Returning to the last frame

- **WHEN** state was changed outside of the steps at step 50, the run is paused at step 80, scrubbed to 30 and back to 80
- **THEN** the state hash equals the one the run was paused on

#### Scenario: Resuming on a diverged frame

- **WHEN** the same run is scrubbed to step 70 and resumed
- **THEN** it continues from step 80 and the timeline still ends at 80

### Requirement: Frames that cannot be drawn while paused

When the game fails to draw a frame while no step is running, the system SHALL report the failure once and keep the scrubber usable. It SHALL NOT treat it as a failed simulation step.

The same failure is reported once until the run resumes, however many frames or entities it comes from.

#### Scenario: A scrubbed frame that the game cannot draw

- **WHEN** the game throws while drawing three consecutive paused frames
- **THEN** one error is reported, the run stays paused, and the scrubber can return to the last step and resume

### Requirement: Leaving a fault with the scrubber

When a step has failed and the pointer drags the scrubber to a step before the failed one, the system SHALL follow the pointer as in any other drag: panels and sandbox restores wait until the scrubber rests or is released. Resuming on a frame that replaying could not reproduce SHALL bring the service sandbox to the step where the run continues. An edit of one step SHALL keep the states kept before that step.

#### Scenario: Dragging back out of a fault

- **WHEN** a step fails and the scrubber is dragged over three earlier steps before it is released
- **THEN** the run is scrubbing during the drag, panels and seek hooks run once on release, and the run is paused

#### Scenario: Editing one step in a long run

- **WHEN** a run of 600 steps is edited at step 400 with step scope and then scrubbed to step 300
- **THEN** fewer than 120 steps are replayed and the state equals the one recorded for step 300

### Requirement: The service sandbox follows a jump before the run goes on

After a jump the system SHALL ask the service sandbox to follow once, whoever asks again for the same place while it still restores, and SHALL NOT run a step or a gameplay frame callback of a resumed run before the sandbox has answered.

#### Scenario: Resuming while the sandbox restores

- **WHEN** a paused run is sent to step 5, resumed, and three frames pass before the sandbox has answered
- **THEN** the run is still at step 5 and no gameplay frame callback has run; after the answer the run advances

### Requirement: A service sandbox that does not follow

When the service sandbox refuses a jump or does not answer it in time, the system SHALL rest the run and say why. It is not a failed step: no part of the timeline is closed. A step, a resume or a jump asks the sandbox again, and only its answer lets the game go on. What the developer tools show of the sandbox SHALL NOT hold the run back.

#### Scenario: The sandbox never answers

- **WHEN** a paused run is sent to step 5 and the sandbox does not answer within its time
- **THEN** the run rests at step 5 with that reason and is not faulted; a step asked for while the sandbox still refuses is not taken; a jump forward goes there; once the sandbox answers, a step is taken and the reason is gone

### Requirement: What the game stores outside of a step

What a game writes to the sandbox storage between two steps is part of what was played and no outcome of a step. The system SHALL keep such a write with the step count it was made at, and a replay that comes to that step count SHALL make it again, also the replay from the beginning after an edit of an initial value. A frame before that step count SHALL NOT hold it.

#### Scenario: Editing an initial value after a save was written

- **WHEN** a game stores its progress between steps 20 and 21, plays on to step 40, is sent to step 30, and an initial value is edited
- **THEN** the storage at step 30 holds the progress, at step 10 it does not, and after resuming it still does

#### Scenario: The edited game writes the same key

- **WHEN** an edit makes a replayed step write a storage key that the earlier run wrote between steps afterwards
- **THEN** the key holds what the replayed step wrote; a key that the replayed steps do not write holds what the earlier run wrote between steps, also where the edited game would not have written it
