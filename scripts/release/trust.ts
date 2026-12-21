import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect } from "effect";

import {
  ReleaseCommandError,
  TRANSIENT_REGISTRY_RETRIES,
  isTransientRegistryFailure,
  parseConcurrencyArg,
  runCommandCapture,
  runCommandInteractive,
  transientRegistryRetrySchedule,
} from "./exec";
import {
  discoverPublishablePackages,
  parsePackagesSelection,
  selectPublishablePackages,
  sortTopologically,
  type PublishablePackage,
} from "./packages";

export interface TrustOptions {
  readonly dryRun: boolean;
  readonly file: string;
  readonly repo: string;
  readonly environment?: string;
  readonly concurrency: number;
}

export interface TrustEntry {
  readonly id?: string;
  readonly type?: string;
  readonly file?: string;
  readonly repository?: string;
  readonly environment?: string | null;
  readonly permissions?: readonly string[];
}

function parseTrustArgs(argv: readonly string[]): TrustOptions {
  let dryRun = false;
  let file = "release.yml";
  let repo = "Cyenoch/takten";
  let environment: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--file" && i + 1 < argv.length) file = argv[++i]!;
    else if (arg.startsWith("--file=")) file = arg.slice("--file=".length);
    else if (arg === "--repo" && i + 1 < argv.length) repo = argv[++i]!;
    else if (arg.startsWith("--repo=")) repo = arg.slice("--repo=".length);
    else if (arg === "--environment" && i + 1 < argv.length) environment = argv[++i]!;
    else if (arg.startsWith("--environment=")) environment = arg.slice("--environment=".length);
  }

  return { dryRun, file, repo, environment, concurrency: parseConcurrencyArg(argv, 8) };
}

/**
 * Parses `npm trust list --json` output across npm 11 formats: empty stdout (0 entries),
 * a single JSON object (1 entry), concatenated/newline-delimited JSON objects (2+ entries),
 * or a JSON array.
 */
export function parseTrustListJson(raw: string): TrustEntry[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error("Expected JSON array from npm trust list --json");
    }
    return parsed as TrustEntry[];
  }

  const entries: TrustEntry[] = [];
  let depth = 0;
  let objStart = -1;
  let inString = false;
  let escapeNext = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escapeNext) escapeNext = false;
      else if (ch === "\\") escapeNext = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && objStart !== -1) {
        entries.push(JSON.parse(trimmed.slice(objStart, i + 1)) as TrustEntry);
        objStart = -1;
      }
    }
  }

  if (depth !== 0 || objStart !== -1 || entries.length === 0) {
    throw new Error("Malformed JSON output from npm trust list --json");
  }
  return entries;
}

export function hasMatchingTrust(
  entries: readonly TrustEntry[],
  options: Pick<TrustOptions, "file" | "repo" | "environment">,
): boolean {
  return entries.some((entry) => {
    if (entry.type !== "github") return false;
    const repoMatch = entry.repository?.toLowerCase() === options.repo.toLowerCase();
    const fileMatch = entry.file === options.file;
    const envMatch =
      options.environment === undefined
        ? entry.environment === undefined || entry.environment === null || entry.environment === ""
        : entry.environment === options.environment;
    const publishAllowed = Array.isArray(entry.permissions)
      ? entry.permissions.includes("createPackage")
      : false;
    return repoMatch && fileMatch && envMatch && publishAllowed;
  });
}

type TrustInspectionStatus = "configured" | "not_on_registry" | "needs_config";

interface TrustInspection {
  readonly pkg: PublishablePackage;
  readonly index: number;
  readonly status: TrustInspectionStatus;
}

const packageExistsOnRegistry = Effect.fn("release.trust.existsOnRegistry")(function* (
  pkgName: string,
) {
  const res = yield* Effect.gen(function* () {
    const out = yield* runCommandCapture(["npm", "view", pkgName, "version"]);
    if (out.code !== 0 && isTransientRegistryFailure(out.stdout, out.stderr)) {
      return yield* new ReleaseCommandError({
        command: `npm view ${pkgName} version`,
        exitCode: out.code,
        stdout: out.stdout,
        stderr: out.stderr,
        detail: `Transient npm view failure for ${pkgName}`,
      });
    }
    return out;
  }).pipe(
    Effect.retry({
      schedule: transientRegistryRetrySchedule,
      times: TRANSIENT_REGISTRY_RETRIES,
    }),
  );
  return res.code === 0 && res.stdout.trim().length > 0;
});

