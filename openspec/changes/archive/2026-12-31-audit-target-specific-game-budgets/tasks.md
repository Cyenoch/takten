# Tasks

## 1. Trace target selection (H1, PAIN-002, PAIN-003, REQ-038)

- [x] 1.1 Extend the current build and audit outputs with per-target feature and import evidence. Inspect planar, headless physics, spatial viewer and mixed fixtures offline. Verify the actual bundle closure, zero host initialization and equal fingerprints for equivalent simulations.
- [x] 1.2 Trace dependencies, provider order, overrides and preload names to their declarations. Exercise conflicts, cycles, missing inputs, incompatible selections and unavailable host proof. Verify the exact location, dimension and corrective requirement in each result.
- [x] 1.3 Carry target selection through check, CLI and MCP. Document request and result shapes. Compare structured errors and human summaries for a failed mini game beside a successful Web build. Page a large inventory across a revision change and verify stale evidence cannot mix.

## 2. Reconcile delivery bytes (H2, PERF-003, BUG-004)

- [x] 2.1 Extend staged-file attribution through existing package accounting. Test 85%, equality, a one-byte excess, independent project warnings, configured overrides and single-package Douyin limits. Compare largest contributors and totals with release files.
- [x] 2.2 Trace imported WASM through placement, compression and instantiation. Reject a duplicate payload with both paths. Simulate concurrent startup, cancellation and interrupted download, then verify shared progress, one successful start and zero early steps.
- [x] 2.3 Attribute actual audio encodings, duration, loudness, peak, delay, loop points and bytes. Test an explicit WAV keep, configured MP3 conversion and invalid loop. Verify stable logical references and tool exclusion from games.
- [x] 2.4 Inspect large color maps and compressed and fallback variants. Test the 2048 edge threshold, a 4K source, unsupported upload and one fallback. Compare disk totals with base, mip and peak estimates and change 01 runtime evidence.
- [x] 2.5 Pin referenced inputs and tools through validation and publication. Interrupt a build and edit an input during staging. Verify the prior release remains complete and repeated builds of one revision reproduce their own bytes.
- [x] 2.6 Carry ranked input contributions from the actual Web and mini-game bundle passes into the staged report. Exercise a generated scene, a shared chunk and a deferred entry through the code-splitting fixture. Compare final package totals to the physical files before and after moving scene data.
- [x] 2.7 Reconcile remote names with the published folder using two overlapping remote groups and a local copy. Check the 50/60/70 KiB example, a changed file at the next revision and an offline launch from the populated cache.
- [x] 2.8 Expose the same bounded evidence in CLI and MCP. Document and compare a failing local budget with an independent remote total. Verify missing module evidence and stale pagination on a new revision.

## 3. Qualify actual game packages

- [x] 3.1 Audit startup imports, declared packages and retained navigation data in maintained examples and build fixtures. Remove proven redundant imports and use existing delivery settings for deferred payloads, textures and audio. Verify unchanged simulation and equivalent visual and loop behavior.
- [x] 3.2 Run `takten check` and explicit `takten build` releases for Web, WeChat and Douyin. Reconcile every file and enforce applicable host limits. Confirm that changing a fixture's project budget changes its warning independently of the hard limit.
- [x] 3.3 Exercise device readiness, offline recovery, backgrounding and memory pressure. Record unverified cases by host. Rehearse restoring the previous release and manifest together and run `bun run check`, `bun run test` and strict OpenSpec validation.

## Package qualification

The code-splitting fixture staged inline and deferred versions of one 3,000-entity scene for Web, WeChat and Douyin. It matched the Bun input ranking to the generated documents, the shared module and the lazy entry. The scene moved to its selected package. File lengths on disk summed to the reported total in all six builds.

Two remote groups with a shared 40 KiB payload, two aliases within one group and a local copy produced cold totals of 50 and 60 KiB. The remote folder held three files totaling 70 KiB. A revision that replaced the 20 KiB file with 21 KiB downloaded only that file, then loaded both groups offline. CLI and MCP returned the same ranked inputs, owner pages, revision and hard-limit error. A cursor from the previous revision was rejected.

Changing the WeChat project budget from 4,000,000 B to 1 B and back emitted one warning only in the middle run. Each run measured 1,170,169 B against the same 4,194,304 B limit. The six affected build and CLI suites recorded 93 passes and one native-host skip. The owner accepted the remaining physical-device qualification.

Ran `takten check examples/device-check --source disk --target web,wechat,douyin --json` and two sets of `takten build` calls with the reported `--expected-revision`. All 53 released files matched their second build byte for byte. The audit and directory walks agreed on every package. Both mini games keep their executable in the runtime package. Neither target imports 3D navigation or Rapier. The simulation fingerprint matched Web and the pre-change baseline.

| Target | Files | Main bytes | Runtime bytes | Total bytes | Bytes below 3.5 MiB main target |
| ------ | ----: | ---------: | ------------: | ----------: | ------------------------------: |
| Web    |    21 |  3,544,821 |             — |   3,544,821 |                             N/A |
| WeChat |    16 |  1,170,169 |     2,355,560 |   3,525,729 |                       2,499,847 |
| Douyin |    16 |    936,760 |     2,354,484 |   3,291,244 |                       2,733,256 |

Both mini-game loaders also read the complete `import.meta.env` from a dynamically imported level. The record contained the target platform and the exact build ID reported by the packager. This covers the environment lookup used by Effect's configuration provider.

All four audio probes remain byte-identical to the source WAVs. They occupy 716,802 bytes **within** each main package, 122,058 bytes below the 0.8 MiB audio target. Device Check uses these samples to test latency and loop boundaries. The audit reported 12 WAV warnings, two missing app ID warnings and three informational size records. The split-code fixture builds shared and lazy modules in two different project directories and compares the shipped scripts. The mini-game startup fixtures exercise dynamic import inside the downloaded package.

For each target, published the previous build, the candidate and the previous build again through `replaceOutput` in a local staging area. Every generation carried its matching SHA-256 manifest. Each file count and digest matched after both switches. Host adapters exercised offline loading, memory warnings, audio interruption, backgrounding and graphics restoration. Physical WeChat and Douyin runs remain unverified.
