# Design

## Context

H1 and H2 address PERF-003, PAIN-002, PAIN-003, REQ-038 and BUG-004. The audited Web total was 18,891,846 bytes with 11,187,916 in main. That historical project used a Web target and separate solver placements for both mini games. `packages/tools/build/src/audit.ts` normally audits Web and declared mini games. Selecting both mini games explicitly is essential for this workload.

## Goals / Non-Goals

Trace the actual feature and release closure from one source revision through staging, budget decisions and startup. Reuse the existing plugin topology, audit service, loaders and media pipeline. Generated plugin factories and new delivery profiles belong to change 20.

## Decisions

### Attach evidence to the existing build and check paths

`@takten/tools-host` owns project configuration, target overrides and revision selection. `@takten/core` supplies plugin declarations and service capabilities. `@takten/build` owns the following evidence, recorded on the staged build and its report. `@takten/media` supplies transformed asset provenance. `@takten/cli` shares `checkProject` between CLI and MCP. These tool-side types scope the audit to the requested game hosts. Headless is an inspection mode.

```ts
type AuditTarget = "web" | "wechat" | "douyin" | "headless";
interface FeaturePlan {
  target: AuditTarget;
  plugins: readonly string[];
  authoring: readonly string[];
  services: Readonly<Record<string, string>>;
  imports: readonly string[];
  subpackages: readonly string[];
  simulationFingerprint: string;
}
interface FeatureCheck {
  feature: string;
  dimension: "2d" | "3d";
  target: AuditTarget;
  result: "available" | "needsProvider" | "missingInput" | "incompatible";
  location: string;
  reason: string;
}
interface ArtifactCost {
  path: string;
  origin: string;
  package: string;
  bytes: number;
  kind: "code" | "wasm" | "texture" | "model" | "audio" | "data";
  decodedBytes?: number;
  gpuBytes?: number;
  variants: readonly string[];
}
type AssetIssueCode =
  | "UnknownPackage"
  | "HostLimitExceeded"
  | "NearMainLimit"
  | "UncompressedAudio"
  | "OversizedTexture"
  | "DuplicateWasm"
  | "UnsupportedVariant"
  | "ProjectBudgetExceeded";
interface DiagnosticIssue {
  code: AssetIssueCode;
  severity: "warning" | "error";
  target: AuditTarget;
  file?: string;
  field?: string;
  detail: string;
  required?: number;
  available?: number;
}
interface TargetBudgetReport {
  target: AuditTarget;
  revision: string;
  files: readonly ArtifactCost[];
  sizes: readonly { package: string; used: number; budget?: number; limit?: number }[];
  estimates: { peakUploadBytes?: number; textures?: number; audio?: number };
  issues: readonly DiagnosticIssue[];
}
```

Extend `AuditRunOptions` and `CheckProjectOptions` with `targets?: readonly ("web" | "wechat" | "douyin")[]`. Preserve the existing default selection. Pass requested targets through both check clients and collect the same per-target reports produced by staging. Keep `Problem` severity and existing problem codes for consumers, with structured issue details. A failed or incomplete target carries its diagnostic and coverage separately from completed reports. Page file evidence by revision, target and stable path. Refuse stale continuation after source replacement. Keep JSON and protocol output bounded and machine-readable.

### Verify selection before devices open

Use the existing project discovery, authoring registry, `Plugin.requires`, `includes` and provider declarations to resolve actual selections. Check dependencies and cycles, duplicate or conflicting definitions, preload names and target-specific entry imports. Trace reachability through the produced bundles. Audit 2D and 3D physics, navigation, AI, animation, particles, input, camera, rendering, UI and audio against their actual requirements. Trace shared camera, layer and texture dependencies before pruning registrations. Only remove a dependency proved redundant by both the graph and the runtime consumers. Preserve selected overrides. Compare planar, simulation-only, display-only and mixed builds.

Compute simulation compatibility from ordered systems, step parameters, input layout, simulation assets, geometry and exact solver bytes. Configuration performs no host initialization. Runtime availability is separate evidence from the actual device. Missing required capabilities invoke a declared equivalent path or a located error. Keep WebGL2 as the common Web, WeChat and Douyin path, browser WebGPU opt-in and headless inspection device-free. Require mobile fragment `precision highp float;` after any version directive. Device probes, quality and media selection cannot change simulation plugins, IDs, RNG or rollback.

