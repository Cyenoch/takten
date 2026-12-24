# Design

## Context

`packages/tools/build/src/build.ts` stages `runServer` with `replaceOutput`, generates project modules in memory and writes `server.json`. That manifest names the entry, script, build ID and migrations. `bundleServer` in `bundle.ts` emits Bun ESM and runtime files. `listFiles` already reports paths, byte counts and SHA-256 digests. The current manifest alone cannot prove that every runtime dependency will reach a cold image.

## Goals / Non-Goals

Export a portable Docker build context from one verified JavaScript server release. Use the completed output directory as the context so packaging needs no second workspace install, source checkout or build. Deployment owns the image registry, actual domains, credentials, platform routing, storage provisioning and replacement policy. Image qualification is an explicit implementation test.

## Decisions

### Opt into the existing release path

`@takten/cli` adds `takten build examples/frostline --target server --room-container` and MCP `build_room_container`. Both consume `savedInputs`, optional expected revision and the same `BuildServiceKey.runServer` operation. Preserve CLI `--out` ownership checks. The MCP operation takes the current project's saved input and managed default output only. Its schema exposes no arbitrary path, shell fragment, registry or environment parameter. Require the same authorized local build context as other output writes.

```ts
import type { OutputFile } from "@takten/build";

export type ServerDelivery =
  | { readonly roomContainer: true; readonly aot?: false }
  | { readonly roomContainer?: false; readonly aot?: boolean };

export type RoomContainerRequest = {
  readonly source?: "disk";
  readonly expectedRevision?: string;
};

export interface RoomContainerManifest {
  readonly baseImage: string;
  readonly files: readonly Pick<OutputFile, "path" | "bytes" | "sha256">[];
}

export interface RoomContainerReport {
  readonly dockerfile: "Dockerfile";
  readonly ignore: ".dockerignore";
  readonly environment: "ROOM_RUNTIME.md";
  readonly compose: "compose.room.yaml";
  readonly runtimeFileCount: number;
  readonly runtimeBytes: number;
  readonly baseImage: string;
  readonly qualification: "exported";
}
```

Intersect `ServerDelivery` with the existing verification callback in `ServerBuildOptions`. Add `roomContainer?: RoomContainerReport` to `ServerBuildReport`. Enforce the same union at the external option boundary. Only `target: "server"` with a configured bundled entry and the JavaScript path may request this export. An AOT artifact is tied to the build platform. Keep its existing executable and manifest path independently available. Validate invalid target combinations before creating a staging directory.

A successful CLI JSON or MCP result includes the saved receipt, target, relative context, build ID, script, migration count, file and byte totals, template paths, base image and export status. Report staged errors through `Problem` with target, entry or dependency path and cause. An export alone supplies no image, device or deployment evidence.

### Account for the complete runtime

`@takten/build` adds `roomContainer: RoomContainerManifest` only to the opted-in `server.json`. Preserve the existing ownership marker, entry, target, script, build ID and compiled migration manifest. Derive `files` from the final emitted bundle and selected headless runtime dependencies before adding the marker and template files. Sort canonical relative paths and record each payload once. Include the script, linked WASM, generated runtime data and required local dependencies. The manifest excludes itself to avoid a circular digest. Mark embedded documents, navigation and migrations as accounted for by their containing output. Leave presentation-only media and private maps outside the image.

Resolve actual bundle imports and the prepared room's logical file and WASM bindings against this set. Bun built-ins belong to the pinned runtime. A dependency requiring a workspace install, runtime download or an absent native binary fails the export at its originating import. Resolve declared headless files from the same captured build inputs. Reject missing or changed bytes, duplicate destinations, template name collisions, absolute paths, traversal, symlinks and paths that cannot be expressed literally in both Docker and ignore syntax. The validated script must name a staged regular file and appear in the inventory exactly once. Use the staged manifest to produce the entry command. Never infer it from a directory scan or run project code to generate templates.

