## ADDED Requirements

### Requirement: Published native spatial assets

The native game build SHALL select spatial compilation from the configured client and publish renderer-ready model data with the project's validated scenes, materials, skinning, animation and logical asset identity. It SHALL keep the native graph free of browser backends and exclude spatial renderer code and assets from 2D-only clients.

#### Scenario: Launch a packaged spatial game away from the checkout

- **WHEN** the CLI builds a spatial game for native AOT and the resulting signed app is launched from another directory
- **THEN** the executable resolves its host library and compiled asset manifests from the product and can display the game without reading the source project

#### Scenario: Distinguish an invalid dependency from supported spatial content

- **WHEN** a native entry transitively selects a browser-only renderer or audio backend
- **THEN** the build identifies the originating module and stops before publishing the product
- **AND** the same game configured with the native providers can package its spatial content
