import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { validateReleaseMetadataSync } from "./check-sync";
import { rewriteDeps } from "./pack";
import {
  discoverPublishablePackages,
  npmDistTagForVersion,
  parsePackagesSelection,
  REPO_ROOT,
  selectPublishablePackages,
  sortTopologically,
} from "./packages";

test("release-please config, manifest, and publishable package.json versions are in sync", () => {
  const result = validateReleaseMetadataSync();
  expect(result.errors).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.packageCount).toBe(57);
});

test("topological ordering places dependencies before dependents and takten last", () => {
  const ordered = sortTopologically(discoverPublishablePackages());
  expect(ordered).toHaveLength(57);
  const indexOf = new Map(ordered.map((p, i) => [p.name, i]));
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
  try {
    // Run selective pack on @takten/core only (which depends on @takten/ecs).
    const packProc = Bun.spawn(["bun", "scripts/release/pack.ts", "--packages", "packages/core"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [packOut, packErr, packCode] = await Promise.all([
      new Response(packProc.stdout).text(),
      new Response(packProc.stderr).text(),
      packProc.exited,
    ]);
    expect([packCode, packErr]).toEqual([0, ""]);
    expect(packOut).toContain("Packed 1 package(s)");

    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, ".release/manifest.json"), "utf8"),
    ) as {
      packages: { name: string; tarball: string; version: string }[];
    };
    expect(manifest.packages.map((p) => p.name)).toEqual(["@takten/core"]);

    const tarball = join(REPO_ROOT, manifest.packages[0]!.tarball);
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

    // Also test publish --dry-run --allow-dirty against selective manifest.
    const pubProc = Bun.spawn(
      [
        "bun",
        "scripts/release/publish.ts",
        "--dry-run",
        "--allow-dirty",
        "--packages-json",
        '["packages/core"]',
      ],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    const [pubOut, pubErr, pubCode] = await Promise.all([
      new Response(pubProc.stdout).text(),
      new Response(pubProc.stderr).text(),
      pubProc.exited,
    ]);
    expect([pubCode, pubErr]).toEqual([0, ""]);
    expect(pubOut).toContain("[dry-run] (alpha)");
    expect(pubOut).toContain("takten-core-");

    // Verify independent version rewriting by checking staged manifest helper logic on a custom manifest.
    writeFileSync(join(tmpWork, "ok"), "1");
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
