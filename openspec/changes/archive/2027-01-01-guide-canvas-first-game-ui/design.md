# Design

## Context

Game projects already resolve JSX to `@takten/ui`. The launcher and CLI share a project file plan. The game type configuration includes browser declarations because some host capabilities are legitimate. Removing them would break existing browser code.

## Goals / Non-Goals

Give authors the shortest verified route from a UI request to a working control and catch common portability mistakes while editing. The browser shell, text entry and accessibility bridges, editor and admin site keep their own UI. Blank games should pay for UI only when they use it.

## Decisions

- Put a short trigger and a real source path in the shared game scaffold. Keep the complete example with the project docs so an upgrade can teach existing projects without overwriting their instructions or injecting code. Surface it through CLI and MCP discovery.
- Use the action game's existing counter and dash as the runnable example. `@takten/ui` owns layout and signals, `@takten/ui-kit` owns controls, and `@takten/input` carries actions into fixed steps. Retain headless checks and Web, WeChat and Douyin builds. The UI reads simulation state and never writes it directly.
- Reuse the CLI's existing TypeScript game program for checks. Identify concrete UI operations and their bindings. A text search matches comments, local names and platform adapters. A runtime interceptor would change game behavior and miss code outside the active presentation path.
- Emit a warning through the existing problem report. Build errors would block deliberate web integrations. Keep the fix close to the source and include an actionable example path.

## Risks / Trade-offs

- Dynamic factories and arbitrary HTML strings can hide overlays. Prefer precise evidence and bounded reports for the common cases.
- Example drift can lead agents to invent APIs. Exercise the documented code in a newly generated project and verify the controller through actual game input.
- Client-side inspection has a cost. Share the existing check session, keeping parsing and diagnostics outside gameplay.

## Migration Plan

Projects pick up the new reference through `takten docs`. New projects own their scaffold files. Existing games can migrate one overlay at a time and recheck each edit.
