# Tasks

## 1. Authoring

- [x] 1.1 Add the room fraction and opening reach with neutral defaults and validate serialized edits, including old documents, in the graphics3d authoring tests.
- [x] 1.2 Document dimensions, overlap and quality budgets in the package guide, regenerate the component references and run the documentation check.

## 2. View lighting

- [x] 2.1 Select and pack a bounded set of nearby volumes per view, reusing the visibility walk. Exercise overlapping rooms, destination exclusions, tier changes and large sets in renderer tests.
- [x] 2.2 Apply the table to physical indirect inputs on GL and WebGPU. Verify pixels for a shared floor, openings, moving instances, indirect reflections and independent fixtures.
- [x] 2.3 Exercise preparation, multiple views and resource recovery through the normal renderer entry points. Compare submitted work and timing with a neutral scene.
- [x] 2.4 Prepare a newly introduced interior after presentation. Verify that the displayed selection remains valid and the first updated frame reuses the prepared pipeline.
- [x] 2.5 Verify prepared changes with hemisphere lighting and a previously active local light. Compare the first display against the warmed GPU programs.
- [x] 2.6 Reproduce room and aperture changes at the perspective selection limits. Ease both transitions and check visible receivers, occupied rooms, camera turns, independent views and CPU cost under saturation.

## 3. Integration

- [x] 3.1 Run strict OpenSpec validation, affected tests, type checks, lint, formatting and the generated documentation check. Verify the lighting path together with other active spatial features.

## Workflow follow-up

- Archive the change after independent review.