### Reconcile staged bytes and published media

Use `packageSizes` and `sizeProblems` in `packages/tools/build/src/budget.ts` as the sole mini-game accounting path. Charge each physical file exactly once, including generated entry files. Total is a rollup. Repository defaults in MiB are WeChat main 4 and total 30, Douyin main 4 with local packages and total 20. A single Douyin package uses the effective total unless overridden. Respect explicit limits and project budgets. Web uses project budgets. Equality is allowed, one byte over a hard limit fails, project overages warn and 85% main utilization identifies the top five by bytes then path. Host upload checks retain final authority.

Follow each logical WASM key through compression, binding imports and physical placement. Charge binding code where bundled and reject duplicate payloads. Reuse `@takten/build/subpackages`, its shared progress and retry ownership, and lossless navigation delivery. Separate transfer, disk, decoded, WASM linear memory, upload peaks and estimated GPU costs. Join measured device evidence from change 01 by revision and target. Leave unknown estimates absent.

Use `@takten/media/audio` for configured conversion, duration, loudness, peak, loop and delay validation. Report actual shipped WAVs including explicit keep choices. Preserve logical handles and bus assignments. Run `@takten/media/textures` before `@takten/build/images`. Inspect roles, base and mip costs, fallback size and low-tier edges above 2048. Require verified upload and retained spatial sampling for ASTC. Charge both disk variants and one selected resident path. Respect color filtering, alpha edges and normal normalization. Keep encoders in tools.

### Explain the bytes already produced

Use the final build pass in [bundleCodeEntries](../../../../packages/tools/build/src/bundle.ts). Rank positive Bun metafile `bytesInOutput` by normalized source path within each shipped script, largest first with path ties. Keep generated inputs such as `@project/documents` recognizable. Reuse the existing largest-contributor limit and report project or package paths. In [miniGameSplitScripts](../../../../packages/tools/build/src/miniGame.ts) use the actual chunk list passed to each link operation. Carry the compact result with the emitted script through [target audit](../../../../packages/tools/build/src/targetAudit.ts).

Bun 1.5.0 already produces the module evidence. In a two-entry split probe a 37-byte shared chunk became 482 bytes after an isolated esbuild 0.28.2 CommonJS conversion. These figures illustrate the stage difference. Report contributions at the Bun output stage. Only the staged script enters package accounting. Avoid a second build, raw source-map payloads and estimates of savings from removing a dependency.

For remote delivery, use the same published names as [asset publication](../../../../packages/tools/build/src/assets.ts) and [the remote folder](../../../../packages/tools/build/src/remoteFolder.ts). Sum each name once per requesting group and once across the target. Keep source and group references in the existing paged evidence, separate from the local file rollup. The cold figure describes an empty device cache. [The loader](../../../../packages/tools/build/src/runtime/remoteFiles.ts) already reuses valid files across releases. No network access is needed for this report.

Use [the existing scene placement and packing rules](../../../../packages/tools/build/src/projectTypes.ts) to measure a change in data placement. Projects choose when a scene can load and where assets are hosted.

## Risks / Trade-offs

An overage can occur in a candidate that never publishes. Retain bounded evidence before cleanup. Cache by all referenced bytes, target, options and pinned tool versions. Use Effect scopes for temporary outputs and cancellation. Validate the graph, shader variants, media and budgets before atomic publication per target. A cancelled or invalid run preserves the last complete revision.

## Migration Plan

Run normal check and explicit builds for Web, WeChat and Douyin on maintained examples and the code-splitting fixture. Trim proven unreachable startup imports and move eligible deferred code or assets to existing legal local packages. Exercise reduced base textures with tiled detail and configured audio delivery. Require each mini game to meet its applicable limits. Evaluate project-specific optimization targets only where the fixture declares them. Replace duplicated totals and inferred target estimates with staged evidence. Keep handwritten speaker entries until change 20. Revert the accepted release, configuration, tool reports and matching manifests together if startup or identity regresses.
