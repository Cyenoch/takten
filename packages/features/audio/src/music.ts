import type { AppExecutionPhase } from "@takten/core";
import { logger } from "@takten/log";

import type { AudioDevice, MusicTrack, SoundLevels } from "./device";

export interface TimelineMusicContext {
  readonly step: number;
  readonly epoch: number;
  readonly phase: AppExecutionPhase;
}

const log = logger("audio");

export interface MusicSection {
  /** One file, or layers that play in step: name to file, all of the same length. */
  readonly files: string | Readonly<Record<string, string>>;
  /** Default true, or false if there is a `next`. */
  readonly loop?: boolean;
  /** Seconds. The part before it is an intro that plays once. Default 0. */
  readonly loopStart?: number;
  /** Seconds. Default: the end of the file. */
  readonly loopEnd?: number;
  /** The section that follows at the end of this one. */
  readonly next?: string;
}

/** Music in sections that change on the beat. Plain data, so it can come from a JSON file. */
export interface Music {
  /** Beats per minute. The first beat is at the start of each file. */
  readonly bpm: number;
  /** Default 4. */
  readonly beatsPerBar?: number;
  readonly sections: Readonly<Record<string, MusicSection>>;
}

/** When the next section takes over. `end` is the end of the file or of the loop. */
export type MusicCut = "now" | "beat" | "bar" | "end";

export interface MusicStartOptions {
  readonly volume?: number;
  /** Seconds in which the old track fades out while the new one fades in, default 1. */
  readonly crossfade?: number;
}

/** For a single file. */
export interface MusicOptions extends MusicStartOptions {
  /** Default true. */
  readonly loop?: boolean;
  /** Seconds. The part before it is an intro that plays once. Default 0. */
  readonly loopStart?: number;
  /** Seconds. Default: the end of the file. */
  readonly loopEnd?: number;
}

/** For `Music`. */
export interface MusicSectionsOptions extends MusicStartOptions {
  /** Default: the first. */
  readonly section?: string;
  /** Linear gain of layers by name, default 1. */
  readonly layers?: Readonly<Record<string, number>>;
}

export interface MusicSectionChange {
  /** Default `bar`. */
  readonly at?: MusicCut;
  /** Seconds in which the old section fades out while the new one fades in, default 0: a clean cut. */
  readonly fade?: number;
}

/** One `playMusic` call, through all its sections. */
interface Session {
  readonly source: string | Music;
  readonly music: Music;
  readonly options: MusicOptions & MusicSectionsOptions;
  /** With the gain of its files. */
  readonly volume: number;
  readonly crossfade: number;
  readonly layers: Map<string, number>;
  /** The last requested section. */
  section: string;
}

type MusicLedgerEntry =
  | { readonly step: number; readonly source: null }
  | {
      readonly step: number;
      readonly source: string | Music;
      readonly options: MusicOptions & MusicSectionsOptions;
      readonly section: string;
      readonly startedAtStep: number;
    };

interface Playing {
  readonly session: Session;
  readonly section: string;
  readonly track: MusicTrack;
}

/** A section that loads, or waits for its moment. */
interface Change {
  readonly session: Session;
  readonly section: string;
  readonly at: MusicCut;
  readonly fade: number;
  readonly epoch: number;
  readonly settle: { resolve(): void; reject(error: unknown): void };
  track: MusicTrack | undefined;
  /** Seconds into the playing file. */
  target: number | undefined;
  lastPosition: number;
}

export class MusicPlayer {
  private readonly device: AudioDevice;
  private readonly levels: SoundLevels;
  private session: Session | undefined;
  private playing: Playing | undefined;
  private change: Change | undefined;
  /** Settles once the section that was asked for last is heard. */
  private started: Promise<void> = Promise.resolve();
  private stepOf: (() => number) | undefined;
  private timelineOf: (() => TimelineMusicContext) | undefined;
  private readonly ledger: MusicLedgerEntry[] = [];
  private timelinePaused = false;
  private requestGen = 0;
  private resyncGen = 0;

  constructor(
    device: AudioDevice,
    levels: SoundLevels,
    private readonly isEditorPreview: boolean,
  ) {
    this.device = device;
    this.levels = levels;
  }

  /** @internal */
  setStepProvider(stepOf: () => number): void {
    this.stepOf = stepOf;
  }

  /** @internal */
  setTimelineProvider(timelineOf: () => TimelineMusicContext): void {
    this.timelineOf = timelineOf;
    this.stepOf = () => timelineOf().step;
  }

  private currentEpoch(): number {
    return this.timelineOf?.().epoch ?? 0;
  }

