import {
  discoverPublishablePackages,
  parsePackagesSelection,
  REPO_ROOT,
  selectPublishablePackages,
  sortTopologically,
} from "./packages";

interface TrustOptions {
  readonly dryRun: boolean;
  readonly file: string;
  readonly repo: string;
  readonly environment?: string;
}

interface TrustEntry {
  readonly id?: string;
  readonly type?: string;
  readonly claims?: {
    readonly repository?: string;
    readonly workflow_ref?: string;
    readonly environment?: string;
  };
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

async function runCmd(cmd: readonly string[]) {
  const proc = Bun.spawn([...cmd], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function hasMatchingTrust(entries: readonly TrustEntry[], options: TrustOptions): boolean {
  return entries.some((entry) => {
    const claims = entry.claims;
    if (!claims) return false;
    const repoMatch = claims.repository?.toLowerCase() === options.repo.toLowerCase();
    const workflowMatch =
      typeof claims.workflow_ref === "string" &&
      claims.workflow_ref.includes(`.github/workflows/${options.file}`);
    const envMatch =
      options.environment === undefined || claims.environment === options.environment;
    return repoMatch && workflowMatch && envMatch;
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
      ...(options.environment ? ["--environment", options.environment] : []),
      "--yes",
    ];

    if (options.dryRun) {
      console.log(`[${i + 1}/${packages.length}] [dry-run] ${trustCmd.join(" ")}`);
      configured++;
      continue;
    }

    const listRes = await runCmd(["npm", "trust", "list", pkg.name, "--json"]);
    if (listRes.code === 0) {
      try {
        const parsed = JSON.parse(listRes.stdout) as TrustEntry[];
        if (Array.isArray(parsed) && hasMatchingTrust(parsed, options)) {
          console.log(`[${i + 1}/${packages.length}] skip ${pkg.name} (trust already configured)`);
          skipped++;
          continue;
        }
      } catch {
        // Proceed to configure trust if list JSON format differs.
      }
    } else if (listRes.stderr.includes("E404") || listRes.stdout.includes("E404")) {
      console.warn(
        `[${i + 1}/${packages.length}] defer ${pkg.name} (404 on npm; publish initial version first)`,
      );
      notOnRegistry++;
      continue;
    }

    console.log(`[${i + 1}/${packages.length}] configuring trust for ${pkg.name}...`);
    const res = await runCmd(trustCmd);
    if (res.code !== 0) {
      throw new Error(`npm trust github failed for ${pkg.name}:\n${res.stdout}\n${res.stderr}`);
    }
    configured++;
  }

  console.log(
    `release:trust summary: configured=${configured}, skipped=${skipped}, notOnRegistry=${notOnRegistry}`,
  );
}

await main();
