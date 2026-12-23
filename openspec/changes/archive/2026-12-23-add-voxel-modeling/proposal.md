# Proposal

## Why

An artist or an agent should be able to build a recognizable prop, adjust one feature after seeing it in the game camera, and deliver it within a triangle and texture budget. A finished mesh loses the distinction between a shape, a cut and a painted detail that makes this kind of revision practical.

## What Changes

- Ship a built-in modeling workspace with Takten. Opening a project with model support exposes the tools directly. Load the heavy editor and compiler on demand.
- Add an editable `.voxel` source for static, opaque models. Compose named parts with shapes, scoped cuts, paint, repeated patterns, symmetry and precise cell strokes. Keep scale, pivot and delivery settings with the asset.
- Provide a palette with reusable ramps, color sets, sampling, import, export and scoped remapping. Add stamps, shape combinations, shell and cleanup tools, slices, pivot controls and repeatable modeling recipes. Review delivery variants and place the model in a spatial scene.
- Let agents inspect a small region, preview an atomic edit against current work, compare fixed views and measured changes, and apply the reviewed command through the project session. An agent with text alone can check contacts, alignment, protected details and cost.
- Compile exact surfaces first. Preserve multicolor artwork on a flat face with a texture. Treat the triangle budget as a ceiling and require explicit permission for geometry reduction. Show quality and cost for candidate exports and explain failed constraints.
- Deliver a self-contained GLB on request and compile the source directly into ordinary `Model3D` resources for games. Measure the final asset and the cost of drawing it in a representative scene.

## Capabilities

### Modified Capabilities

- `module-content-assets` gains the editable format, geometry and color fidelity, constrained reduction and export accounting.
- `module-editor-launcher` gains voxel authoring, direct manipulation, review and placement.
- `module-cli-mcp` gains discoverable inspection, visual and text feedback, conditional edits and verified export.
- `module-build-packaging` gains reproducible compilation and delivery of voxel sources on spatial targets.

## Impact

A browser-safe `@takten/voxel` tool package owns modeling and surface generation. `@takten/media` owns encoding and model conversion. The Editor, CLI, commands, session, atlas and build packages supply their existing editing and delivery paths. The spatial example exercises a prop from source to a game frame. Games consume the existing spatial renderer and model loader.

Static modeling ships independently. The [model animation proposal](../2026-12-23-add-model-animation-authoring/proposal.md) adds skeletal animation, whole-part bone binding, mechanical pivots and gameplay integration in the engine's animation workspace.

Start with [the worked agent session](agent-workflow.md) for the user experience. [Design](design.md) covers the boundaries and workflow. [Palette and modeling tools](modeling.md) gives the interactions and artist recipes. [Research](research.md), [geometry and budgets](algorithms.md) and [verification](verification.md) record the evidence, exact rules and acceptance targets. [Tasks](tasks.md) orders the implementation.