  private isNonPlayingPhase(): boolean {
    return this.timelineOf !== undefined && this.timelineOf().phase !== "playing";
  }

  get current(): string | Music | undefined {
    return this.session?.source;
  }

  get section(): string | undefined {
    return typeof this.session?.source === "string" ? undefined : this.session?.section;
  }

  play(
    source: string | Music,
    options: MusicOptions & MusicSectionsOptions,
    recordLedger = true,
  ): Promise<void> {
    if (
      this.session?.source === source &&
      (this.playing?.session === this.session || this.change?.session === this.session)
    ) {
      return this.started;
    }
    this.requestGen++;
    const { volume = 1, crossfade = 1, loop = true, loopStart = 0, loopEnd, layers = {} } = options;
    const music: Music =
      typeof source === "string"
        ? {
            bpm: 60,
            sections: {
              file: { files: source, loop, loopStart, ...(loopEnd !== undefined && { loopEnd }) },
            },
          }
        : checkMusic(source);
    const section = options.section ?? (Object.keys(music.sections)[0] as string);
    sectionOf(music, section);
    for (const layer of Object.keys(layers)) checkLayer(music, layer);
    const session: Session = {
      source,
      music,
      options,
      volume: volume * this.gainOf(music),
      crossfade,
      layers: new Map(Object.entries(layers)),
      section,
    };
    this.session = session;
    if (recordLedger && this.stepOf) {
      this.pushLedger({
        step: this.stepOf(),
        source,
        options,
        section,
        startedAtStep: this.stepOf(),
      });
    }
    return this.request(session, section, "now", crossfade);
  }

  setSection(
    section: string,
    { at = "bar", fade = 0 }: MusicSectionChange,
    recordLedger = true,
  ): Promise<void> {
    const session = this.sections("section");
    sectionOf(session.music, section);
    if (
      session.section === section &&
      (this.playing?.section === section || this.change?.section === section)
    ) {
      return this.started;
    }
    this.requestGen++;
    session.section = section;
    if (recordLedger && this.stepOf) {
      const step = this.stepOf();
      this.pushLedger({
        step,
        source: session.source,
        options: session.options,
        section,
        startedAtStep: step,
      });
    }
    if (this.playing?.session !== session) {
      // Its first section still loads, so there is no beat to wait for.
      return this.request(session, section, "now", session.crossfade);
    }
    if (this.playing.section !== section) return this.request(session, section, at, fade);
    // Back to what is playing, before the change took place.
    this.dropChange();
    this.prepareNext(this.playing);
    return Promise.resolve();
  }

  setLayer(layer: string, volume: number, seconds: number): void {
    const session = this.sections("layer");
    checkLayer(session.music, layer);
    session.layers.set(layer, volume);
    const { playing } = this;
    if (playing?.session !== session) return;
    const file = this.filesOf(session.music, playing.section).findIndex(([name]) => name === layer);
    if (file >= 0) playing.track.setVolume(file, volume * session.volume, seconds);
  }

  stop(fadeSeconds: number): void {
    if (this.stepOf) this.pushLedger({ step: this.stepOf(), source: null });
    this.stopTrack(fadeSeconds);
  }

  private stopTrack(fadeSeconds: number): void {
    this.requestGen++;
    this.resyncGen++;
    this.dropChange();
    this.playing?.track.stop(fadeSeconds, 0);
    this.playing = undefined;
    this.session = undefined;
    this.timelinePaused = this.isNonPlayingPhase();
  }

  /** @internal Pauses current music track in place during `paused_idle` / `stepping_once` / `scrub_resim`. */
  pauseTimeline(): void {
    if (this.timelinePaused) return;
    this.timelinePaused = true;
    this.playing?.track.pause?.();
  }

