## Design

The first server bundle pass detects imports of the generated document modules using Bun's input graph. When it finds one, the build compiles the authored documents outside the bundler and rebuilds with the generated modules in memory. The build ID and final output use the same compiled documents. Server targets include scenes assigned to client subpackages in `@project/documents`. The compiler uses the project authoring registry and does not package the files that document fields reference.
