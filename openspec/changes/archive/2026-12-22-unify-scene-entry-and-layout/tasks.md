# Tasks

## 1. Target identity and validation

- [x] 1.1 Define the shared file or definition launch descriptor and parameter contract in the scene owner. Test code-only, layout-only, shared-layout and embedded-layout targets with valid and invalid parameters.
- [x] 1.2 Check registration collisions and missing layouts before activation. Verify idempotent registration of the same object and ensure bad input identifies both sources or a parameter path without closing the active scene.
- [x] 1.3 Expose the existing path form and new definition selection in project configuration and its reference. Parse legacy projects, a code-only default and an invalid default fixture.

## 2. Build and runtime entry

- [x] 2.1 Derive the launch catalog from game exports and integrate the common resolver with configuration and `createGameApp`. Count hooks, scoped entities and screens across normal entry, direct play and re-entry.
- [x] 2.2 Resolve dependencies from the chosen target in audits, subpackage loading and packaged startup. Test a missing startup dependency on a mini-game target, a renamed layout and a code-only build.
- [x] 2.3 Feed effective identity, intent and encoded parameters into run metadata and existing scene transitions. Verify two modes sharing one layout preserve parameters, overlay lifetime, persistent entities and hashes after rewind.

## 3. Public tools and cross-host verification

- [x] 3.1 Update Editor selection, CLI and MCP schemas and examples. Verify ambiguous mode requests list choices and explicit layout requests activate only the layout.
- [x] 3.2 Exercise Lampwright title and direct cellar launches through Editor, CLI, MCP and the test host with equal seeds. Compare the first scene, initial hashes and step hashes for matching requests.
- [x] 3.3 Build the shared fixture for Web, WeChat, Douyin and desktop and check the resolved entry and startup resources in each artifact.
