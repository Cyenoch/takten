# Design

Read package names and dependency declarations from the workspace manifests. Scan literal runtime imports with Bun's transpiler and compare package names independently of module resolution. Include exported subpaths and report the importing file and declaration to add. Skip fixture, vendor, dependency and distribution directories and ambient declaration files. Runtime files under `src/` require a runtime dependency. Development dependencies are valid for tests, test support, benchmarks and files outside `src/`.
