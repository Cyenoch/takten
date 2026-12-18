import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  discoverPublishablePackages,
  MANIFEST_PATH,
  npmDistTagForVersion,
  parsePackagesSelection,
  REPO_ROOT,
  selectPublishablePackages,
  sortTopologically,
  type ReleaseManifest,
  type ReleaseManifestEntry,
} from "./packages";

interface PublishOptions {
  readonly dryRun: boolean;
  readonly allowDirty: boolean;
  readonly client: "bun" | "npm";
  readonly provenance: boolean;
  readonly skipExisting: boolean;
  readonly tagOverride?: string;
  readonly otp?: string;
}

function parsePublishArgs(argv: readonly string[]): PublishOptions {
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
      if (val !== "bun" && val !== "npm") throw new Error(`Invalid --client "${val}"`);
      client = val;
    } else if (arg.startsWith("--client=")) {
      const val = arg.slice("--client=".length);
      if (val !== "bun" && val !== "npm") throw new Error(`Invalid --client "${val}"`);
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

  return { dryRun, allowDirty, client, provenance, skipExisting, tagOverride, otp };
}

async function runCmd(cmd: readonly string[], cwd: string) {
  const proc = Bun.spawn([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function isAlreadyPublished(entry: ReleaseManifestEntry): Promise<boolean> {
  const res = await runCmd(["npm", "view", `${entry.name}@${entry.version}`, "version"], REPO_ROOT);
  return res.code === 0 && res.stdout.trim() === entry.version;
}

async function main() {
  const argv = Bun.argv.slice(2);
  const options = parsePublishArgs(argv);

  if (!options.dryRun && !options.allowDirty) {
    const git = await runCmd(["git", "status", "--porcelain"], REPO_ROOT);
    if (git.code !== 0 || git.stdout.trim().length > 0) {
      throw new Error("Working tree is dirty. Commit changes or pass --allow-dirty.");
    }
  }

  if (!existsSync(MANIFEST_PATH)) {
    throw new Error("Missing .release/manifest.json. Run `bun run release:pack` first.");
  }

  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as ReleaseManifest;
  const allPackages = sortTopologically(discoverPublishablePackages());
  const selection = parsePackagesSelection(argv);
  const selected = selectPublishablePackages(allPackages, selection);
  const selectedNames = new Set(selected.map((p) => p.name));

  const entries = manifest.packages.filter((e) => selectedNames.has(e.name));
  if (entries.length !== selected.length) {
    throw new Error(
      "Manifest is out of sync with selected packages; re-run `bun run release:pack`.",
    );
  }

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const tag = options.tagOverride ?? npmDistTagForVersion(entry.version);
    const absTarball = resolve(REPO_ROOT, entry.tarball);
    if (!existsSync(absTarball)) {
      throw new Error(`Missing tarball: ${entry.tarball}`);
    }

    if (options.skipExisting && !options.dryRun && (await isAlreadyPublished(entry))) {
      console.log(
        `[${i + 1}/${entries.length}] skip ${entry.name}@${entry.version} (already on npm)`,
      );
      continue;
    }

    const cmd =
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

    if (options.dryRun) {
      // Also run real `npm publish --dry-run` / `bun publish --dry-run`?
      // Note: `npm publish --dry-run` validates local tarball without hitting registry auth when publishing tarball,
      // while `bun publish --dry-run` may check auth/registry. Execute `npm publish --dry-run` or print command cleanly.
      console.log(`[${i + 1}/${entries.length}] [dry-run] (${tag}) ${cmd.join(" ")}`);
      continue;
    }

    console.log(
      `[${i + 1}/${entries.length}] publishing ${entry.name}@${entry.version} (--tag ${tag})...`,
    );
    const res = await runCmd(cmd, REPO_ROOT);
    if (res.code !== 0) {
      throw new Error(
        `Publish failed for ${entry.name}@${entry.version}:\n${res.stdout}\n${res.stderr}`,
      );
    }
  }

  console.log(
    `${options.dryRun ? "[dry-run] Checked" : "Published"} ${entries.length} package(s) in topological order.`,
  );
}

await main();
