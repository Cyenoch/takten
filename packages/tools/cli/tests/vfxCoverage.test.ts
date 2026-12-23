import { expect, test } from "bun:test";
import { join } from "node:path";
import { temporaryFolder } from "@takten/tools-host";
import sharp from "sharp";
import { connectAgent, engineIn } from "./testbed";

test("VFX coverage follows submitted layers across particle expiry and mixed frames", async () => {
  await using dir = await temporaryFolder("takten-vfx-coverage-");
  const root = join(dir.path, "game");
  const file = "assets/sparks.vfx.json";
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "sparks" }));
  await Bun.write(join(root, "src/main.ts"), 'export const effect = "sparks.vfx.json";');
  await Bun.write(
    join(root, "src/authoring.ts"),
    `import {ComponentRegistry} from "@takten/scene";
import {vfxKind} from "@takten/animation/authoring";
export const registry = new ComponentRegistry();
export const dataKinds = [vfxKind];`,
  );
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(
    join(root, "assets/glow.png"),
    await sharp({ create: { width: 4, height: 4, channels: 4, background: "#ffffff" } })
      .png()
      .toBuffer(),
  );
  const program = { id: "spark" };
  const output = { size: 0.5, color: 0xffffff };
  const glow = { source: { billboard: "glow.png" }, start: 0, duration: 1 };
  await Bun.write(
    join(root, file),
    JSON.stringify({
      formatVersion: 2,
      space: "spatial",
      definitions: {
        spark: { kind: "emitter", capacity: 1, lifetime: 0.2, bursts: [{ at: 0, count: 1 }] },
      },
      layers: [
        { id: "unbound", source: { program }, start: 0, duration: 1 },
        { id: "flash", source: { program, output }, start: 0, duration: 1 },
        {
          id: "culled",
          source: { program, output },
          start: 0,
          duration: 1,
          placement: { kind: "ring", count: 1, radii: [100, 0] },
        },
        { id: "glow", ...glow },
        { id: "outside", ...glow, keys: { x: { 0: 100 } } },
      ],
    }),
  );
  const input = {
    file,
    width: 96,
    height: 96,
    seed: 42,
    quality: "high",
    target: "webgl2",
    times: [0.1, 0.5],
    rendered: true,
    transparent: true,
  };
  const recipe = join(dir.path, "inspect.json");
  async function inspect(layers: string[]) {
    await Bun.write(recipe, JSON.stringify({ ...input, layers }));
    const result = await engineIn(dir.path, "vfx-inspect", recipe, root, "--json");
    if (result.code) throw Error(result.stderr + result.stdout);
    return JSON.parse(result.stdout).result;
  }
  const mixed = ["unbound", "flash", "culled", "glow", "outside"];
  const report = await inspect(mixed);
  const expected = {
    coverage: { samples: 2, rendered: 2, layers: ["flash", "glow"] },
    frames: [
      {
        rendered: true,
        layers: ["flash", "glow"],
        omitted: {
          unbound: "no output binding",
          culled: "no draw submitted",
          outside: "no draw submitted",
        },
      },
      {
        rendered: true,
        layers: ["glow"],
        omitted: {
          unbound: "no output binding",
          flash: "no live particles",
          culled: "no live particles",
          outside: "no draw submitted",
        },
      },
    ],
  };
  expect(report).toMatchObject(expected);
  const flash = await inspect(["flash"]);
  expect(flash.coverage).toEqual({ samples: 2, rendered: 1, layers: ["flash"] });
  const unbound = await inspect(["unbound"]);
  expect(unbound.coverage).toEqual({ samples: 2, rendered: 0, layers: [] });
  for (const frame of [...unbound.frames, ...flash.frames]) {
    const visible = frame === flash.frames[0];
    expect(frame.rendered).toBe(visible);
    const alpha = await sharp(Buffer.from(frame.png, "base64"))
      .extractChannel("alpha")
      .raw()
      .toBuffer();
    expect(alpha.some(Boolean)).toBe(visible);
  }
  const agent = await connectAgent(root);
  try {
    expect(await agent.json("vfx.inspect", { ...input, layers: mixed })).toMatchObject(expected);
  } finally {
    await agent.client.close();
  }
}, 60_000);
