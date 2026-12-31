# Tasks

## 1. Resolve group membership in the editor

- [x] 1.1 Add visibility-group Solo to the hierarchy for grouped drawables. In the existing tree tests, resolve two instances of a nested prefab with identical local names and verify that only the selected occurrence's group qualifies.
- [x] 1.2 Recompute the view from the current document and existing manual flags. Change a member, undo, delete the group and switch files. Verify that locks and prior hiding survive and that view actions create zero document writes.

## 2. Use the scope in the spatial viewport

- [x] 2.1 Apply the scope to both world mappings, framing, picking and edit handles. Check an excluded parent with a visible child, a locked member and a pick completing after a scope switch.
- [x] 2.2 Exercise a cold view with two groups and a shared GLB. Observe one request for the shared model and none solely for the other group until exit. Verify that the full scene still enters Play.
- [x] 2.3 Document the group action alongside branch Solo. Follow it in the desktop and browser editors, save one prefab override with another file dirty, reopen and compare the resulting scene with the same edit outside Solo.

Acceptance note – The browser exercise and the native build and launch passed. The remaining desktop interaction in 2.3 was waived by the project owner. See [verification](verification.md).
