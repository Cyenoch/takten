# Design

## Context

`@takten/build` generates the same game page for development, static Web hosting and Cloudflare. Its inline startup module installs the loading screen and error recovery. The parser can fetch a static game script while that module is still loading. A check in the game entry would run after all its imports.

## Goals / Non-Goals

Keep small-screen guidance inside the Web page lifecycle. Once startup begins, the platform owns resizing, suspension and input. Simulation, deterministic state, native shells and mini-game startup stay outside this change.

## Decisions

- `@takten/tools-host` validates optional integer `targets.web.minimumViewport.width` and `height`. Suncrest uses 960 × 540 CSS pixels, three quarters of its 1280 × 720 design frame along both axes.
- `@takten/build` emits an empty module script with its URL in a data attribute for opted-in projects. The startup module assigns the real source after the existing error handlers are installed. This prevents speculative loading and keeps the normal script URL, base path, diagnostics and module semantics. Other projects keep parallel loading.
- Intersect the actual game rectangle with the safe viewport. Observe both while waiting and check the alternate orientation for touch users. Share the rotation query across the startup check, page layout and running host so a hidden game waits for its playable orientation. Use primary pointer accuracy and hover plus all available fine and hovering pointers. Device classifiers such as UAParser.js report a device family from browser hints. They cannot measure available space or account for an attached mouse.
- Reuse the startup palette, local images and locale matching. Copy the page origin and path on a user gesture. Offer manual selection if the browser denies writing. Keep the current navigation intact.
- Development capture and paired room frames already own their viewport sizes and startup protocol. Respect these development paths while applying the check to ordinary player URLs, including direct online play.

## Risks / Trade-offs

- A browser can change its input capabilities or safe area while the visitor waits. Reevaluate on changes and release observers before the first game request.
- Trying to infer a hardware category from touch support alone would mislead desktop users. Favor the window prompt when a fine or hovering pointer is available.
- A release may be hosted under a subdirectory. Exercise nested URLs, room parameters, the clipboard fallback and script failures in a real desktop browser.

## Migration Plan

Enable the option in Suncrest's project manifest. Removing it restores the existing static entry for subsequent builds.
