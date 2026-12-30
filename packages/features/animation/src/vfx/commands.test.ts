import { expect, test } from "bun:test";
import { EditSession, parseData, projectCommands } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";
import {
  surfacePreset,
  surfacePresets,
  vfxKind,
  vfxLibraryKind,
  type VfxChange,
} from "../authoring";
import { compileVfxGraphs, readVfx } from "./index";

const file = "assets/torch.vfx.json";
const source = "user:editor";
const port = (node: string) => ({ node, port: "value" as const });

test("surface presets keep separate calls and undo a saved edge and light mask together", () => {
  const { session, edit, reopen } = open();
  edit(...surfacePresets.map((name) => surfacePreset(name, name)));
  const original = reopen();
  edit(
    {
      kind: "input",
      id: "dissolve",
      name: "edge",
      field: { type: "number", default: 0.6, min: 0, max: 1 },
    },
    { kind: "input", name: "lightMask", field: { type: "number", default: 1, min: 0, max: 1 } },
    ...[0.1, 0.8].map(
      (gain, i) =>
        ({
          kind: "graph",
          graph: "material",
          shader: "planar",
          id: "flash" + i,
          nodes: { value: { op: "call", graph: { id: "hit", overrides: { gain } } } },
          output: port("value"),
        }) as const,
    ),
  );
  const saved = reopen();
  expect(saved.parameters?.lightMask?.default).toBe(1);
  expect(saved.definitions?.dissolve?.inputs?.edge?.default).toBe(0.6);
  expect(saved.definitions?.flash0).toMatchObject({
    nodes: { value: { graph: { overrides: { gain: 0.1 } } } },
  });
  expect(saved.definitions?.flash1).toMatchObject({
    nodes: { value: { graph: { overrides: { gain: 0.8 } } } },
  });
  expect(() =>
    edit({ kind: "connect", id: "outline", node: "result", input: "ink", source: port("pixels") }),
  ).toThrow(/outline.*ink.*vec3/);
  expect(reopen()).toEqual(saved);
  session.undo(source);
  expect(reopen()).toEqual(original);
});

test("shader wiring and constants survive reopening, bad connections leave one-step undo intact", () => {
  const { session, edit, reopen } = open();
  const id = "glass";
  edit({
    kind: "graph",
    id,
    graph: "material",
    shader: "spatial",
    nodes: {
      uv: { op: "attribute", attribute: "screenUv" },
      offset: { op: "constant", value: [0.02, 0] },
      mask: { op: "constant", value: 1 },
      rim: { op: "viewAngle", normal: port("normal"), direction: port("eye") },
      normal: { op: "attribute", attribute: "viewNormal" },
      eye: { op: "attribute", attribute: "viewDirection" },
      lens: { op: "refraction", uv: port("uv"), offset: port("offset"), mask: port("mask") },
    },
    output: port("lens"),
  });
  const original = reopen();
  const wire = (input: string, source: string) =>
    ({ kind: "connect", id, node: "lens", input, source: port(source) }) as const;
  edit(wire("mask", "rim"), {
    kind: "node",
    id,
    node: "offset",
    value: { op: "constant", value: [0.04, -0.02], layout: { x: 100, y: 30 } },
  });
  const saved = reopen();
  expect(saved.definitions!.glass).toMatchObject({
    shader: "spatial",
    nodes: {
      lens: { mask: port("rim"), offset: port("offset") },
      offset: { value: [0.04, -0.02], layout: { x: 100, y: 30 } },
    },
  });
  expect(() => edit(wire("mask", "lens"))).toThrow(/lens/);
  expect(() => edit(wire("offset", "rim"))).toThrow(/offset/);
  expect(() => edit(wire("op", "eye"))).toThrow(/lens.*op/);
  expect(() =>
    edit({ kind: "node", id, node: "unused", value: { op: "noise", position: port("mask") } }),
  ).toThrow(/glass.nodes.unused.position.*vec3/);
  expect(reopen()).toEqual(saved);
  expect(session.history).toHaveLength(2);
  session.undo(source);
  expect(reopen()).toEqual(original);
});

