import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { engineIn } from "./testbed";

let root: string;
const file = (path: string) => Bun.file(join(root, path));
const migrate = () => engineIn(root, "migrate-vfx", "--json");
const dust = {
  id: "dust",
  start: 0,
  duration: 0.75,
  source: { recipe: "landing-dust" },
  placement: { kind: "ring", count: 12, radii: [130, 75], phase: 0.15, jitter: 0.15, radial: true },
};
const chips = {
  id: "chips",
  start: 0.1,
  duration: 0.5,
  source: { particle: "chips.particle.json" },
};
const landing = {
  formatVersion: 1,
  space: "planar",
  layers: [dust, chips, { ...chips, id: "echo", start: 0.2 }],
};
const first = "art/fx/landing.vfx.json";
const last = "mobile/fx/landing.vfx.json";
const source = JSON.stringify(landing);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "takten-vfx-"));
  await Bun.write(
    file("takten.json"),
    JSON.stringify({
      name: "migration",
      assets: "art",
      plugins: [
        { use: "@takten/build/overrides", config: { wechat: { dir: "mobile" } } },
        { use: "@takten/media/models" },
      ],
    }),
  );
  await Bun.write(file("src/main.ts"), "export const x = 0;");
  await Bun.write(file("scenes/main.scene"), '{"entities":{}}');
  await Bun.write(
    file("src/authoring.ts"),
    `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
export const particleEffects = { "landing-dust": { max: 1, lifetime: 1, loop: false } };`,
  );
  await Bun.write(file("art/chips.particle.json"), '{"max":1,"lifetime":1,"loop":false}');
  await Bun.write(file(first), source);
  await Bun.write(file(last), source);
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("migrate-vfx upgrades a complete project once, keeping shared sources and overrides", async () => {
  const bloom = {
    formatVersion: 1,
    space: "spatial",
    layers: [
      {
        id: "ring0",
        start: 1.2,
        duration: 0.5,
        source: { model: "petal.glb", slot: "Shell" },
        placement: { kind: "ring", count: 6, radii: [0.7, 0.7], radial: true, stagger: 0.03 },
        keys: { y: { 0: -0.85 }, scale: { 0: 0.12, 0.5: 0.4 }, roll: { 0: 0, 0.5: 1 } },
      },
    ],
  };
  const model = new URL(
    "../../../backends/render-pixi/pixels/fixtures/vfx/fx/plate.glb",
    import.meta.url,
  );
  await Bun.write(file("art/petal.glb"), Bun.file(model));
  await Bun.write(file("art/bloom.vfx.json"), JSON.stringify(bloom));
  const current = "art/current.vfx.json";
  const bytes = JSON.stringify({ ...landing, formatVersion: 2 }, null, 3);
  await Bun.write(file(current), bytes);
  const result = await migrate();
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).result.changed).toEqual(["art/bloom.vfx.json", first, last]);
  expect(await file("art/bloom.vfx.json").json()).toEqual({ ...bloom, formatVersion: 2 });
  expect(await file(current).text()).toBe(bytes);
  for (const path of [first, last])
    expect(await file(path).json()).toEqual({ ...landing, formatVersion: 2 });
  const before = await stat(join(root, first));
  const second = await migrate();
  expect(second.code, second.stdout + second.stderr).toBe(0);
  expect(JSON.parse(second.stdout).result.changed).toEqual([]);
  expect((await stat(join(root, first))).ino).toBe(before.ino);
});

test("a bad final overlay dependency leaves the complete input batch intact", async () => {
  const bad = JSON.stringify({ ...landing, layers: [{ ...chips, source: { recipe: "missing" } }] });
  await Bun.write(file(last), bad);
  const result = await migrate();
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("unknown recipe");
  expect(await file(first).text()).toBe(source);
  expect(await file(last).text()).toBe(bad);
});

test("an invalid final composition fails before any earlier file is replaced", async () => {
  const invalid = JSON.stringify({ ...landing, layers: [dust, dust] });
  await Bun.write(file(last), invalid);
  const before = await stat(join(root, first));
  const result = await migrate();
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("duplicate layer ID");
  expect(await file(first).text()).toBe(source);
  expect((await stat(join(root, first))).ino).toBe(before.ino);
  expect(await file(last).text()).toBe(invalid);
});

test("a read-only final file restores the original bytes of earlier replacements", async () => {
  await chmod(join(root, last), 0o444);
  const result = await migrate();
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("read-only");
  expect(await file(first).text()).toBe(source);
  expect(await file(last).text()).toBe(source);
});
