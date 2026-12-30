# Spec Delta

## ADDED Requirements

### Requirement: Host-aware 2D screen rehearsal

Authors SHALL exercise the same TSX screens with host safe areas, text scaling, CJK fallback, long translations, portraits, modal focus and input prompts. The rehearsal SHALL locate clipped interactive content and identify unavailable font coverage.

#### Scenario: Resize a localized inventory

- **WHEN** a portrait and Chinese labels load after opening a scrollable modal and the host rotates beneath a reserved system control
- **THEN** glyphs and targets stay within the usable area, focus stays on the same available action and returning to the prior view restores its selection

#### Scenario: Compare a missing glyph

- **WHEN** the selected locale needs a glyph absent from the primary font
- **THEN** the preview and host choose the declared fallback or report the missing glyph and affected source control