test("a library exposes a typed shader input and rejects changes that break a consumer", () => {
  const { session, edit, reopen } = open();
  const library = "optics.vfxlib.json";
  const id = "offset";
  const update = (change: VfxChange) =>
    session.run(
      "vfx.edit",
      {
        file: "assets/" + library,
        ...(session.data.has("assets/" + library) ? {} : { create: "library" }),
        changes: [change],
      },
      source,
    );
  update({
    kind: "graph",
    id,
    graph: "material",
    shader: "shared",
    inputs: { bias: { type: "vec2", default: [0, 0] } },
    nodes: {
      bias: { op: "input", input: "bias" },
      x: { op: "swizzle", vector: port("bias"), channels: "x" },
    },
    output: port("bias"),
  });
  const graph = { id, library, overrides: { bias: [0.05, 0] } };
  edit({
    kind: "graph",
    id: "surface",
    graph: "material",
    shader: "spatial",
    nodes: {
      local: { op: "call", graph },
      color: { op: "texture", uv: port("local") },
    },
    output: port("color"),
  });
  expect(reopen().definitions!.surface).toMatchObject({ nodes: { local: { graph } } });
  expect(() => update({ kind: "output", id, output: port("x") })).toThrow(
    /surface.nodes.color.uv.*vec2/,
  );
  expect(() =>
    update({
      kind: "node",
      id,
      node: "x",
      value: { op: "swizzle", vector: port("bias"), channels: "w" },
    }),
  ).toThrow(/offset.nodes.x.channels.*vec2/);
  expect(session.data.get("assets/" + library)).toMatchObject({
    definitions: { offset: { output: port("bias") } },
  });
  expect(session.history).toHaveLength(2);
});

function open() {
  const registry = new ComponentRegistry();
  const kinds = [vfxKind, vfxLibraryKind];
  const session = new EditSession({
    registry,
    kinds,
    commands: projectCommands({ registry, dataKinds: kinds }),
    documents: new Map(),
    assetsDir: "assets",
  });
  function edit(...changes: VfxChange[]) {
    session.run(
      "vfx.edit",
      { file, ...(!session.data.has(file) && { create: "spatial" }), changes },
      source,
    );
  }
  const reopen = () =>
    readVfx(parseData(vfxKind, vfxKind.serialize(session.data.get(file)!), file), file);
  return { session, edit, reopen };
}

test("a vortex shares its curve and curl, keeps independent inputs and undoes a reorder in one step", () => {
  const { session, edit, reopen } = open();
  const field = { type: "number", default: 0.25 } as const;
  const drag = { id: "slow", op: "drag", rate: 0.2 } as const;
  const shared = {
    id: "swirl",
    include: { id: "swirl", overrides: { amount: { input: "amount" } } },
  };
  edit(
    {
      kind: "graph",
      id: "heat",
      graph: "behavior",
      inputs: { amount: field },
      nodes: {
        t: { op: "input", input: "amount" },
        sample: { op: "curve", curve: "heat.curve.json", at: port("t") },
      },
      output: port("sample"),
    },
    {
      kind: "emitter",
      id: "first",
      settings: { rate: 20, speed: 3, shape: { kind: "sphere", radius: 2 }, transform: "hand" },
    },
    { kind: "input", id: "first", name: "amount", field },
    {
      kind: "stack",
      id: "first",
      stage: "update",
      modules: [
        { id: "curl", op: "curl", strength: 1 },
        {
          id: "heat",
          write: "heat",
          graph: { id: "heat", overrides: { amount: { input: "amount" } } },
        },
        drag,
      ],
    },
    { kind: "extract", id: "first", stage: "update", from: "curl", through: "heat", as: "swirl" },
    { kind: "emitter", id: "second", settings: { rate: 12 } },
    {
      kind: "stack",
      id: "second",
      stage: "update",
      modules: [{ id: "spin", include: { id: "swirl", overrides: { amount: 0.75 } } }],
    },
    { kind: "profile", id: "first", quality: "low", rateScale: 0.5 },
    { kind: "layer", id: "a", program: { id: "first" } },
    { kind: "layer", id: "b", program: { id: "second" } },
    { kind: "renderer", id: "a", output: { size: 0.1, color: 0xff0000 } },
  );
  const saved = reopen();
  expect(saved.definitions).toMatchObject({
    first: { update: [shared, drag] },
    second: { update: [{ include: { id: "swirl", overrides: { amount: 0.75 } } }] },
  });
  const low = compileVfxGraphs(saved, file, new Map(), {}, "low");
  expect(low.dependencies).toContain("heat.curve.json");
  expect(low.programs.get("a")!.emitters[0]!.def).toMatchObject({
    rate: 10,
    speed: 3,
    shape: { kind: "sphere", radius: 2 },
    transform: "hand",
  });
  expect(low.programs.get("b")!.emitters[0]!.def.rate).toBe(12);
  edit({ kind: "layer", id: "a", program: { id: "first", overrides: { amount: 0.5 } } });
  expect(reopen().layers[0]!.source).toMatchObject({ output: { size: 0.1, color: 0xff0000 } });
  const before = reopen();
  edit({ kind: "stack", id: "first", stage: "update", modules: [drag, shared] });
  expect(reopen().definitions!.first).toMatchObject({ update: [drag, shared] });
  session.undo(source);
  expect(reopen()).toEqual(before);
});

