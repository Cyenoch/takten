import type { BusId } from "./buses";

export interface DuckOptions {
  /** Linear gain while something plays, default 0.3. */
  readonly volume?: number;
  /** Seconds to go down, default 0.1. */
  readonly attack?: number;
  /** Seconds to come back, default 0.5. */
  readonly release?: number;
}

export interface SnapshotBus {
  /** Factor for the volume of the bus, default 1. */
  readonly volume?: number;
  /** Hz; what lies above is cut off. A host without a low-pass leaves it out. */
  readonly lowpass?: number;
}

/** @internal */
export type SnapshotBuses = ReadonlyMap<BusId, SnapshotBus>;

interface Duck {
  readonly bus: BusId;
  readonly by: BusId;
  readonly options: Required<DuckOptions>;
  active: boolean;
}

interface Fader {
  from: number;
  target: number;
  start: number;
  end: number;
}

function currentGain({ from, target, start, end }: Fader, now: number): number {
  if (now >= end) return target;
  return from + (target - from) * ((now - start) / (end - start));
}

/**
 * Volume, mute, solo, ducking and snapshots, combined into one gain per bus. Computed here rather than in an audio graph, so that
 * they also work on music that the host streams past the graph.
 */
export class BusGains {
  private readonly parents: readonly BusId[];
  private readonly send: (bus: BusId, gain: number, seconds: number) => void;
  private readonly volumes: number[];
  private readonly mutes: boolean[];
  private readonly solos: boolean[];
  private readonly faders: Fader[];
  private ducks: Duck[] = [];
  private readonly snapshots = new Set<SnapshotBuses>();

  constructor(
    parents: readonly BusId[],
    private readonly now: () => number,
    send: (bus: BusId, gain: number, seconds: number) => void,
  ) {
    this.parents = parents;
    this.send = send;
    this.volumes = parents.map(() => 1);
    this.mutes = parents.map(() => false);
    this.solos = parents.map(() => false);
    this.faders = parents.map(() => ({ from: 1, target: 1, start: 0, end: 0 }));
  }

  check(bus: BusId): void {
    if (bus < this.parents.length) return;
    throw new Error(
      `[audio] no bus has id ${bus}; pass the result of defineBuses() to audioPlugin({ buses })`,
    );
  }

  setVolume(bus: BusId, volume: number): void {
    this.check(bus);
    this.volumes[bus] = volume;
    this.apply(0);
  }

  volume(bus: BusId): number {
    this.check(bus);
    return this.volumes[bus] as number;
  }

  setMuted(bus: BusId, muted: boolean): void {
    this.check(bus);
    this.mutes[bus] = muted;
    this.apply(0);
  }

  muted(bus: BusId): boolean {
    this.check(bus);
    return this.mutes[bus] as boolean;
  }

  setSolo(bus: BusId, solo: boolean): void {
    this.check(bus);
    this.solos[bus] = solo;
    this.apply(0);
  }

  solo(bus: BusId): boolean {
    this.check(bus);
    return this.solos[bus] as boolean;
  }

  setDucking(bus: BusId, by: BusId, options: DuckOptions | null): void {
    this.check(bus);
    this.check(by);
    if (this.feeds(by, bus)) {
      throw new Error(`[audio] bus ${by} feeds bus ${bus}, so ducking would turn down both`);
    }
    const old = this.ducks.find((d) => d.bus === bus && d.by === by);
    this.ducks = this.ducks.filter((d) => d !== old);
    if (options) {
      const { volume = 0.3, attack = 0.1, release = 0.5 } = options;
      const active = old?.active ?? false;
      this.ducks.push({ bus, by, options: { volume, attack, release }, active });
    }
    this.apply(options?.release ?? old?.options.release ?? 0);
  }

  enter(snapshot: SnapshotBuses, seconds: number): void {
    this.snapshots.add(snapshot);
    this.apply(seconds);
  }

  leave(snapshot: SnapshotBuses, seconds: number): void {
    this.snapshots.delete(snapshot);
    this.apply(seconds);
  }

  /** The lowest low-pass that the snapshots ask for, in Hz. */
  lowpass(bus: BusId): number {
    return Math.min(...[...this.snapshots].map((s) => s.get(bus)?.lowpass ?? Infinity));
  }

  /** `playing` holds the buses that voices play on; called every frame. */
  updateDucking(playing: ReadonlySet<BusId>): void {
    for (const duck of this.ducks) {
      const active = [...playing].some((bus) => this.feeds(bus, duck.by));
      if (active === duck.active) continue;
      duck.active = active;
      this.apply(active ? duck.options.attack : duck.options.release);
    }
  }

  /** True if what plays on `bus` goes through `ancestor`, also if they are the same. */
  private feeds(bus: BusId, ancestor: BusId): boolean {
    let at = bus;
    while (at > ancestor) at = this.parents[at] as BusId;
    return at === ancestor;
  }

  effective(bus: BusId): number {
    this.check(bus);
    const now = this.now();
    let gain = currentGain(this.faders[bus]!, now);
    while (bus !== 0) {
      bus = this.parents[bus]!;
      gain *= currentGain(this.faders[bus]!, now);
    }
    return gain;
  }

  private gainOf(bus: BusId): number {
    let gain = this.volumes[bus] as number;
    for (const duck of this.ducks) {
      if (duck.bus === bus && duck.active) gain *= duck.options.volume;
    }
    for (const snapshot of this.snapshots) gain *= snapshot.get(bus)?.volume ?? 1;
    return gain;
  }

  private apply(seconds: number): void {
    const now = this.now();
    const soloed = this.solos.flatMap((solo, id) => (solo ? [id as BusId] : []));
    for (let bus = 0 as BusId; bus < this.parents.length; bus++) {
      const silent =
        this.mutes[bus] ||
        this.volumes[bus] === 0 ||
        (soloed.length > 0 && !soloed.some((s) => this.feeds(bus, s) || this.feeds(s, bus)));
      const gain = silent ? 0 : this.gainOf(bus);
      const fader = this.faders[bus]!;
      // A user mute takes effect immediately even during a fade to the same target.
      if (gain === fader.target && !(silent && now < fader.end)) continue;
      fader.from = currentGain(fader, now);
      fader.target = gain;
      fader.start = now;
      fader.end = now + seconds;
      this.send(bus, gain, seconds);
    }
  }
}