const inspectPackageTrust = Effect.fn("release.trust.inspect")(function* (
  pkg: PublishablePackage,
  index: number,
  options: TrustOptions,
) {
  const exists = yield* packageExistsOnRegistry(pkg.name);
  if (!exists) {
    return { pkg, index, status: "not_on_registry" } satisfies TrustInspection;
  }

  const listRes = yield* Effect.gen(function* () {
    const res = yield* runCommandCapture(["npm", "trust", "list", pkg.name, "--json"]);
    if (res.code !== 0 && isTransientRegistryFailure(res.stdout, res.stderr)) {
      return yield* new ReleaseCommandError({
        command: `npm trust list ${pkg.name} --json`,
        exitCode: res.code,
        stdout: res.stdout,
        stderr: res.stderr,
        detail: `Transient npm trust list failure for ${pkg.name}`,
      });
    }
    return res;
  }).pipe(
    Effect.retry({
      schedule: transientRegistryRetrySchedule,
      times: TRANSIENT_REGISTRY_RETRIES,
    }),
  );

  if (listRes.code === 0) {
    try {
      const parsed = parseTrustListJson(listRes.stdout);
      if (hasMatchingTrust(parsed, options)) {
        return { pkg, index, status: "configured" } satisfies TrustInspection;
      }
    } catch {
      // Fall through to configure trust if list JSON output cannot be parsed.
    }
  }

  return { pkg, index, status: "needs_config" } satisfies TrustInspection;
});

function buildTrustCommand(pkgName: string, options: TrustOptions): [string, ...string[]] {
  return [
    "npm",
    "trust",
    "github",
    pkgName,
    "--file",
    options.file,
    "--repo",
    options.repo,
    "--allow-publish",
    ...(options.environment ? ["--environment", options.environment] : []),
    "--yes",
  ];
}

const runTrust = Effect.fn("release.trust")(function* (argv: readonly string[]) {
  const options = parseTrustArgs(argv);
  const allPackages = sortTopologically(discoverPublishablePackages());
  const selection = parsePackagesSelection(argv);
  const packages = selectPublishablePackages(allPackages, selection);

  if (options.dryRun) {
    for (let i = 0; i < packages.length; i++) {
      const pkg = packages[i]!;
      console.log(
        `[${i + 1}/${packages.length}] [dry-run] ${buildTrustCommand(pkg.name, options).join(" ")}`,
      );
    }
    console.log(`release:trust summary: configured=${packages.length}, skipped=0, notOnRegistry=0`);
    return;
  }

  // Phase 1: Check existing OIDC trusted publishers concurrently (read-only registry queries).
  const inspections = yield* Effect.forEach(
    packages,
    (pkg, idx) => inspectPackageTrust(pkg, idx, options),
    { concurrency: options.concurrency },
  );

  let configured = 0;
  let skipped = 0;
  let notOnRegistry = 0;
  const toConfigure: TrustInspection[] = [];

  for (const item of inspections) {
    if (item.status === "configured") {
      console.log(
        `[${item.index + 1}/${packages.length}] skip ${item.pkg.name} (trust already configured)`,
      );
      skipped++;
    } else if (item.status === "not_on_registry") {
      console.warn(
        `[${item.index + 1}/${packages.length}] defer ${item.pkg.name} (404 on npm; publish initial version first)`,
      );
      notOnRegistry++;
    } else {
      toConfigure.push(item);
    }
  }

  // Phase 2: Configure missing trusts serially so interactive npm auth/2FA prompts stay clean.
  for (const item of toConfigure) {
    const trustCmd = buildTrustCommand(item.pkg.name, options);
    console.log(`[${item.index + 1}/${packages.length}] configuring trust for ${item.pkg.name}...`);
    const exitCode = yield* runCommandInteractive(trustCmd);
    if (exitCode !== 0) {
      return yield* new ReleaseCommandError({
        command: trustCmd.join(" "),
        exitCode,
        stdout: "",
        stderr: "",
        detail: `npm trust github failed for ${item.pkg.name}`,
      });
    }
    configured++;
  }

  console.log(
    `release:trust summary: configured=${configured}, skipped=${skipped}, notOnRegistry=${notOnRegistry}`,
  );
});

if (import.meta.main) {
  runTrust(Bun.argv.slice(2)).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
}
