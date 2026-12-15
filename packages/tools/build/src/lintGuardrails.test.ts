import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const OXLINT_BIN = join(REPO_ROOT, "node_modules", ".bin", "oxlint");
const TSC_BIN = join(REPO_ROOT, "node_modules", ".bin", "tsc");
const OXLINT_CONFIG = join(REPO_ROOT, ".oxlintrc.json");

interface OxlintDiagnostic {
  readonly filename?: string;
  readonly message: string;
  readonly help?: string;
  readonly severity?: string;
  readonly code?: string;
}

interface OxlintJsonOutput {
  readonly diagnostics?: readonly OxlintDiagnostic[];
}

function runOxlintProbe(
  sandboxDir: string,
  files: Readonly<Record<string, string>>,
): Map<string, readonly OxlintDiagnostic[]> {
  const paths: string[] = [];
  for (const [relPath, source] of Object.entries(files)) {
    const absPath = join(sandboxDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, source, "utf8");
    paths.push(relPath);
  }

  const proc = Bun.spawnSync([OXLINT_BIN, "--deny-warnings", "--format", "json", ...paths], {
    cwd: sandboxDir,
    stdout: "pipe",
    stderr: "pipe",
  });

  const stdout = proc.stdout.toString("utf8").trim();
  const stderr = proc.stderr.toString("utf8").trim();
  let parsed: OxlintJsonOutput;
  try {
    parsed = stdout.length > 0 ? (JSON.parse(stdout) as OxlintJsonOutput) : { diagnostics: [] };
  } catch (error) {
    throw new Error(
      `oxlint output was not valid JSON (exit ${proc.exitCode}): ${stdout}\n${stderr}`,
      {
        cause: error,
      },
    );
  }

  const byFile = new Map<string, OxlintDiagnostic[]>();
  for (const relPath of paths) {
    byFile.set(relPath, []);
  }
  for (const diag of parsed.diagnostics ?? []) {
    const filename = diag.filename?.replace(/^\.\//, "") ?? "<unknown>";
    const bucket = byFile.get(filename) ?? [];
    bucket.push(diag);
    byFile.set(filename, bucket);
  }
  return byFile;
}

function expectEveryProbeBlocked(
  results: ReadonlyMap<string, readonly OxlintDiagnostic[]>,
  expectations: Readonly<Record<string, readonly RegExp[]>>,
): void {
  for (const [relPath, patterns] of Object.entries(expectations)) {
    const diagnostics = results.get(relPath) ?? [];
    expect(diagnostics.length).toBeGreaterThan(0);
    const messages = diagnostics.map((d) => `${d.message}\n${d.help ?? ""}`).join("\n");
    for (const pattern of patterns) {
      expect(messages).toMatch(pattern);
    }
  }
}

describe("R-1 four-level .oxlintrc.json guardrails", () => {
  let sandboxDir = "";

  beforeAll(() => {
    sandboxDir = mkdtempSync(join(tmpdir(), "takten-oxlint-guardrails-"));
    cpSync(OXLINT_CONFIG, join(sandboxDir, ".oxlintrc.json"));
  });

  afterAll(() => {
    if (sandboxDir) {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  });

  it("G1 blocks direct host/browser globals in src/** with Context.Service guidance and retains zod/electrobun bans", () => {
    const probes = {
      "src/g1-localstorage.ts": "export const readSave = () => localStorage.getItem('slot');\n",
      "src/g1-fetch.ts": "export const ping = () => fetch('/api/ping');\n",
      "src/g1-wx.ts": "export const doLogin = () => (wx as { login(): void }).login();\n",
      "src/g1-timeout.ts": "export const defer = () => setTimeout(() => {}, 10);\n",
      "src/g1-bans.ts": "import 'zod';\nimport 'electrobun';\nexport const ok = 1;\n",
      "src/g1-clean.ts": "export const add = (a: number, b: number) => a + b;\n",
    };

    const results = runOxlintProbe(sandboxDir, probes);
    expectEveryProbeBlocked(results, {
      "src/g1-localstorage.ts": [/localStorage/, /Context\.Service/],
      "src/g1-fetch.ts": [/fetch/, /Context\.Service/],
      "src/g1-wx.ts": [/wx/, /Context\.Service/],
      "src/g1-timeout.ts": [/setTimeout/, /Context\.Service/],
      "src/g1-bans.ts": [/zod/, /electrobun/],
    });
    expect(results.get("src/g1-clean.ts")).toEqual([]);
  });

  it("G2 blocks Date.now, Math.random, effect imports, inherited G1 side effects, and zod/electrobun in sim/systems", () => {
    const probes = {
      "src/systems/g2-datenow.ts": "export const tick = () => Date.now();\n",
      "src/sim/g2-random.ts": "export const roll = () => Math.random();\n",
      "src/systems/g2-effect.ts":
        "import { Effect } from 'effect';\nexport const run = Effect.succeed(1);\n",
      "src/systems/g2-inherited.ts":
        "export const x = () => localStorage.getItem('k') ?? fetch('/x');\n",
      "src/sim/g2-bans.ts": "import 'zod';\nimport 'electrobun';\nexport const n = 0;\n",
    };

    const results = runOxlintProbe(sandboxDir, probes);
    expectEveryProbeBlocked(results, {
      "src/systems/g2-datenow.ts": [/Date\.now/],
      "src/sim/g2-random.ts": [/Math\.random/],
      "src/systems/g2-effect.ts": [/effect/],
      "src/systems/g2-inherited.ts": [/localStorage/, /fetch/, /Context\.Service/],
      "src/sim/g2-bans.ts": [/zod/, /electrobun/],
    });
  });

  it("G3 blocks bun:sqlite, ioredis, Bun, fetch, Date.now and retains zod/electrobun bans in server handlers", () => {
    const probes = {
      "src/server/handlers/g3-db.ts":
        "import { Database } from 'bun:sqlite';\nexport const open = () => new Database(':memory:');\n",
      "src/server/handlers/g3-redis.ts": "import 'ioredis';\nexport const cached = 1;\n",
      "src/server/handlers/g3-globals.ts":
        "export const f = () => [Bun.version, fetch('/health'), Date.now()];\n",
      "src/server/handlers/g3-bans.ts":
        "import 'zod';\nimport 'electrobun';\nexport const handler = 1;\n",
    };

    const results = runOxlintProbe(sandboxDir, probes);
    expectEveryProbeBlocked(results, {
      "src/server/handlers/g3-db.ts": [/bun:sqlite/, /Context\.Service/],
      "src/server/handlers/g3-redis.ts": [/ioredis/, /Context\.Service/],
      "src/server/handlers/g3-globals.ts": [/Bun/, /Context\.Service/, /fetch/, /Date\.now/],
      "src/server/handlers/g3-bans.ts": [/zod/, /electrobun/],
    });
  });

  it("G4 allows adapters and server main assembly boundaries while never relaxing zod/electrobun bans, plus tsconfig.games.json target ES2022", () => {
    const probes = {
      "src/adapters/g4-ok.ts": "export const login = () => (wx as { login(): void }).login();\n",
      "src/adapters/g4-bans.ts": "import 'zod';\nimport 'electrobun';\nexport const x = 1;\n",
      "src/server/main.ts":
        "import { Database } from 'bun:sqlite';\nexport const open = () => new Database(':memory:');\n",
      "src/server/g4-main-check/bans-proxy.ts":
        "import 'zod';\nimport 'electrobun';\nexport const x = 1;\n",
    };

    const results = runOxlintProbe(sandboxDir, probes);
    expect(results.get("src/adapters/g4-ok.ts")).toEqual([]);
    expect(results.get("src/server/main.ts")).toEqual([]);
    expectEveryProbeBlocked(results, {
      "src/adapters/g4-bans.ts": [/zod/, /electrobun/],
      "src/server/g4-main-check/bans-proxy.ts": [/zod/, /electrobun/],
    });

    // Also verify src/server/main.ts itself still bans zod & electrobun when imported there.
    const mainWithBans = runOxlintProbe(sandboxDir, {
      "src/server/main.ts": "import 'zod';\nimport 'electrobun';\nexport const main = 1;\n",
    });
    expectEveryProbeBlocked(mainWithBans, {
      "src/server/main.ts": [/zod/, /electrobun/],
    });

    // Restore clean src/server/main.ts probe afterwards.
    runOxlintProbe(sandboxDir, {
      "src/server/main.ts": "export const main = 1;\n",
    });

    // Verify tsconfig.games.json enforces ES2022 + types: [] and rejects Bun/node:fs in game files.
    const gamesTsconfigRaw = readFileSync(join(REPO_ROOT, "tsconfig.games.json"), "utf8");
    expect(gamesTsconfigRaw).toContain('"ES2022"');
    expect(gamesTsconfigRaw).toContain('"types": []');

    const probeDir = join(sandboxDir, "games-ts-probe");
    mkdirSync(probeDir, { recursive: true });
    const badGameTs = join(probeDir, "bad-game.ts");
    const probeConfig = join(probeDir, "tsconfig.json");
    writeFileSync(
      badGameTs,
      "import fs from 'node:fs';\nexport const v = [Bun.version, fs];\n",
      "utf8",
    );
    writeFileSync(
      probeConfig,
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          lib: ["ES2022", "DOM", "DOM.Iterable", "ESNext.Disposable"],
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
          types: [],
        },
        include: ["bad-game.ts"],
      }),
      "utf8",
    );
    const tscProc = Bun.spawnSync([TSC_BIN, "--noEmit", "-p", probeConfig], {
      cwd: probeDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(tscProc.exitCode).not.toBe(0);
    const tscOutput = tscProc.stdout.toString("utf8") + tscProc.stderr.toString("utf8");
    expect(tscOutput).toContain("node:fs");
    expect(tscOutput).toContain("Bun");
  });
});
