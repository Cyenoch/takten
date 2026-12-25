# Spec Delta

## ADDED Requirements

### Requirement: Multi-mip compressed texture delivery audits

Target budget audits SHALL classify pre-baked multi-mip ASTC assets as compressed textures, compute total compressed GPU residency bytes across all encoded NPOT mip levels, verify that each compressed asset retains a declared uncompressed fallback image, and confirm that shipping game bundles exclude runtime universal texture transcoder modules.

#### Scenario: Audit a mini-game build with multi-mip 3D ASTC variants

- **WHEN** a WeChat or Douyin target build ships a 1024×1024 color texture with a pre-baked multi-mip `8x8` ASTC variant and fallback image
- **THEN** the target audit reports the compressed transfer bytes and full compressed mip-chain GPU bytes, rejects any orphan compressed variant missing its fallback, and confirms zero runtime transcoder payload is bundled