  /** @internal Re-aligns music section and beat phase from the `(step, source, section, startedAtStep)` ledger on resume. */
  resyncAndResume(step: number, stepDt: number): void {
    const resyncToken = ++this.resyncGen;
    const resyncEpoch = this.currentEpoch();

    let index = this.ledger.length - 1;
    while (index >= 0 && this.ledger[index]!.step > step) index--;
    const targetEntry = this.ledger[index];
    if (!targetEntry || targetEntry.source === null) {
      if (this.ledger.length > 0) {
        this.stopTrack(0);
      } else if (!this.isNonPlayingPhase() && this.timelinePaused) {
        this.timelinePaused = false;
        this.playing?.track.resume?.();
      }
      return;
    }

    const applyPhase = (expectedGen: number) => {
      if (
        this.resyncGen !== resyncToken ||
        this.requestGen !== expectedGen ||
        this.currentEpoch() !== resyncEpoch
      ) {
        return;
      }
      const playing = this.playing;
      if (
        !playing ||
        playing.session.source !== targetEntry.source ||
        playing.section !== targetEntry.section
      ) {
        return;
      }
      const elapsed = Math.max(0, (step - targetEntry.startedAtStep) * stepDt);
      const sec = sectionOf(playing.session.music, playing.section);
      const loopStart = sec.loopStart ?? 0;
      const isLoop = sec.loop ?? sec.next === undefined;
      const end =
        sec.loopEnd ??
        (Number.isFinite(playing.track.duration) ? playing.track.duration : undefined);
      const loopLen = end !== undefined ? end - loopStart : undefined;
      const seekSec =
        isLoop && loopLen !== undefined && loopLen > 0 && elapsed >= loopStart
          ? loopStart + ((elapsed - loopStart) % loopLen)
          : elapsed;
      playing.track.seek?.(seekSec);
      if (this.isNonPlayingPhase() || this.timelinePaused) {
        if (this.isNonPlayingPhase()) {
          this.timelinePaused = true;
          playing.track.pause?.();
          return;
        }
        this.timelinePaused = false;
        playing.track.resume?.();
      }
    };

    const needsReload =
      this.session?.source !== targetEntry.source ||
      (this.playing?.session !== this.session && this.change?.session !== this.session);
    if (needsReload) {
      if (!this.isNonPlayingPhase()) this.timelinePaused = false;
      const started = this.play(
        targetEntry.source,
        { ...targetEntry.options, section: targetEntry.section, crossfade: 0 },
        false,
      );
      const expectedGen = this.requestGen;
      void started.then(
        () => applyPhase(expectedGen),
        () => {},
      );
      return;
    }
    if (this.playing?.session !== this.session || this.playing?.section !== targetEntry.section) {
      if (!this.isNonPlayingPhase()) this.timelinePaused = false;
      // A single file may still be decoding when playback resumes.
      const started =
        typeof targetEntry.source === "string"
          ? this.started
          : this.setSection(targetEntry.section, { at: "now", fade: 0 }, false);
      const expectedGen = this.requestGen;
      void started.then(
        () => applyPhase(expectedGen),
        () => {},
      );
      return;
    }
    applyPhase(this.requestGen);
  }

  private pushLedger(entry: MusicLedgerEntry): void {
    while ((this.ledger.at(-1)?.step ?? -1) >= entry.step) this.ledger.pop();
    this.ledger.push(entry);
    if (this.ledger.length > 256) this.ledger.shift();
  }

  /** Every frame. Hands over shortly before the beat, because a frame may be late. */
  update(): void {
    const { change, playing } = this;
    if (!change?.track || !playing) return;
    const { position, duration } = playing.track;
    const { music } = playing.session;
    change.target ??= nextCut(music, playing.section, change.at, position, duration);
    const wrapped = position < change.lastPosition;
    change.lastPosition = position;
    if (wrapped) this.commit(change, 0);
    else if (position >= change.target - this.device.musicLookahead) {
      this.commit(change, Math.max(0, change.target - position));
    }
  }

  private request(session: Session, section: string, at: MusicCut, fade: number): Promise<void> {
    // A paused startup records its score above. The first live frame opens it at the resumed step.
    if (
      this.isEditorPreview ||
      (this.timelinePaused && this.isNonPlayingPhase() && !this.playing && !this.change)
    )
      return Promise.resolve();
    const started = this.open(session, section, at, fade);
    this.started = started;
    return started;
  }

  private open(session: Session, section: string, at: MusicCut, fade: number): Promise<void> {
    this.dropChange();
    return new Promise((resolve, reject) => {
      const change: Change = {
        session,
        section,
        at,
        fade,
        epoch: this.currentEpoch(),
        settle: { resolve, reject },
        track: undefined,
        target: undefined,
        lastPosition: 0,
      };
      this.change = change;
      const paths = this.filesOf(session.music, section).map(([, path]) => path);
      this.device.openMusic(paths).then(
        (track) => {
          if (this.change !== change) {
            track.stop(0, 0);
            resolve();
            return;
          }
          if (this.currentEpoch() !== change.epoch) {
            track.stop(0, 0);
            this.failed(change);
            resolve();
            return;
          }
          change.track = track;
          if (at === "now" || !this.playing) this.commit(change, 0);
        },
        (error: unknown) => {
          if (this.change === change) {
            this.failed(change);
            reject(error);
          } else {
            resolve();
          }
        },
      );
    });
  }

