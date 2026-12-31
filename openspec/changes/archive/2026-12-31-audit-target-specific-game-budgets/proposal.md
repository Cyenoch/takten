# Proposal

## Why

A Web bundle cannot establish whether either mini game fits its package limits. Authors need to see where the selected target places each dependency and asset, which capability a configuration lacks and which bytes they can remove.

## What Changes

- Audit selected features, provider order, reachable imports, solver identity and package assignments on a pinned project revision.
- Reconcile individual release files with main, local and total sizes for Web, WeChat and Douyin. Distinguish project budgets, host limits and runtime memory estimates.
- Trace a large game script to the modules and generated inputs that contributed to it. Show the distinct remote files required by each mini-game build and the packages that share them.
- Report accidental WASM duplication, oversized textures and uncompressed audio through the normal check and build workflows. Preserve the accepted output if a candidate fails.

## Capabilities

### Modified Capabilities

- `module-build-packaging` — Verify target-specific dependency graphs, package attribution, limits and readiness.
- `module-content-assets` — Identify delivered media variants and their decoded, upload and residency costs.
- `module-cli-mcp` — Return consistent, bounded, source-located feature and size diagnostics.

## Impact

P0 Wave 1, change 12, H1 and H2, after change 01. PERF-003 and PAIN-002 drive the audit. REQ-038, PAIN-003 and BUG-004 supply the feature, assembly and texture evidence shared with changes 20 and 04. Build, tools-host, media, CLI, MCP and the examples use the same inputs.

## Non-Goals

Change 20 owns generated game assembly, default audio providers and reusable media profiles. This proposal covers the reachable configuration and existing delivery pipeline. It excludes new codecs, runtime plugin discovery and changes to host upload policy.
