# Direct spatial sequences

## Why

Authors need to edit shots, performances, sound and dialogue against the actual game scene. Splitting cuts and action timing across scripts makes a change hard to inspect, replay or capture with synchronized audio.

## What Changes

- Extend the shared timeline with a scene launch, fixed-step cuts, reusable camera paths, tracking, lens and focus controls. Bind actor and prop tracks, sound, subtitle keys and events to the same clock.
- Load these assets with the animation library. Give each App its own accepted version and let gameplay sample a restored step without repeating one-shot effects.
- Edit spatial sequences on the existing timeline, inspect the rendered scene and solved contacts at a chosen step, and align cues to decoded waveforms.
- Render a selected revision and seed to a verified movie with synchronized stereo sound through the editor or CLI. Report progress, cancellation and capture evidence.

## Capabilities

### Modified Capabilities

- `system-tween-motion` gains directed shots and fixed-step sequence sampling.
- `module-editor-launcher` gains spatial sequence editing and inspection.
- `module-playtest-replay` covers offline picture and sound capture.
- `module-cli-mcp` covers movie selection, diagnostics and publication.

## Impact

The animation, commands, build and editor packages share one timeline document. Games own actor bindings, gameplay consequences and localized text. Camera and render services own projection and depth of field. Editor and CLI capture use the play host, Web Audio graph and local FFmpeg and ffprobe executables.
