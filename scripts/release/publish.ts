import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect } from "effect";

import {
  ReleaseCommandError,
  ReleaseValidationError,
  TRANSIENT_REGISTRY_RETRIES,
  isTransientRegistryFailure,
  parseConcurrencyArg,
  runCommandCapture,
  transientRegistryRetrySchedule,
} from "./exec";
import {
  discoverPublishablePackages,
  groupByDependencyWaves,
  npmDistTagForVersion,
  parsePackagesSelection,
  REPO_ROOT,
  resolveReleasePaths,
  selectPublishablePackages,
  sortTopologically,
  type ReleaseManifest,
  type ReleaseManifestEntry,
} from "./packages";

import { listTarballEntries } from "./tarball";

export interface PublishOptions {
  readonly dryRun: boolean;
  readonly allowDirty: boolean;
  readonly client: "bun" | "npm";
  readonly provenance: boolean;
  readonly skipExisting: boolean;
  readonly concurrency: number;
  readonly tagOverride?: string;
  readonly otp?: string;
}

export function parsePublishArgs(argv: readonly string[]): PublishOptions {
  let dryRun = false;
  let allowDirty = false;
  let client: "bun" | "npm" = "bun";
  let provenance = false;
  let skipExisting = false;
  let tagOverride: string | undefined;
  let otp: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--allow-dirty") allowDirty = true;
    else if (arg === "--provenance") provenance = true;
    else if (arg === "--skip-existing") skipExisting = true;
    else if (arg === "--client" && i + 1 < argv.length) {
      const val = argv[++i]!;
      if (val !== "bun" && val !== "npm") {
        throw new ReleaseValidationError({ detail: `Invalid --client "${val}"` });
      }
      client = val;
    } else if (arg.startsWith("--client=")) {
      const val = arg.slice("--client=".length);
      if (val !== "bun" && val !== "npm") {
        throw new ReleaseValidationError({ detail: `Invalid --client "${val}"` });
      }
      client = val;
    } else if (arg === "--tag" && i + 1 < argv.length) {
      tagOverride = argv[++i];
    } else if (arg.startsWith("--tag=")) {
      tagOverride = arg.slice("--tag=".length);
    } else if (arg === "--otp" && i + 1 < argv.length) {
      otp = argv[++i];
    } else if (arg.startsWith("--otp=")) {
      otp = arg.slice("--otp=".length);
    }
  }

  if (provenance && client === "bun") {
    throw new ReleaseValidationError({
      detail:
        "--provenance requires --client npm; `bun publish` does not support npm SLSA provenance attestations.",
    });
  }

  // Serial publish when an interactive one-time password is provided unless explicitly overridden.
  const defaultConc = otp !== undefined ? 1 : 4;
  return {
    dryRun,
    allowDirty,
    client,
    provenance,
    skipExisting,
    concurrency: parseConcurrencyArg(argv, defaultConc),
    tagOverride,
    otp,
  };
}

const isAlreadyPublished = Effect.fn("release.publish.isAlreadyPublished")(function* (
  entry: ReleaseManifestEntry,
) {
  const res = yield* Effect.gen(function* () {
    const out = yield* runCommandCapture([
      "npm",
      "view",
      `${entry.name}@${entry.version}`,
      "version",
    ]);
    if (out.code !== 0 && isTransientRegistryFailure(out.stdout, out.stderr)) {
      return yield* new ReleaseCommandError({
        command: `npm view ${entry.name}@${entry.version} version`,
        exitCode: out.code,
        stdout: out.stdout,
        stderr: out.stderr,
        detail: `Transient npm view failure for ${entry.name}@${entry.version}`,
      });
    }
    return out;
  }).pipe(
    Effect.retry({
      schedule: transientRegistryRetrySchedule,
      times: TRANSIENT_REGISTRY_RETRIES,
    }),
  );

  return res.code === 0 && res.stdout.trim() === entry.version;
});

const DEBUG_LOG_PATTERN = /A complete log of this run can be found in:\s*(.+)/;

function extractOidcDiagnostics(stderr: string): string {
  const match = DEBUG_LOG_PATTERN.exec(stderr);
  if (!match) return "";
  const logPath = match[1]!.trim();
  if (!existsSync(logPath)) return "";
  try {
    const lines = readFileSync(logPath, "utf8")
      .split(/\r?\n/)
      .filter((line) => /\b(oidc|token\/exchange)\b/i.test(line))
      .slice(-20);
    return lines.length > 0 ? `\n--- npm oidc debug log ---\n${lines.join("\n")}` : "";
  } catch {
    return "";
  }
}

const ALREADY_PUBLISHED_CONFLICT_PATTERN =
  /Cannot publish over (?:the )?previously (?:published|staged) version|EPUBLISHCONFLICT/i;

