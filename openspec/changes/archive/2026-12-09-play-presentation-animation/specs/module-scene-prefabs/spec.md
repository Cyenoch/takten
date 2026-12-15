## ADDED Requirements

### Requirement: Presentation prefab timeline preview

The timeline editor SHALL sample the pose of a presentation prefab at the playhead and support editing named marker keys through undoable clip commands. Preview MUST NOT dispatch markers or gameplay cues.

#### Scenario: Scrub a presentation prefab

- **GIVEN** a prefab with named animated parts and a clip with a marker track
- **WHEN** the designer scrubs to a different playhead time
- **THEN** the parts show the sampled pose and the marker track remains editable without any cue being sent.