Emit the context alongside `server.json` in the selected output directory. Use explicit literal copy instructions and deny-by-default ignore rules permitting just the manifest, runtime files and required parent directories. Keep workspace sources, `node_modules`, private manifests, env files, keys, logs and tool caches out even if later placed in the context. Verify only the approved files reach the runtime stage. Re-read staged sizes and digests, verify the saved revision and publish everything under the existing output lease. Count the final marker and each template in release totals, separately from the runtime payload. A stale input, interrupted write or failed closure check discards only the candidate.

### Run the qualified server image

Use the official Bun 1.5.0 slim runtime pinned by a verified multi-platform digest. Record the exact image reference in the manifest and report. Verify its selected Linux architecture, Bun version and user during qualification. The Dockerfile uses `/app`, a non-root `bun` user, a writable `/data` directory for configured persistence, production mode, bind host `0.0.0.0` and default port 3000. Launch Bun directly with an exec-form entry point, `--no-install` and the validated script path. Require the runtime to resolve files relative to the staged layout. Check the built image with no project source, dependency directory, warm cache or outbound downloads.

Generate one liveness probe using Bun against `127.0.0.1` and the effective `PORT` at `/healthz`. Start with a 10 s interval, 3 s timeout, 30 s initial allowance and three retries. Use a bounded 2 s HTTP request. `/readyz` controls admission. An existing room must remain reachable during drain. Emit `STOPSIGNAL SIGTERM` and a generic Compose service with a stop interval exceeding the configured drain and settlement deadlines plus cleanup. The pilot uses 210 s drain, 5 s settlement and 240 s stop allowance. Require the operator to verify the effective stop interval before replacing a live owner.

The runtime reference lists `HOST`, `PORT`, `NODE_ENV`, `REGION`, `CLIENT_ORIGIN`, `API_ORIGIN`, `ROOM_ORIGIN`, `TICKET_SECRET`, `ACCESS_TOKEN_SECRET`, `ACCESS_KEY_ID`, `DATABASE_URL`, `ALLOW_GUEST`, optional provider pairs, `MAX_ROOMS`, `DRAIN_TIMEOUT_MS`, `SETTLE_TIMEOUT_MS` and applicable logging and trusted proxy settings. Derive required and optional names from the active server configuration. Document writable volume ownership, health semantics, shutdown timing and missing-setting errors. Use environment references for secrets. Supply no credential values, public domain defaults or platform-specific routing labels.

### Runtime and package boundaries

`@takten/tools-host` supplies project and output ownership. Effect 4.2.0 Scope and existing cancellable staging own tool I/O and cleanup. File selection and template rendering are pure. `@takten/server` owns the actual health, admission, movement and settlement lifecycle through `runRoomServer`. Preserve fixed step, seed, physical compatibility and replay identity. The export adds no runtime plugin, snapshot data or hot-path work. Web, WeChat and Douyin use their own releases and approved WSS addresses. Keep image files, Bun host modules, private values and dev routes out of those graphs.

## Risks / Trade-offs

- A health probe can pass while the first room lacks geometry. Require a cold, authenticated room, one committed step and matching collision and navigation evidence from the image.
- A runtime volume can mask image ownership. Exercise a writable non-root mount and a denied mount and require a located startup failure for the latter.
- A deployment can terminate the process before settlement. Exercise a real SIGTERM and verify persisted results, deadline enforcement, exit and port release.

## Migration Plan

### Developer workflow and boilerplate removed

Use the export for the bundled starter and Frostline. Retire handwritten output copying, fixed script paths, workspace install stages, separate health scripts and duplicated stop defaults. Keep the project deployment description responsible for routing and runtime values. Check repeatable bytes for pinned inputs, with fresh builds for Web and both mini games alongside the server.

### Revert boundary

A failed build retains the previous complete output. A failed image test blocks that candidate from deployment. Retain the previous image digest, matching client manifest and region settings with compatible storage. Drain before switching the backend and then the client entry. Disable the export to return to the ordinary server build.
