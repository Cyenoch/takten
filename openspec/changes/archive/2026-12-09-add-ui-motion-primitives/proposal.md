# UI motion primitives

## Why

A press during an entry animation can activate the new screen on release. Applications also need consistent feedback for repeated rejected actions and a way to complete a reveal without replaying its cues.

## What Changes

- Add an activation guard sampled at the start of a press.
- Add a shared rejection shake using the UI clock and caller-provided motion values.
- Let a UI timeline settle its visual tracks while skipping pending callback cues.

## Capabilities

### Modified Capabilities

- `system-ui-focus` gains entry guards, grouped rejection feedback, and silent timeline completion.

## Impact

`@takten/ui` adds primitives and keeps existing `pressStyle` for pressed-state styling. Applications supply their own timings, scales, and curves.
