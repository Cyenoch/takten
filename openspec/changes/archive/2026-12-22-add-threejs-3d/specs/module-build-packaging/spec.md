# Spec Delta

## ADDED Requirements

### Requirement: Opt-in spatial builds

The configured renderer for each target SHALL determine inclusion of spatial rendering. A 2D-only game SHALL ship without 3D rendering modules, model decoders, 3D preparation, per-frame spatial work or added simulation storage. A build selecting spatial content without a capable renderer SHALL identify the target and originating configuration or asset.

#### Scenario: Existing 2D project

- **WHEN** the same 2D game is built, audited and played before and after the engine upgrade
- **THEN** its entry graph excludes 3D code and payloads, its component layout and snapshot hashes match, and warmed frames add no spatial queries, allocations, passes or submissions

#### Scenario: Restricted and optional modules

- **WHEN** a WebGL2-only spatial project and a browser WebGPU variant are packaged from the same source
- **THEN** the WebGL2 package excludes the optional WebGPU renderer, both exclude editor controls and import tools, and the reports charge all reachable renderer code and model data to the correct package

#### Scenario: Native target

- **WHEN** a project selects 3D for a native client without a spatial backend
- **THEN** the build fails with the responsible selection and target before packaging, while the project's explicitly configured native 2D variant builds with a Pixi-free graph

### Requirement: Consistent model delivery

Development, editor, headless inspection and release builds SHALL resolve one logical model path and matching generation of all its resources. Outputs SHALL be reproducible, included in host size reports and subject to the source's subpackage and access rules. Mini-game deliveries SHALL run under the host's image, code-loading and shader restrictions.

#### Scenario: Local and packaged asset parity

- **WHEN** a model is read in development and built twice from identical inputs for a mini-game subpackage
- **THEN** metadata and selectors agree, outputs have identical hashes, access before loading names the subpackage and a loaded package supplies all model data through host APIs

#### Scenario: Restricted hosts

- **WHEN** a packaged WeChat or Douyin game starts and displays a textured animated model on WebGL2
- **THEN** the shipped entry succeeds with browser-only image and URL facilities, runtime code generation and remote decoder downloads unavailable

### Requirement: Renderer capability negotiation

The renderer SHALL verify the selected host and device capabilities for the requested 3D path. Browser WebGPU SHALL prove a real spatial draw and consumption by the 2D compositor on the same device before committing the presentation surface. A failed WebGPU check SHALL select WebGL2 only under the explicit fallback policy while a surface is available, or yield a typed startup error with the failed check.

#### Scenario: A device opens but the mixed draw fails

- **WHEN** a spatial game requests WebGPU and the device opens but the compositor reads incorrect pixels from the spatial test draw
- **THEN** a permitted fallback opens WebGL2 and exposes the reason, strict mode fails before taking the canvas and a 2D-only game runs only its own readiness checks

#### Scenario: Host capability missing

- **WHEN** a restricted host lacks a runtime primitive, graphics feature or image path required by its selected spatial renderer
- **THEN** startup reports the host, capability and affected feature before publishing readiness and the support report distinguishes verified hosts from untested configurations

#### Scenario: Offline configuration and auditing

- **WHEN** project configuration, component discovery or build auditing runs without a display
- **THEN** the configured capability is inspectable and the process acquires no canvas, device, event source or host image
