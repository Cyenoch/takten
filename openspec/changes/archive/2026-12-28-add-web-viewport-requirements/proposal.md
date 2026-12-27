# Proposal

## Why

Suncrest needs enough room to read its match controls. A visitor on a small screen should know how to continue before the browser downloads the game or joins a room. A desktop player can often solve the same problem by enlarging the window.

## What Changes

- Let a project set a minimum usable game size in CSS pixels on its Web target.
- Wait for enough space before starting the game. Offer localized help for a small touch screen, a rotatable screen or a small desktop window.
- Let visitors copy the public game URL for another device, keeping the hosted path and excluding private URL data.
- Enable the check for Suncrest.

## Capabilities

### Modified Capabilities

- `module-build-packaging` — Web development and release pages can wait for a usable game surface before startup.

## Impact

The project schema, generated Web entry shared with Cloudflare and Suncrest's project settings change. The check uses browser APIs and the existing start screen and localization support. Games opt in individually.
