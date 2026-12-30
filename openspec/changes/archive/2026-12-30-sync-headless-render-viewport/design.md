# Design

## Context

`createTestGame` passes the viewport to the headless platform. Pixi already reads the platform at construction and listens for resizes. The headless renderer currently uses the platform only for files.

## Goals / Non-Goals

Keep the logical projection observable before a fixed step, including the distinction between current surface size and last displayed views. The scope is headless presentation. GPU resource allocation and simulation state stay with their existing owners.

## Decisions

- Bind in the renderer layer so direct apps, tests and CLI games share one lifetime. A test-only resize hook would miss ordinary apps and run too late for startup systems.
- Prefer an explicit `size`. Otherwise use the supplied platform's viewport and scoped resize notifications. Retain the 1280 × 720 fallback for bare file readers. Use the default Pixi density cap of 2 when following the host and preserve requested density for later cap changes.
- Feed changes through the existing resize and frame publication paths. A subscription in the app scope avoids polling and disconnects on close. Web, WeChat and Douyin builds share the same platform contract.

## Risks / Trade-offs

A test relying on a mismatched host and surface can change its framing. Make intentional fixed canvases explicit and compare simulation hashes without device input. Test hidden surfaces and the first visible frame after a resize.

## Migration Plan

Exercise the starter project and Eggsplode with custom viewports. Remove redundant host resize wiring where present. Existing explicit sizes continue to own their dimensions.
