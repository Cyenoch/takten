# Spec Delta

## ADDED Requirements

### Requirement: Spatial reads count toward texture source activity

A spatial read of a cached texture, atlas region, sky or filtered environment SHALL count as use of the shared image for idle collection. Images without readers SHALL remain eligible for normal idle collection.

#### Scenario: Two views reuse cached images across collection

- **WHEN** either view samples a resident image before collection, including on the first frame after a pause
- **THEN** both views reuse the current pixels and lighting without another conversion or environment filter pass, and collection can release an idle image

#### Scenario: Capture a displayed view after a pause

- **WHEN** a screenshot replays a displayed view after the idle interval and collection runs before the next frame
- **THEN** the capture matches the displayed image and the next frame reuses the sky and filtered environment

#### Scenario: Collection is due before a later camera reads the environment

- **WHEN** a spatial frame or screenshot resumes after the idle interval and begins with a clear or a named target
- **THEN** scheduled collection waits until all views finish, keeps sources sampled by later cameras and releases idle sources during the same presentation

#### Scenario: Replace or unload an active image

- **WHEN** a source changes, its owner unloads it, or the device is restored
- **THEN** subsequent reads use the current image on the active device and superseded allocations retire after their final reader releases them