test("a rejected pass generation leaves the reviewed iteration count and history intact", () => {
  const { session, edit, reopen } = open();
  const simulation = (iterations: number, input = "grid@1") =>
    ({
      kind: "simulation",
      id: "fire",
      grids: [{ id: "grid", width: 16, height: 16 }],
      passes: [
        { id: "seed", op: "inject", input: "grid@0", output: "grid@1", x: 1, y: 1, value: 1 },
        { id: "smooth", op: "blur", input, output: "grid@2", iterations },
        { id: "heat", op: "sample", input: "grid@2", emitter: "fire", write: "heat" },
      ],
    }) as const;
  edit({ kind: "emitter", id: "fire", settings: { rate: 24 } }, simulation(1), {
    kind: "layer",
    id: "fire",
    program: { id: "fire" },
  });
  const before = reopen();
  edit(simulation(3));
  const accepted = reopen();
  expect(() => edit(simulation(4, "grid@0"))).toThrow(/smooth.*unavailable generation grid@0/);
  expect(reopen()).toEqual(accepted);
  expect(session.history).toHaveLength(2);
  session.undo(source);
  expect(reopen()).toEqual(before);
});

test("a saved scalar graph drives the shield gain and rejects a cycle or a vector output atomically", () => {
  const { session, edit, reopen } = open();
  const id = "impactGain";
  edit(
    {
      kind: "graph",
      id,
      graph: "material",
      inputs: { intensity: { type: "number", default: 2 } },
      nodes: {
        intensity: { op: "input", input: "intensity" },
        scale: { op: "constant", value: 0.75 },
        gain: { op: "multiply", left: port("intensity"), right: port("scale") },
      },
      output: port("gain"),
    },
    { kind: "uniform", name: "gain", graph: { id } },
  );
  const gain = () => compileVfxGraphs(reopen(), file, new Map()).uniforms!({})(0.5).gain;
  expect(gain()).toBe(1.5);
  const node = (value: number | number[]) =>
    ({ kind: "node", id, node: "scale", value: { op: "constant", value } }) as const;
  edit(node(0.25));
  expect(gain()).toBe(0.5);
  expect(() =>
    edit({
      kind: "node",
      id,
      node: "scale",
      value: { op: "add", left: port("gain"), right: port("intensity") },
    }),
  ).toThrow(/recursive graph.*gain.*scale/);
  expect(() => edit(node([1, 2, 3]))).toThrow(/uniforms.*gain.*scalar uniform/);
  expect(gain()).toBe(0.5);
  expect(session.history).toHaveLength(2);
  session.undo(source);
  expect(gain()).toBe(1.5);
});
