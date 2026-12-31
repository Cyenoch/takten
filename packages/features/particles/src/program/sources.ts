import type { Pose3D, Vec3 } from "@takten/math";

export interface ProgramContact {
  readonly fraction: number;
  readonly collider: string;
  readonly normal: Readonly<Vec3>;
}

interface SourceValues {
  curve: (t: number) => number;
  mask: (along: number, point: Readonly<Vec3>) => number;
  transform: Readonly<Pose3D> & { readonly teleport?: boolean };
  path: (distanceFraction: number) => Readonly<Vec3>;
  surface: (
    u: number,
    v: number,
    w: number,
  ) => { readonly position: Readonly<Vec3>; readonly normal: Readonly<Vec3> };
  field: (point: Readonly<Vec3>) => Readonly<Vec3>;
  contacts: (
    from: Readonly<Vec3>,
    to: Readonly<Vec3>,
    query?: { readonly radius?: number; readonly layers?: number; readonly bounce: number },
  ) => readonly ProgramContact[];
}

type Kind = keyof SourceValues;
export type ProgramSource = {
  [K in Kind]: {
    readonly kind: K;
    readonly space?: "local" | "world";
    readonly access?: "host" | "device";
    sample(
      tick: number,
      revision?: string,
    ): { readonly revision: string; readonly value: SourceValues[K] } | undefined;
  };
}[Kind];

export interface Binding {
  readonly kind: Kind;
  readonly name: string;
  readonly path: string;
  readonly alternative?: boolean;
  readonly space?: string;
}

export class Bindings {
  readonly parameters: Set<string>;
  constructor(
    readonly inputs: Binding[] = [],
    parameters: readonly string[] = [],
  ) {
    this.parameters = new Set(parameters);
  }
  forConsumer(path: string) {
    return new Bindings(
      this.inputs.map((input) => ({ ...input, path: path + " -> " + input.path })),
      [...this.parameters],
    );
  }
  resolveHost<T extends { kind: string; space?: string; access?: string }>(
    sources: Readonly<Record<string, T>>,
  ): (T | undefined)[] {
    return this.inputs.map(({ kind, name, path, space, alternative }) => {
      const source = Object.hasOwn(sources, name) ? sources[name] : undefined;
      if (alternative && (!source || source.access === "device")) return undefined;
      if (
        !source ||
        source.kind !== kind ||
        source.access === "device" ||
        (source.space && source.space !== space)
      )
        throw new Error(path + ": source " + name + " requires host " + kind + " " + (space ?? ""));
      return source;
    });
  }
  require<K extends Kind>(
    name: string,
    kind: K,
    path: string,
    space?: string,
    alternative?: boolean,
  ) {
    const index = this.inputs.findIndex((input) => input.name === name);
    if (index < 0)
      this.inputs.push({ name, kind, path, space, ...(alternative && { alternative }) });
    else {
      const previous = this.inputs[index]!;
      if (
        previous.kind !== kind ||
        previous.space !== space ||
        !!previous.alternative !== !!alternative
      )
        throw new Error(path + ": conflicting source " + name);
    }
    const slot = index < 0 ? this.inputs.length - 1 : index;
    return { slot, kind };
  }
}

/** Revision requests survive a scene rebuild. Sample values belong to the individual play. */
export interface ProgramSourceHistory {
  readonly ticks: string[][];
  latest: number;
}
export type SourceRecording =
  | { record: ProgramSourceHistory }
  | { replay: ProgramSourceHistory; record?: ProgramSourceHistory };

export type ProgramParameters = Readonly<Record<string, number | Readonly<Vec3>>>;

export class Samples {
  parametersAt?: (seconds: number) => ProgramParameters;
  readonly values: SourceValues[Kind][] = [];
  readonly revisions = new Map<string, string>();
  private readonly sources: (ProgramSource | undefined)[];
  constructor(
    private readonly bindings: Bindings,
    sources: Readonly<Record<string, ProgramSource>> = {},
    private readonly recording: SourceRecording = { record: { ticks: [], latest: -1 } },
  ) {
    this.sources = bindings.resolveHost(sources);
  }
  get<K extends Kind>({ slot }: { slot: number; kind: K }) {
    return this.values[slot] as SourceValues[K];
  }
  /** UTF-16 payload retained for reproducible tick lookups, excluding container overhead. */
  get revisionBytes() {
    const history = this.recording.record;
    let bytes = 0;
    if (history)
      for (const tick of history.ticks)
        if (tick) for (const revision of tick) bytes += revision.length * 2;
    return bytes;
  }
  read(tick: number) {
    if (!this.sources.length) return;
    const offset = tick % 601;
    const replay = "replay" in this.recording;
    const history = replay ? this.recording.replay : this.recording.record;
    const expected = tick <= history.latest ? history.ticks[offset] : undefined;
    const expired = tick <= history.latest - 601 || (replay && !expected);
    const revisions: string[] = [];
    for (const [index, source] of this.sources.entries()) {
      const { name, path, alternative } = this.bindings.inputs[index]!;
      const revision = expected?.[index];
      const sample =
        expired || (alternative && revision === "plane:alternative")
          ? undefined
          : source?.sample(tick, revision);
      if (!sample?.revision || (revision !== undefined && sample.revision !== revision)) {
        if (alternative) {
          revisions.push("plane:alternative");
          continue;
        }
        if (expired)
          throw new Error(path + ": source history unavailable for " + name + " at tick " + tick);
        throw new Error(
          path + ": missing source " + name + " " + (revision ?? "") + " at tick " + tick,
        );
      }
      this.values[index] = sample.value;
      revisions.push(sample.revision);
    }
    for (const [i, revision] of revisions.entries())
      this.revisions.set(this.bindings.inputs[i]!.name, revision);
    // A replay may inspect a shorter interval than its input recording.
    const record = this.recording.record;
    if (record && (replay || !expected)) {
      record.ticks[offset] = revisions;
      record.latest = Math.max(tick, record.latest);
    }
  }
}
