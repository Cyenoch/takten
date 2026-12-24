## Why

The web host fills every window. A wider window exposes extra fighting space in Frostline, and a tall phone moves the controls away from Emberfall's fixed arena. Camera cropping alone leaves the screen layers and input surface at a different size.

## What Changes

- Let games opt into a centered web surface with the aspect ratio of their editor view.
- Use the host lifecycle to suspend play while a touch player needs to rotate the device. Keep the match and release held input.
- Adopt the option in Frostline and Emberfall. Mini games already request landscape from their hosts.

## Capabilities

### Modified Capabilities

- `module-build-packaging` owns the generated development and release pages.

## Impact

The game project schema, Web platform, generated Web and Cloudflare game pages, and two examples change. Existing projects default to a full-window surface.
