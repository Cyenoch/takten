# Design

## Context

UI inspector and preview, `features/text`, input seats and displayed camera views already own the relevant data. Runtime font resolution, host interruptions and viewport rounding must be tested together.

## Goals / Non-Goals

TSX owns screen structure. UI owns layout and focus. Text owns glyph resolution, input owns contacts, camera owns displayed transforms and platform adapters report system insets and lifecycle signals.

## Decisions

Rehearse the same screen with actual fonts and project data at narrow, wide, rotated and high-density sizes. Instrument clipped targets, glyph fallback and focus restoration at the owning controls. Keep the editor profile distinct from a physical observation. A parallel screen format would drift from shipped behavior.

Use the last displayed transform for picking and overlays. Reconcile captured touches by owner through resize, interrupt and resume. Exercise keyboard, gamepad and touch prompt changes, audio focus and one-shot UI sounds. Only normalized fixed-step actions enter gameplay.

Compare actual Web, WeChat and Douyin sessions against desktop and browser preview profiles. Replay the same action sequence under different display rates and require equal confirmed hashes.

## Risks / Trade-offs

Late font or safe-area changes can move a pressed target → keep or cancel the original capture, inspect each control at full resolution and measure projected bounds against the visible viewport and reserved capsules.

## Migration Plan

Apply the rehearsal to Eggsplode menus, localized combat HUD and hero portrait and the public pixel game. Remove equivalent host-specific offsets and duplicated focus routing after parity checks.
