## Why

The start screen can stay at 100% while Pixi warms the renderer. Background browsers can delay every shader completion poll and every yield between drawables by about a second.

## What changes

- Yield through browser message tasks during shader warmup so timer throttling does not compound across polls and drawables.
- Keep eager warmup in development and release startup paths.
