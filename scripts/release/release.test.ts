import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { validateReleaseMetadataSync } from "./check-sync";
import { isTransientRegistryFailure, ReleaseValidationError } from "./exec";
import { rewriteDeps } from "./pack";
import {
  discoverPublishablePackages,
  groupByDependencyWaves,
  internalDepsOf,
  npmDistTagForVersion,
  parsePackagesSelection,
  REPO_ROOT,
  selectPublishablePackages,
  sortTopologically,
} from "./packages";
import { parsePublishArgs } from "./publish";
import { hasMatchingTrust, parseTrustListJson } from "./trust";

test("release-please config, manifest, and publishable package.json versions are in sync", () => {
  const result = validateReleaseMetadataSync();
  expect(result.errors).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.packageCount).toBe(60);
});

test("topological ordering places dependencies before dependents and takten last", () => {
  const ordered = sortTopologically(discoverPublishablePackages());
  const indexOf = new Map(ordered.map((p, i) => [p.name, i]));
  expect(indexOf.get("@takten/graphics3d")!).toBeLessThan(indexOf.get("@takten/render-pixi")!);
  expect(indexOf.get("@takten/ecs")!).toBeLessThan(indexOf.get("@takten/core")!);
  expect(indexOf.get("@takten/core")!).toBeLessThan(indexOf.get("@takten/cli")!);
  expect(indexOf.get("@takten/cli")!).toBeLessThan(indexOf.get("takten")!);
});

test("parsePackagesSelection and selectPublishablePackages handle CLI paths, JSON arrays, and names", () => {
  const ordered = sortTopologically(discoverPublishablePackages());
  expect(parsePackagesSelection([])).toBeUndefined();
  expect(parsePackagesSelection(["--packages", "packages/ecs,packages/core"])).toEqual([
    "packages/ecs",
    "packages/core",
  ]);
  expect(
    parsePackagesSelection(["--packages-json", '["packages/core","packages/takten"]']),
  ).toEqual(["packages/core", "packages/takten"]);

  const selected = selectPublishablePackages(ordered, ["packages/core", "@takten/ecs"]);
  expect(selected.map((p) => p.name)).toEqual(["@takten/ecs", "@takten/core"]);

  expect(() => selectPublishablePackages(ordered, ["packages/does-not-exist"])).toThrow(
    "Unknown publishable package selector",
  );
});

test("npmDistTagForVersion maps alpha, beta, rc, and stable versions", () => {
  expect(npmDistTagForVersion("0.1.0-alpha.1")).toBe("alpha");
  expect(npmDistTagForVersion("0.2.0-beta.3")).toBe("beta");
  expect(npmDistTagForVersion("1.0.0-rc.1")).toBe("rc");
  expect(npmDistTagForVersion("0.1.0")).toBe("latest");
});

