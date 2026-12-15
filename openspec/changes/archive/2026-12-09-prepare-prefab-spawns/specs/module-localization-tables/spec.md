## MODIFIED Requirements

### Requirement: Table prefab references

The build SHALL validate `col.asset("prefab")` against the project-relative paths of compiled prefabs. The editor SHALL offer these paths in the table asset picker. Valid runtime table values SHALL retain the same path used to select built prefab data for asset preparation and spawning. In development, prefab spawning SHALL check the target World’s owning App asset registry when one is present. Production spawning SHALL skip this check.

#### Scenario: Prepare the prefab selected by a row

- **GIVEN** a table cell references a project prefab with an authored texture
- **WHEN** the game reads the validated row and prepares and spawns the prefab from its built data
- **THEN** the texture is available and the entity has the prefab's authored values.

#### Scenario: Reject a missing prefab

- **GIVEN** a table cell references a missing prefab
- **WHEN** the project build validates the table
- **THEN** validation fails with the table file, cell and missing prefab path.

#### Scenario: Catch an unprepared prefab in development

- **GIVEN** a built prefab has an authored file that is still loading in the App's asset registry
- **WHEN** the game queues a prefab spawn in either of that App’s Worlds in development, passing either the App or `{ world }`
- **THEN** the call SHALL report the prefab and missing file before reserving any entity IDs.
