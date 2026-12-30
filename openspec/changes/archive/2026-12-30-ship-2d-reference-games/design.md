# Design

## Context

The action template reads allocating snapshots on hot paths. A starter, the device workload and a playable tutorial each answer different authoring questions.

## Goals / Non-Goals

CLI owns scaffolding and discovery. Each public game owns its art, rules, scenes and tutorial. Replay owns automated routes. Eggsplode supplies a separate production check. Existing examples keep their identities.

## Decisions

Build three independent projects with original or redistributable content, onboarding, readable controls, a goal, loss and restart. Assign separate directories to arena, platform and settlement work. Prefer existing ECS systems, Box2D, scene assets, TSX and ordinary game entry points. A shared sample-only runtime would conceal real integration costs.

Record success and failure routes, authored content changes, camera and UI checkpoints and steady workloads. Use fixed seeds and step inputs. Feed the common host qualification suite. Cover action visibility, construction edits and host gestures with their owning changes during final integration.

Exercise Web, WeChat and Douyin. Use world randomness and fixed-step ECS data, with resource I/O scoped to startup and transitions. Keep visual and audio samples outside gameplay hashes.

## Risks / Trade-offs

Automated scripts can bypass gameplay → drive public input and save routes and compare end states, images and resource teardown after retry. Run the arena with two actual peers and injected late input.

## Migration Plan

Replace the two hot reads in `templates/action-2d/src/main.ts.txt` through the public nonallocating API. Regenerate a fresh project, update discovery and tutorials together and independently validate public asset redistribution.
