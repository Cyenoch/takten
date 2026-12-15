# Camera shake calibration at different render resolutions

## Why

A graphics setting can cap the render pixel ratio without changing the display's physical density. A game that supplies a physical DPI needs the same apparent camera motion at each graphics setting.

## What Changes

- Use the device pixel ratio for visual-angle calibration even when the platform only supplies viewport metrics.

## Capabilities

### Modified Capabilities

- `system-camera-viewport` specifies calibration across render resolution changes.

## Impact

The renderer exposes the ratio requested before caps and budgets for apps without a platform service.
