## Why

A dev page restores the recorded simulation before drawing the first live frame. Presentation listeners need to know when the App reaches the restored step.

## What Changes

- Notify App timeline listeners once after successful dev replay moves the timeline.
