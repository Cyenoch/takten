# Spec Delta

## ADDED Requirements

### Requirement: Explain a resolved field by stable identity

A field query SHALL identify the document, stable instance and nested part path, effective value, inherited value, contributing sources in precedence order and permitted edit targets. Each contribution SHALL identify its source field or component default. Reverting a local override SHALL reveal the next applicable value. Unresolvable links SHALL identify the broken path.

#### Scenario: Follow a nested override

- **GIVEN** a component default, a prefab, a variant and a scene instance each supply a value for the same part
- **WHEN** an author inspects the field, reverts the local override and inspects it again
- **THEN** the first query identifies all contributors and the variant as the inherited source, the second resolves the variant value, and the instance and part retain their identities.

#### Scenario: Remove a referenced part

- **WHEN** a proposed change removes a part used by a nested override or reference
- **THEN** preview locates the referring instance, missing part and affected field, and applying the invalid batch cannot leave a dangling reference.

### Requirement: Report actual consequences of a command batch

Preview SHALL distinguish canonical writes from changes to resolved instances and unchanged values protected by overrides. It SHALL compare the full batch's before and after states on the same revision, including additions, removals and changes of inheritance. Potential references alone SHALL NOT count as changed values.

#### Scenario: Tune eight lights through one prefab

- **GIVEN** two scenes share eight lamp instances with a default range of 520 and one local override of 600
- **WHEN** an author previews changing the prefab range to 560
- **THEN** the report identifies one written prefab, seven changed instance fields and one protected override retaining 600, with no mutation or history entry
- **AND** applying the preview yields the predicted values, and undo restores the previous canonical bytes.

#### Scenario: Change ownership without changing a value

- **WHEN** a batch makes a prefab occurrence local at the same values or changes a field twice back to its original value
- **THEN** preview reports the ownership change separately and counts zero effective field changes for unchanged final values.
