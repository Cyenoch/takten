## Why

A native desktop game already has its own window, audio device and wgpu surface. A game selecting graphics3D still fails at build or render startup. Suncrest needs its live world, rigged players, aiming, HUD and sound in the same standalone desktop process. Static geometry and texture conversion belong in the asset build.

## What Changes

- Select the native renderer and mixer through the game's existing platform file resolution. Preserve the DOM-free dependency check and standalone bundle validation.
- Publish GPU-ready native model assets from the validated source, including named scenes, animation, texture dependencies and skinning.
- Add a depth-tested 3D view to the native frame, ordered with existing 2D output. Reuse common material bindings and cutaway controls.
- Use Suncrest as the acceptance scene on macOS arm64. Exercise controls, camera capture, audio, distant scenery, aiming and teardown in the packaged executable.

## Capabilities

### Modified Capabilities

- `module-native-desktop` owns native graphics submission, input, playback and lifetime.
- `module-build-packaging` owns target selection, asset compilation and bundle assembly.

## Impact

The changes span the native host, native backends, shared feature contracts, build tooling and Suncrest. Rebuild the native library and executable together. Other games retain their existing target choices.
