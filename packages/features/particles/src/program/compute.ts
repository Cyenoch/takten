import type { Vec3 } from "@takten/math";
import type { ParticleBudget } from "../budget";
import type { CompiledParticleProgram } from "./compile";
import type { ProgramScene, ProgramPlayOptions, ParticleProgramPlay } from "./runtime";

export interface ParticleComputeOptions extends ProgramPlayOptions {
  /** Step every bound field once before sampling the corresponding local tick, then flush controls. */
  readonly fields?: Readonly<Record<string, ParticleTracerField>>;
  /** Allow an explicit portable result. Bind its play.view() through the CPU renderer. */
  readonly fallback?: "cpu";
  /** World-space billboard diameter, sRGB tint and opacity. Omit an emitter to simulate only. */
  readonly outputs?: Readonly<
    Record<
      string,
      import("@takten/render").BlendOptions & {
        readonly layer: number;
        readonly size: number;
        readonly color: number;
        readonly opacity?: number;
        /** World translation for drawing and culling. Forces and inspected rows use local positions. */
        readonly origin?: Readonly<Vec3>;
      }
    >
  >;
}
/** Device-owned binding. Only its creating backend can submit tracer work. */
export interface ParticleTracerField {
  readonly device: object;
  /** Starts at zero. One step advances the field and its tracers by 1/60 s. */
  readonly tick: number;
}

export interface ParticleInspection {
  readonly tick: number;
  /** Measured GPU occupancy, compared with the host reservation. */
  readonly live: number;
  readonly reserved: number;
  readonly admitted: number;
  readonly dropped: number;
  readonly overflow: number;
  readonly bytes: number;
  readonly rows: readonly { id: number; position: Vec3; velocity: Vec3 }[];
  /** Draw count and sorted IDs from the most recently submitted camera. */
  readonly visible?: number;
  readonly order?: readonly number[];
}

export interface ResidentParticles {
  readonly costs: Pick<ParticleInspection, "reserved" | "admitted" | "dropped" | "bytes">;
  readonly execution: "compute";
  /** True after cancellation or permanent loss of the compute backend. Further samples are ignored. */
  readonly cancelled: boolean;
  /** Hide the output while preserving the running timeline and live reservations. */
  setVisible(visible: boolean): void;
  sample(seconds: number, boundary?: "inclusive" | "exclusive", clockRate?: number): void;
  /** Drain survivors on future samples, discarding queued deliveries and subsequent births. */
  stop(): void;
  cancel(): void;
  /** Read up to 256 selected rows asynchronously, with one pending read per play. */
  inspect(emitter: string, start?: number, count?: number): Promise<ParticleInspection>;
}

export type ParticleExecution =
  | ResidentParticles
  | {
      readonly execution: "cpu";
      readonly reason: string;
      readonly play: ParticleProgramPlay;
      sample(seconds: number, boundary?: "inclusive" | "exclusive", clockRate?: number): void;
      stop(): void;
      cancel(): void;
    };

export type ParticleSchedule = Pick<
  ProgramScene,
  "particles" | "pending" | "prepare" | "admit" | "finish" | "rewind" | "cancel"
>;

export interface ParticleComputeBackend {
  computeLayerIssue(program: CompiledParticleProgram): string | undefined;
  create(
    program: CompiledParticleProgram,
    options: ParticleComputeOptions,
    budget: ParticleBudget,
    remove: (schedule: ParticleSchedule) => void,
  ): (ResidentParticles & ParticleSchedule) | string;
}

export function computeParticles(
  device: ParticleComputeBackend | undefined,
  program: CompiledParticleProgram,
  options: ParticleComputeOptions,
  budget: ParticleBudget,
  programs: Set<ParticleSchedule>,
  createScene: () => ProgramScene,
): ParticleExecution {
  const query = program.bindings.inputs.find((source) => source.kind === "contacts");
  const result = query
    ? query.path + ": " + query.name + " requires a synchronous host query"
    : (device?.create(program, options, budget, (scene) => programs.delete(scene)) ??
      "particle compute requires a qualified spatial WebGPU device");
  if (typeof result !== "string") {
    programs.add(result);
    return result;
  }
  if (options.fallback !== "cpu") throw new Error(result);
  const scene = createScene();
  try {
    const play = scene.play("portable", program, options);
    return {
      execution: "cpu",
      reason: result,
      play,
      sample: (seconds, boundary, clockRate) => scene.sample(seconds, boundary, clockRate),
      stop: () => scene.stop(),
      cancel: () => scene.cancel(),
    };
  } catch (error) {
    scene.cancel();
    throw error;
  }
}
