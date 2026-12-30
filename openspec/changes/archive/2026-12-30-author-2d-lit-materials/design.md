# Design

## Context

`packages/render/src/material.ts` and the editor graph workspace provide typed material inputs. Lit 2D previews need sprite-specific surface selection, light masks and a shared pose.

## Goals / Non-Goals

Render owns the surface contract. Pixi owns composition and diagnostics. The existing editor owns graphs and parameter controls. Reuse coverage and batch eligibility from the lighting and batching changes.

## Decisions

Bind surface regions by stable part and atlas identity. Store color space, tangent orientation, normals, emissive response and cutout rules alongside exposed parameters. Express outline, hit flash, dissolve and distortion as reusable graph assets. A separate shader per costume would multiply preparation and draw breaks.

Hold the same pose and camera for the quality matrix. Display actual selected inputs, masks, transient copies, batch boundaries and available timings. Compile both backends with highp GLSL fragments, retain the last valid material on failure and require explicit fallback choices.

Test WebGL2 on Web, WeChat and Douyin and opt-in browser WebGPU. Pose and lighting inspection use read-only samples and never advance the world.

## Risks / Trade-offs

Scene reads and overlapping transparent edges can invalidate batching → exercise moving occluders, two views, mirrored frames, atlas edges and a held target through device loss against individual ordered draws.

## Migration Plan

Migrate existing lit sprite examples and material presets through shared assets. Qualify effect recipes in the dedicated new 3D example. Ordinary 2D surface binding gets a production check independently of effect authoring.