test("selective release:pack rewrites workspace:* using each target dependency version", async () => {
  const tmpWork = mkdtempSync(join(tmpdir(), "takten-selective-pack-"));
  const outDir = join(tmpWork, "release");
  try {
    // Run selective pack on @takten/core only (which depends on @takten/ecs) into isolated outDir.
    const packProc = Bun.spawn(
      ["bun", "scripts/release/pack.ts", "--packages", "packages/core", "--out-dir", outDir],
      {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [packOut, packErr, packCode] = await Promise.all([
      new Response(packProc.stdout).text(),
      new Response(packProc.stderr).text(),
      packProc.exited,
    ]);
    expect([packCode, packErr]).toEqual([0, ""]);
    expect(packOut).toContain("Packed 1 package(s)");

    const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8")) as {
      packages: { name: string; tarball: string; version: string }[];
    };
    expect(manifest.packages.map((p) => p.name)).toEqual(["@takten/core"]);

    const tarball = manifest.packages[0]!.tarball;
    expect(existsSync(tarball)).toBe(true);

    const extractDir = join(tmpWork, "unpacked");
    mkdirSync(extractDir, { recursive: true });
    const tarProc = Bun.spawn(["tar", "-xzf", tarball, "-C", extractDir], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await tarProc.exited).toBe(0);

    const packedPkg = JSON.parse(
      readFileSync(join(extractDir, "package/package.json"), "utf8"),
    ) as {
      private?: boolean;
      dependencies: Record<string, string>;
    };
    const ecsPkg = JSON.parse(
      readFileSync(join(REPO_ROOT, "packages/ecs/package.json"), "utf8"),
    ) as { version: string };

    expect(packedPkg.private).toBeUndefined();
    expect(packedPkg.dependencies["@takten/ecs"]).toBe(`^${ecsPkg.version}`);

    // Run real npm publish --dry-run in an unauthenticated env (matching CI without ~/.npmrc).
    const pubProc = Bun.spawn(
      [
        "bun",
        "scripts/release/publish.ts",
        "--client",
        "npm",
        "--dry-run",
        "--allow-dirty",
        "--out-dir",
        outDir,
        "--packages-json",
        '["packages/core"]',
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          HOME: tmpWork,
          NPM_CONFIG_USERCONFIG: join(tmpWork, "empty.npmrc"),
          NPM_CONFIG_TOKEN: "",
          NODE_AUTH_TOKEN: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [pubOut, pubErr, pubCode] = await Promise.all([
      new Response(pubProc.stdout).text(),
      new Response(pubProc.stderr).text(),
      pubProc.exited,
    ]);
    expect([pubCode, pubErr]).toEqual([0, ""]);
    expect(pubOut).toContain("[dry-run] publishing @takten/core@");
    expect(pubOut).toContain("(--tag alpha)");
  } finally {
    rmSync(tmpWork, { recursive: true, force: true });
  }
});

test("rewriteDeps resolves independent workspace:* versions and preserves prerelease external pins", () => {
  const versions = new Map([
    ["@takten/ecs", "0.2.0-alpha.4"],
    ["@takten/core", "0.1.5"],
  ]);
  expect(
    rewriteDeps(
      {
        "@takten/ecs": "workspace:*",
        "@takten/core": "workspace:*",
        effect: "4.2.0",
        typescript: "7.1.1-rc",
      },
      versions,
    ),
  ).toEqual({
    "@takten/ecs": "^0.2.0-alpha.4",
    "@takten/core": "^0.1.5",
    effect: "^4.2.0",
    typescript: "7.1.1-rc",
  });
});

test("parseTrustListJson handles 0, 1, and 2+ concatenated JSON objects from npm trust list", () => {
  expect(parseTrustListJson("")).toEqual([]);
  expect(parseTrustListJson("   \n  ")).toEqual([]);

  const single = JSON.stringify(
    {
      id: "trust-1",
      type: "github",
      file: "release.yml",
      repository: "Cyenoch/takten",
      permissions: ["createPackage"],
    },
    null,
    2,
  );
  const oneParsed = parseTrustListJson(single);
  expect(oneParsed).toHaveLength(1);
  expect(hasMatchingTrust(oneParsed, { file: "release.yml", repo: "cyenoch/takten" })).toBe(true);

  const multi = `${JSON.stringify(
    {
      id: "trust-other",
      type: "github",
      file: "stage.yml",
      repository: "Cyenoch/takten",
      permissions: ["createStagedPackage"],
    },
    null,
    2,
  )}\n${JSON.stringify(
    {
      id: "trust-prod",
      type: "github",
      file: "release.yml",
      repository: "Cyenoch/takten",
      environment: "npm-prod",
      permissions: ["createPackage"],
    },
    null,
    2,
  )}`;
  const multiParsed = parseTrustListJson(multi);
  expect(multiParsed).toHaveLength(2);
  expect(
    hasMatchingTrust(multiParsed, {
      file: "release.yml",
      repo: "Cyenoch/takten",
      environment: "npm-prod",
    }),
  ).toBe(true);
  expect(hasMatchingTrust(multiParsed, { file: "release.yml", repo: "Cyenoch/takten" })).toBe(
    false,
  );
  expect(hasMatchingTrust(multiParsed, { file: "stage.yml", repo: "Cyenoch/takten" })).toBe(false);
});

test("groupByDependencyWaves partitions all packages into valid parallel topological waves", () => {
  const ordered = sortTopologically(discoverPublishablePackages());
  const names = new Set(ordered.map((p) => p.name));
  const items = ordered.map((p) => ({
    name: p.name,
    dependencies: internalDepsOf(p, names),
  }));
  const waves = groupByDependencyWaves(items);
  expect(waves.length).toBeGreaterThan(1);
  expect(waves.length).toBeLessThan(ordered.length);

  const waveOf = new Map<string, number>();
  waves.forEach((wave, waveIndex) => {
    for (const item of wave) {
      waveOf.set(item.name, waveIndex);
    }
  });
  expect(waveOf.size).toBe(ordered.length);

  for (const item of items) {
    const myWave = waveOf.get(item.name)!;
    for (const dep of item.dependencies) {
      if (item.name === "@takten/transform" && dep === "@takten/scene") continue;
      expect(waveOf.get(dep)!).toBeLessThan(myWave);
    }
  }
});

test("isTransientRegistryFailure distinguishes transient rate-limit/network errors from auth/conflict failures", () => {
  expect(isTransientRegistryFailure("", "npm error code E429 Too Many Requests")).toBe(true);
  expect(isTransientRegistryFailure("", "503 Service Unavailable")).toBe(true);
  expect(isTransientRegistryFailure("", "ETIMEDOUT connecting to registry")).toBe(true);
  expect(isTransientRegistryFailure("", "npm error code ENEEDAUTH")).toBe(false);
  expect(isTransientRegistryFailure("", "npm error code E403 Forbidden")).toBe(false);
  expect(isTransientRegistryFailure("", "npm error code EPUBLISHCONFLICT")).toBe(false);
});

test("parsePublishArgs fails explicitly when --provenance is used with bun client", async () => {
  expect(() => parsePublishArgs(["--provenance"])).toThrow(ReleaseValidationError);
  expect(() => parsePublishArgs(["--client", "bun", "--provenance"])).toThrow(/--client npm/);
  expect(parsePublishArgs(["--client", "npm", "--provenance"])).toMatchObject({
    client: "npm",
    provenance: true,
  });

  const proc = Bun.spawn(["bun", "scripts/release/publish.ts", "--provenance", "--dry-run"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(code).not.toBe(0);
  expect(`${stdout}\n${stderr}`).toContain("--provenance requires --client npm");
});
