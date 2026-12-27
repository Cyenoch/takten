# Spec Delta

## ADDED Requirements

### Requirement: View-scoped immediate unmount

`Ui.mount(view, { exit: false })` SHALL return an idempotent disposer that synchronously removes the mounted view, its overlays and its pending exits from painting and input. It SHALL cancel their motion and discard their shared element origins. Other views keep their own transitions. Omitting the option SHALL preserve animated unmounts. Removing content within a live view SHALL still follow its local exit settings.

#### Scenario: Dispose during a nested exit

- **GIVEN** a child and a portaled overlay are fading within a live view mounted with `exit: false`
- **WHEN** the owner disposes the view while another control has focus and a held press in that view
- **THEN** the view and its overlays disappear before the disposer returns, the press and focus are released, and their animations stop even with time paused

#### Scenario: Replace a shared element repeatedly

- **WHEN** a view is disposed immediately and a new view reuses its shared element ID at a different position in the same frame
- **THEN** the new element starts at its own position, including on successive replacements, and invoking an earlier disposer again leaves it visible

#### Scenario: Keep other views independent

- **WHEN** one view starts a default exit and another view is disposed immediately
- **THEN** the first view stays visible until its exit finishes and controls in a third live view continue to respond
