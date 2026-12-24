import { DataReader } from "@takten/assets";
import { particleSlots } from "./motion";
import type { ProgramEmitter, ProgramModule, Layout } from "./compile";
import { bindStage, type Instruction, type Stage } from "./instructions";

export interface ProgramGrid {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export type ProgramPass = {
  readonly id: string;
  readonly input: string;
  readonly iterations?: number;
} & (
  | {
      readonly op: "inject";
      readonly output: string;
      readonly x: number;
      readonly y: number;
      readonly value: number;
    }
  | { readonly op: "blur"; readonly output: string }
  | { readonly op: "sample"; readonly emitter: string; readonly write: string }
  | {
      readonly op: "particles";
      readonly output: string;
      readonly modules: readonly ProgramModule[];
    }
);

export interface ProgramWork {
  readonly id: string;
  readonly iterations: number;
  readonly work: number;
}

export interface Rows {
  readonly count: number;
  readonly columns: Float64Array[];
  runPass(stage: Stage): void;
}
interface Grid {
  readonly width: number;
  readonly height: number;
  read: Float64Array;
  write: Float64Array;
}

type Step =
  | { op: "particles"; index: number; stage: Instruction[] }
  | { op: "sample"; index: number; gridIndex: number; output: number }
  | { op: "grid"; gridIndex: number; pass: Extract<ProgramPass, { op: "inject" | "blur" }> };

type Pass = (grids: Grid[], emitters: readonly Rows[]) => number;

function gridPass(grid: Grid, pass: Extract<ProgramPass, { op: "inject" | "blur" }>) {
  const { width, height, read, write } = grid;
  if (pass.op === "inject") {
    write.set(read);
    const cell = pass.y * width + pass.x;
    write[cell]! += pass.value;
    if (!Number.isFinite(write[cell])) throw new Error(pass.id + ": non-finite injection");
  } else {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        let sum = read[i]!,
          count = 1;
        if (x > 0) {
          sum += read[i - 1]!;
          count++;
        }
        if (x + 1 < width) {
          sum += read[i + 1]!;
          count++;
        }
        if (y > 0) {
          sum += read[i - width]!;
          count++;
        }
        if (y + 1 < height) {
          sum += read[i + width]!;
          count++;
        }
        write[i] = sum / count;
      }
    }
  }
  grid.read = write;
  grid.write = read;
  return read.length;
}

export function compilePasses(
  grids: readonly ProgramGrid[],
  passes: readonly ProgramPass[],
  emitters: readonly { def: ProgramEmitter; layout: Layout }[],
  source: string,
  compile: (
    layout: Layout,
    modules: readonly ProgramModule[],
    path: string,
    space: string,
  ) => Instruction[],
) {
  const versions = new Map<string, number>();
  let cells = 0;
  for (const grid of grids) {
    const r = new DataReader(grid, source + ".grids." + grid.id);
    if (!grid.id || versions.has(grid.id)) r.fail("expected unique grid id");
    cells += r.at("width").integer(1, 1024) * r.at("height").integer(1, 1024);
    if (cells > 1048576) r.fail("grid total exceeds 1048576 cells");
    versions.set(grid.id, 0);
  }
  for (const { def } of emitters) {
    if (versions.has(def.id)) throw new Error(source + ": duplicate resource " + def.id);
    versions.set(def.id, 0);
  }
  const ids = new Set<string>();
  let maxWork = 0;
  const steps = passes.map((pass) => {
    const path = source + ".passes." + pass.id;
    const reader = new DataReader(pass, path);
    if (!pass.id || ids.has(pass.id) || ids.size >= 128)
      reader.fail("expected unique pass id, maximum 128 passes");
    ids.add(pass.id);
    const iterations = reader.optional("iterations", (r) => r.integer(1, 128), 1);
    const name = pass.input.slice(0, pass.input.lastIndexOf("@"));
    const version = versions.get(name);
    if (version === undefined || pass.input !== name + "@" + version)
      reader.at("input").fail("unavailable generation " + pass.input);
    if (pass.op !== "sample") {
      if (pass.output !== name + "@" + (version! + 1))
        reader.at("output").fail("feedback or invalid generation " + pass.output);
      versions.set(name, version! + 1);
    }
    const gridIndex = grids.findIndex((g) => g.id === name);
    const grid = grids[gridIndex];
    let step: Step;
    let size: number;
    if (pass.op === "sample" || pass.op === "particles") {
      const id = pass.op === "sample" ? pass.emitter : name;
      const index = emitters.findIndex((e) => e.def.id === id);
      const emitter = emitters[index] ?? reader.fail("missing particle resource " + id);
      size = emitter.def.capacity;
      if (pass.op === "particles") {
        const stage = compile(emitter.layout, pass.modules, path, emitter.def.space ?? "world");
        step = { op: "particles", index, stage };
      } else {
        if (!grid) reader.fail("expected grid " + pass.input);
        if (!pass.write || pass.write.includes(".") || emitter.layout.slots.has(pass.write))
          reader.fail("expected new sampled attribute " + pass.write);
        const output = emitter.layout.add(pass.write, 1);
        step = { op: "sample", index, gridIndex, output };
      }
    } else {
      if (!grid) return reader.fail("expected grid " + pass.input);
      size = grid.width * grid.height;
      if (pass.op === "inject") {
        reader.at("x").integer(0, grid.width - 1);
        reader.at("y").integer(0, grid.height - 1);
        reader.at("value").number();
      } else if (pass.op !== "blur") reader.fail("unknown pass");
      step = { op: "grid", gridIndex, pass };
    }
    maxWork += size * iterations;
    if (maxWork > 4194304) reader.fail("work exceeds 4194304 visits per tick");
    return { id: pass.id, iterations, step };
  });
  return { steps, gridBytes: cells * 2 * Float64Array.BYTES_PER_ELEMENT, maxWork };
}

function bindStep(step: Step): Pass {
  if (step.op === "particles") {
    const { index } = step;
    const stage = bindStage(step.stage);
    return (_, rows) => {
      rows[index]!.runPass(stage);
      return rows[index]!.count;
    };
  }
  if (step.op === "sample") {
    const { index, gridIndex, output } = step;
    return (fields, rows) => {
      const { read, width, height } = fields[gridIndex]!;
      const { columns, count } = rows[index]!;
      for (let i = 0; i < count; i++) {
        const x = Math.min(
          width - 1,
          Math.max(0, Math.floor(columns[particleSlots.position]![i]!)),
        );
        const y = Math.min(
          height - 1,
          Math.max(0, Math.floor(columns[particleSlots.position + 1]![i]!)),
        );
        columns[output]![i] = read[y * width + x]!;
      }
      return count;
    };
  }
  return (fields) => gridPass(fields[step.gridIndex]!, step.pass);
}

export function bindPasses(
  grids: readonly ProgramGrid[],
  plan: ReturnType<typeof compilePasses>["steps"],
) {
  const steps = plan.map(({ id, iterations, step }) => ({
    id,
    iterations,
    execute: bindStep(step),
  }));
  return () => {
    const fields = grids.map(({ width, height }) => ({
      width,
      height,
      read: new Float64Array(width * height),
      write: new Float64Array(width * height),
    }));
    const report = steps.map(({ id, iterations }) => ({ id, iterations, work: 0 }));
    return {
      report,
      run(rows: readonly Rows[]) {
        for (const [index, step] of steps.entries()) {
          let work = 0;
          for (let i = 0; i < step.iterations; i++) work += step.execute(fields, rows);
          report[index]!.work = work;
        }
      },
    };
  };
}
