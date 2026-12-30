# Author and preview lit 2D materials

## Why

Artists need to tune surfaces, masks and stylized treatments in their actual lighting and see the cost of each quality level before packaging.

## What Changes

- Compose named 2D surface inputs and reusable stylized looks with explicit quality variants and consistent response to lights.
- Edit material parameters and compare actual views, quality tiers and backend costs on a held pose.

## Capabilities

### Modified Capabilities

- `system-rendering-shaders` — Compose named 2D surface inputs and reusable stylized looks with explicit quality variants and consistent response to lights.
- `module-editor-launcher` — Edit material parameters and compare actual views, quality tiers and backend costs on a held pose.

## Impact

P3. Render, Pixi shaders, material assets and the existing graph workspace. Work can start independently. Final integration consumes `correct-2d-light-coverage`, `batch-2d-materials-in-order`.
