import type { Layout, ParticleProgramData, ParticleScalarData } from "./compile";
import { HZ } from "./emission";
import { bindStage, type Stage } from "./instructions";
import { bindPasses } from "./passes";
import { Bindings, Samples, type ProgramSource } from "./sources";

export class Frame {
  readonly values: Float64Array;
  readonly registers: Float64Array;
  constructor(
    readonly layout: Pick<Layout, "size" | "scratch" | "time" | "dt">,
    readonly samples: Samples,
  ) {
    this.values = new Float64Array(layout.size + layout.scratch);
    this.registers = this.values.subarray(0, layout.size);
  }
  run(stage: Stage, time: number, dt: number, seed: number) {
    const { values, layout } = this;
    values[layout.time] = time;
    values[layout.dt] = dt;
    for (const execute of stage) execute(values, seed, this.samples);
  }
}

function bindLayout(layout: ParticleProgramData["system"]["layout"]) {
  return { ...layout, slots: new Map(layout.slots) };
}

function bindGlobal({ layout, init, update, parentOffset }: ParticleProgramData["system"]) {
  return {
    layout: bindLayout(layout),
    init: bindStage(init),
    update: bindStage(update),
    parentOffset,
  };
}

export function bindParticleProgram(data: ParticleProgramData) {
  const { system, emitters, inputs, parameters, grids, steps, ...costs } = data;
  return {
    ...costs,
    system: bindGlobal(system),
    emitters: emitters.map(({ global, layout, spawn, event, update, render, ...emitter }) => ({
      ...emitter,
      global: bindGlobal(global),
      layout: bindLayout(layout),
      spawn: bindStage(spawn),
      event: bindStage(event),
      update: bindStage(update),
      render: bindStage(render),
    })),
    bindings: new Bindings(inputs, parameters),
    preparePasses: bindPasses(grids, steps),
    passCount: steps.length,
  };
}

export function bindParticleScalars(data: ParticleScalarData) {
  const bindings = new Bindings(data.inputs, data.parameters);
  const { layout, outputs } = data;
  const update = bindStage(data.update);
  return (
    sources: Readonly<Record<string, ProgramSource>>,
    parametersAt?: Samples["parametersAt"],
  ) => {
    const samples = new Samples(bindings, sources);
    if (parametersAt) samples.parametersAt = parametersAt;
    const frame = new Frame(layout, samples);
    return (time: number): Readonly<Record<string, number>> => {
      samples.read(Math.floor(time * HZ));
      frame.run(update, time, 0, 0);
      return Object.fromEntries(outputs.map(({ write, index }) => [write, frame.values[index]!]));
    };
  };
}
