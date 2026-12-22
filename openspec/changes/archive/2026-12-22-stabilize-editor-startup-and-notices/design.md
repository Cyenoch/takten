# Startup and project feedback

## Context

The native shell serves a temporary page until the editor service is ready. The service then serves a different document whose scripts and project still need to initialize.

## Decisions

Use a shared lightweight visual surface during both stages. Render brand, project and stage from locally available content. Avoid simulated percentages or a minimum splash duration. Keep the titlebar functional and respect reduced motion. An initialization error must replace loading feedback with recovery information.

Desktop startup uses a temporary 520 × 320 window centered over the saved project frame. The editor gets its own hidden window with the saved frame and its own loopback origin. A workspace readiness message releases the splash scope. After 15 seconds the splash offers an explicit way to inspect a slow editor. Closing the splash cancels startup and releases the service. Preserve focus and minimization across the handoff. The browser uses the same loading surface in its current document.

The scene preview draws the loaded textures and fits the camera before handing off. Hidden WebViews can suspend animation frames. The preview performs this draw directly and allows the usual bounded download retries while preparing the first frame. It restores the visibility signal when preparation settles.

Project notifications use the existing notice manager. Each distinct problem has a lifetime tied to its source. Dismissing a notice leaves the underlying task available. The top task button occupies its normal icon footprint in every state and exposes details through its accessible name and tooltip.

## Risks and checks

Exercise fast and slow handoffs and inspect native captures. Verify geometry before, during and after a multiline build failure while the game surface is mounted.
