# Perceptual camera shake

## Why

The same world offset can produce substantially different apparent motion on a handheld display and a monitor. Authoring camera motion in visual degrees makes the intended displacement portable and gives each viewport a perceptual cap.

## What Changes

- Opt a local camera into visual-angle shake and directional impulses.
- Resolve appearance from current display metrics, expected viewing distance, the viewport, and motion preferences.

## Capabilities

### Modified Capabilities

- `system-camera-viewport` gains visual-angle shake in presentation.

## Impact

`@takten/camera` adds local shake configuration. Platform adapters can supply display metrics and reduced-motion preference.
