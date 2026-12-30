# Design

## Context

The particle workspace already edits graphs, routes, timelines and output bindings. This change focuses on the interaction of planar layers with real world geometry, budget contention and correction.

## Goals / Non-Goals

Particles owns sample and admission semantics. Render owns view submission. The editor owns comparison controls. A new standalone 3D project owns all particle and effect integration and acceptance for this work.

## Decisions

Drive the same recorded hits through sprite, trail, light and distortion outputs. Include a moving subject, an opaque occluder, a foreground plane and a screen overlay. Bind sample identity to the occurrence and view-specific composition to the camera. Per-camera simulation would advance the effect twice.

Reuse the existing effect graph, budgets and preparation diagnostics. Compare a full sample, a constrained tier and a forced overflow at the same age. Keep this fixture independent of new spatial emitter recipes, instancing or depth features and exercise them only where available.

Run WebGL2 on Web, WeChat and Douyin plus supported browser WebGPU. Vary output quality while retaining identical fixed-step hashes. Scope upload, playback and teardown to the example session.

## Risks / Trade-offs

Overload can hide a leak → inspect admitted outputs, live handles, per-view ordering and costs at fixed times through corrections, device loss and 100 replay cycles. Visual work only reads simulation state.

## Migration Plan

Ship a self-contained example with original assets, repeatable controls, captures and a tutorial. Its source, sample data and expected output travel as one revision. Use this project as the sole production exercise for the effect change.
