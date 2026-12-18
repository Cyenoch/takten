import {
  discoverPublishablePackages,
  parsePackagesSelection,
  REPO_ROOT,
  selectPublishablePackages,
  sortTopologically,
} from "./packages";

export interface TrustOptions {
  readonly dryRun: boolean;
  readonly file: string;
  readonly repo: string;
  readonly environment?: string;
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

  return { dryRun, file, repo, environment };
}

async function runCmdPiped(cmd: readonly string[]) {
  const proc = Bun.spawn([...cmd], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function runCmdInteractive(cmd: readonly string[]): Promise<number> {
  const proc = Bun.spawn([...cmd], {
    cwd: REPO_ROOT,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return proc.exited;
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

async function main() {
  const argv = Bun.argv.slice(2);
  const options = parseTrustArgs(argv);
  const allPackages = sortTopologically(discoverPublishablePackages());
  const selection = parsePackagesSelection(argv);
  const packages = selectPublishablePackages(allPackages, selection);

  let configured = 0;
  let skipped = 0;
  let notOnRegistry = 0;

  for (let i = 0; i < packages.length; i++) {
    const pkg = packages[i]!;
    const trustCmd = [
      "npm",
      "trust",
      "github",
      pkg.name,
      "--file",
      options.file,
      "--repo",
      options.repo,
      "--allow-publish",
      ...(options.environment ? ["--environment", options.environment] : []),
      "--yes",
    ];

    if (options.dryRun) {
      console.log(`[${i + 1}/${packages.length}] [dry-run] ${trustCmd.join(" ")}`);
      configured++;
      continue;
    }

    const listRes = await runCmdPiped(["npm", "trust", "list", pkg.name, "--json"]);
    if (listRes.code === 0) {
      try {
        const parsed = parseTrustListJson(listRes.stdout);
        if (hasMatchingTrust(parsed, options)) {
          console.log(`[${i + 1}/${packages.length}] skip ${pkg.name} (trust already configured)`);
          skipped++;
          continue;
        }
      } catch {
        // Proceed to configure trust if list JSON output cannot be parsed.
      }
    } else if (listRes.stderr.includes("E404") || listRes.stdout.includes("E404")) {
      console.warn(
        `[${i + 1}/${packages.length}] defer ${pkg.name} (404 on npm; publish initial version first)`,
      );
      notOnRegistry++;
      continue;
    }

    console.log(`[${i + 1}/${packages.length}] configuring trust for ${pkg.name}...`);
    const exitCode = await runCmdInteractive(trustCmd);
    if (exitCode !== 0) {
      throw new Error(`npm trust github failed for ${pkg.name} (exit code ${exitCode})`);
    }
    configured++;
  }

  console.log(
    `release:trust summary: configured=${configured}, skipped=${skipped}, notOnRegistry=${notOnRegistry}`,
  );
}

if (import.meta.main) {
  await main();
}