const publishEntry = Effect.fn("release.publish.entry")(function* (
  entry: ReleaseManifestEntry,
  index: number,
  total: number,
  options: PublishOptions,
) {
  const tag = options.tagOverride ?? npmDistTagForVersion(entry.version);
  const absTarball = resolve(REPO_ROOT, entry.tarball);
  if (!existsSync(absTarball)) {
    return yield* new ReleaseValidationError({ detail: `Missing tarball: ${entry.tarball}` });
  }

  if (entry.name === "@takten/cli" && !options.dryRun) {
    const files = yield* Effect.tryPromise({
      try: () => listTarballEntries(readFileSync(absTarball), absTarball),
      catch: (cause) => new ReleaseValidationError({ detail: String(cause) }),
    });
    for (const target of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]) {
      if (!files.includes("package/dist/desktop/" + target + ".json")) {
        return yield* new ReleaseValidationError({
          detail: "Missing desktop release manifest for " + target,
        });
      }
    }
  }

  const cmd: [string, ...string[]] =
    options.client === "bun"
      ? [
          "bun",
          "publish",
          "--access",
          "public",
          "--tag",
          tag,
          ...(options.dryRun ? ["--dry-run"] : []),
          ...(options.otp ? ["--otp", options.otp] : []),
          absTarball,
        ]
      : [
          "npm",
          "publish",
          absTarball,
          "--access",
          "public",
          "--tag",
          tag,
          ...(options.provenance ? ["--provenance"] : []),
          ...(options.dryRun ? ["--dry-run"] : []),
          ...(options.otp ? ["--otp", options.otp] : []),
        ];

  console.log(
    `[${index + 1}/${total}] ${options.dryRun ? "[dry-run] " : ""}publishing ${entry.name}@${entry.version} (--tag ${tag})...`,
  );

  yield* Effect.gen(function* () {
    const res = yield* runCommandCapture(cmd);
    if (res.code !== 0) {
      if (
        options.skipExisting &&
        !options.dryRun &&
        ALREADY_PUBLISHED_CONFLICT_PATTERN.test(`${res.stdout}\n${res.stderr}`)
      ) {
        console.log(
          `[${index + 1}/${total}] skip ${entry.name}@${entry.version} (already published/staged on npm)`,
        );
        return;
      }
      const oidcDiag = options.client === "npm" ? extractOidcDiagnostics(res.stderr) : "";
      return yield* new ReleaseCommandError({
        command: cmd.join(" "),
        exitCode: res.code,
        stdout: res.stdout,
        stderr: `${res.stderr}${oidcDiag}`,
        detail: `Publish${options.dryRun ? " (dry-run)" : ""} failed for ${entry.name}@${entry.version}`,
      });
    }
  }).pipe(
    Effect.retry({
      schedule: transientRegistryRetrySchedule,
      times: TRANSIENT_REGISTRY_RETRIES,
      while: (err) => isTransientRegistryFailure(err.stdout, err.stderr),
    }),
  );
});

const runPublish = Effect.fn("release.publish")(function* (argv: readonly string[]) {
  const options = yield* Effect.try({
    try: () => parsePublishArgs(argv),
    catch: (error) =>
      error instanceof ReleaseValidationError
        ? error
        : new ReleaseValidationError({
            detail: error instanceof Error ? error.message : String(error),
          }),
  });
  const paths = resolveReleasePaths(argv);

  if (!options.dryRun && !options.allowDirty) {
    const git = yield* runCommandCapture(["git", "status", "--porcelain"]);
    if (git.code !== 0 || git.stdout.trim().length > 0) {
      return yield* new ReleaseValidationError({
        detail: "Working tree is dirty. Commit changes or pass --allow-dirty.",
      });
    }
  }

  if (!existsSync(paths.manifestPath)) {
    return yield* new ReleaseValidationError({
      detail: `Missing ${paths.manifestPath}. Run \`bun run release:pack\` first.`,
    });
  }

  const manifest = JSON.parse(readFileSync(paths.manifestPath, "utf8")) as ReleaseManifest;
  const allPackages = sortTopologically(discoverPublishablePackages());
  const selection = parsePackagesSelection(argv);
  const selected = selectPublishablePackages(allPackages, selection);
  const selectedNames = new Set(selected.map((p) => p.name));

  const entries = manifest.packages.filter((e) => selectedNames.has(e.name));
  if (entries.length !== selected.length) {
    return yield* new ReleaseValidationError({
      detail: "Manifest is out of sync with selected packages; re-run `bun run release:pack`.",
    });
  }

  const indexByName = new Map(entries.map((e, i) => [e.name, i]));

  // Phase 1: Check existing published versions concurrently when --skip-existing is set.
  let pendingEntries: readonly ReleaseManifestEntry[] = entries;
  if (options.skipExisting && !options.dryRun) {
    const checks = yield* Effect.forEach(
      entries,
      (entry) => isAlreadyPublished(entry).pipe(Effect.map((exists) => ({ entry, exists }))),
      { concurrency: Math.max(options.concurrency, 8) },
    );
    const toPublish: ReleaseManifestEntry[] = [];
    for (const { entry, exists } of checks) {
      const idx = indexByName.get(entry.name) ?? 0;
      if (exists) {
        console.log(
          `[${idx + 1}/${entries.length}] skip ${entry.name}@${entry.version} (already on npm)`,
        );
      } else {
        toPublish.push(entry);
      }
    }
    pendingEntries = toPublish;
  }

  // Phase 2: Publish wave-by-wave so every internal dependency is live before its dependents,
  // while independent packages in the same topological wave publish concurrently.
  const waves = groupByDependencyWaves(pendingEntries);
  for (const wave of waves) {
    yield* Effect.forEach(
      wave,
      (entry) => publishEntry(entry, indexByName.get(entry.name) ?? 0, entries.length, options),
      { concurrency: options.concurrency },
    );
  }

  console.log(
    `${options.dryRun ? "[dry-run] Verified" : "Published"} ${entries.length} package(s) in topological order.`,
  );
});

if (import.meta.main) {
  runPublish(Bun.argv.slice(2)).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
}