  /** What plays goes on, and what failed can be requested again. */
  private failed({ session }: Change): void {
    this.change = undefined;
    const { playing } = this;
    if (playing?.session !== session) {
      this.session = undefined;
      return;
    }
    const wasNext = session.section === playing.section;
    session.section = playing.section;
    if (!wasNext) this.prepareNext(playing);
  }

  private commit(change: Change, delay: number): void {
    const { session, section, track, fade, settle } = change;
    if (!track) return;
    this.change = undefined;
    this.playing?.track.stop(fade, delay);
    const playing: Playing = { session, section, track };
    this.playing = playing;
    session.section = section;
    const { loop, loopStart = 0, loopEnd, next } = sectionOf(session.music, section);
    track.start({
      delay,
      volumes: this.filesOf(session.music, section).map(
        ([layer]) => session.volume * (session.layers.get(layer) ?? 1),
      ),
      fadeIn: fade,
      loop: loop ?? next === undefined,
      loopStart,
      loopEnd,
      onEnded: () => {
        if (this.playing !== playing) return;
        this.playing = undefined;
        if (this.change?.track) this.commit(this.change, 0);
        else if (!this.change) this.session = undefined;
      },
    });
    if (this.timelinePaused || this.isNonPlayingPhase()) {
      this.timelinePaused = true;
      track.pause?.();
    }
    settle.resolve();
    this.prepareNext(playing);
  }

  private prepareNext({ session, section }: Playing): void {
    const { next } = sectionOf(session.music, section);
    if (next === undefined) return;
    this.open(session, next, "end", 0).catch((error: unknown) => {
      log.error("cannot play the next section {section}", { section: next, error });
    });
  }

  private dropChange(): void {
    const { change } = this;
    this.change = undefined;
    // One that still loads is released and settled once it is there.
    if (!change?.track) return;
    change.track.stop(0, 0);
    change.settle.resolve();
  }

  /** One for all its files, or layers and sections would lose their balance: the gain of the loudest. */
  private gainOf({ sections }: Music): number {
    const gains = Object.values(sections)
      .flatMap(({ files }) => (typeof files === "string" ? [files] : Object.values(files)))
      .flatMap((path) => this.levels[path]?.gain ?? []);
    return gains.length > 0 ? Math.min(...gains) : 1;
  }

  /** The files that play, by layer. */
  private filesOf(music: Music, section: string): readonly (readonly [string, string])[] {
    const { files } = sectionOf(music, section);
    if (typeof files === "string") return [["", files]];
    const layers = Object.entries(files);
    return this.device.supports("musicLayers") ? layers : layers.slice(0, 1);
  }

  private sections(what: string): Session {
    const { session } = this;
    if (!session || typeof session.source === "string") {
      throw new Error(
        `[audio] no music with sections was requested, so it has no ${what} to change`,
      );
    }
    return session;
  }
}

/** Seconds into the file at which the next section takes over. */
function nextCut(
  music: Music,
  section: string,
  at: MusicCut,
  position: number,
  duration: number,
): number {
  const { loop, loopEnd, next } = sectionOf(music, section);
  const end = (loop ?? next === undefined) ? (loopEnd ?? duration) : duration;
  if (at === "end") return end;
  const beat = 60 / music.bpm;
  const unit = at === "bar" ? beat * (music.beatsPerBar ?? 4) : beat;
  return Math.min((Math.floor(position / unit) + 1) * unit, end);
}

function sectionOf(music: Music, name: string): MusicSection {
  const section = music.sections[name];
  if (section) return section;
  const known = Object.keys(music.sections).join(", ");
  throw new Error(`[audio] the music has no section "${name}"; it has: ${known}`);
}

function checkMusic(music: Music): Music {
  const { bpm, beatsPerBar = 4, sections } = music;
  if (!(bpm > 0 && beatsPerBar > 0)) {
    throw new Error(`[audio] music needs a tempo, got bpm ${bpm} and ${beatsPerBar} beats per bar`);
  }
  if (Object.keys(sections).length === 0) throw new Error("[audio] the music has no sections");
  for (const [name, { files, next }] of Object.entries(sections)) {
    if (next !== undefined) sectionOf(music, next);
    if (Object.keys(files).length === 0) throw new Error(`[audio] section "${name}" has no files`);
  }
  return music;
}

function checkLayer(music: Music, layer: string): void {
  const layers = Object.values(music.sections).flatMap(({ files }) =>
    typeof files === "string" ? [] : Object.keys(files),
  );
  if (layers.includes(layer)) return;
  const known = [...new Set(layers)].join(", ");
  throw new Error(`[audio] the music has no layer "${layer}"; it has: ${known}`);
}
