import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { discoverPublishablePackages, REPO_ROOT } from "./packages";

export interface SyncCheckResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly packageCount: number;
}

export function validateReleaseMetadataSync(): SyncCheckResult {
  const errors: string[] = [];
  const packages = discoverPublishablePackages();
  const byRelDir = new Map(packages.map((p) => [p.relDir, p]));

  const configPath = join(REPO_ROOT, "release-please-config.json");
  const manifestPath = join(REPO_ROOT, ".release-please-manifest.json");

  if (!existsSync(configPath)) {
    errors.push("Missing release-please-config.json at repo root");
  }
  if (!existsSync(manifestPath)) {
    errors.push("Missing .release-please-manifest.json at repo root");
  }
  if (errors.length > 0) {
    return { ok: false, errors, packageCount: packages.length };
  }

  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    readonly packages?: Readonly<Record<string, { readonly component?: string }>>;
  };
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Readonly<
    Record<string, string>
  >;

  const configEntries = config.packages ?? {};
  for (const pkg of packages) {
    const cfg = configEntries[pkg.relDir];
    if (!cfg) {
      errors.push(`release-please-config.json is missing package "${pkg.relDir}"`);
    } else if (cfg.component !== pkg.name) {
      errors.push(
        `release-please-config.json component for "${pkg.relDir}" is "${cfg.component}", expected "${pkg.name}"`,
      );
    }

    const manifestVer = manifest[pkg.relDir];
    if (manifestVer === undefined) {
      errors.push(`.release-please-manifest.json is missing "${pkg.relDir}"`);
    } else if (manifestVer !== pkg.manifest.version) {
      errors.push(
        `Version mismatch for "${pkg.relDir}": .release-please-manifest.json has "${manifestVer}", package.json has "${pkg.manifest.version}"`,
      );
    }
  }

  for (const relDir of Object.keys(configEntries)) {
    if (!byRelDir.has(relDir)) {
      errors.push(`release-please-config.json contains non-publishable path "${relDir}"`);
    }
  }
  for (const relDir of Object.keys(manifest)) {
    if (!byRelDir.has(relDir)) {
      errors.push(`.release-please-manifest.json contains non-publishable path "${relDir}"`);
    }
  }

  return { ok: errors.length === 0, errors, packageCount: packages.length };
}

if (import.meta.main) {
  const result = validateReleaseMetadataSync();
  if (!result.ok) {
    for (const err of result.errors) console.error(err);
    process.exit(1);
  }
  console.log(`Release metadata sync check passed (${result.packageCount} publishable packages).`);
}
