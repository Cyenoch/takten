import type {
  ClipTrackDoc,
  EffectTrackDoc,
  EventTrackDoc,
  KeyDoc,
  MarkerTrackDoc,
  KeyEase,
  SoundTrackDoc,
  SpriteTrackDoc,
  Timeline,
} from "./clipDoc";
import type { ParameterDocs } from "./condition";
import type { MachineDoc } from "./machineDoc";
import type { SkinDoc } from "./skinDoc";
import type { SkinSetDoc } from "./skinSetDoc";
import type { ModelBindingData } from "./modelData";
import type { LoopMode } from "./time";
import type { TimelineDoc } from "./timeline";

// What games load. `@takten/animation/documents` makes it from the files the tools edit.

export const ANIMATION_DATA_VERSION = 2;

/** How values of several clips are mixed. */
export type Blend = "number" | "angle" | "color" | "discrete";

/**
 * One property track. Values are numbers as the field stores them, except asset paths (`asset` is their kind) and
 * names of a project list (`names`), which are looked up when the clip is loaded.
 */
export interface TrackData {
  readonly blend: Blend;
  readonly asset?: string;
  readonly names?: string;
  /** The value holds names separated by spaces, of the bits that are set. */
  readonly mask?: true;
  readonly ease?: KeyEase;
  readonly shortest?: boolean;
  readonly keys: Timeline<number | string | KeyDoc<number | string>>;
}

export interface ClipData {
  readonly version: typeof ANIMATION_DATA_VERSION;
  readonly kind: "clip";
  readonly model?: ModelBindingData;
  /** Seconds. */
  readonly length?: number;
  readonly loop?: LoopMode;
  readonly fadeFrom?: { readonly [clip: string]: number };
  /** By path, e.g. `arm:Transform2D.x`. */
  readonly tracks?: { readonly [path: string]: TrackData };
  readonly sprites?: { readonly [id: string]: SpriteTrackDoc };
  readonly events?: { readonly [id: string]: EventTrackDoc };
  readonly markers?: { readonly [id: string]: MarkerTrackDoc };
  readonly sounds?: { readonly [id: string]: SoundTrackDoc };
  readonly effects?: { readonly [id: string]: EffectTrackDoc };
  readonly clips?: { readonly [id: string]: ClipTrackDoc };
}

declare const PARAMETERS: unique symbol;

/** A machine with the machines it contains put in place. */
export type MachineData<P extends ParameterDocs = ParameterDocs> = MachineDoc<P> & {
  readonly version: typeof ANIMATION_DATA_VERSION;
  readonly kind: "machine";
  readonly takes?: Readonly<Record<string, ModelBindingData>>;
  readonly references?: Readonly<Record<string, ModelBindingData>>;
  readonly [PARAMETERS]?: P;
};

export type SkinData = SkinDoc & {
  readonly version: typeof ANIMATION_DATA_VERSION;
  readonly kind: "skin";
};

export type SkinSetData = SkinSetDoc & {
  readonly version: typeof ANIMATION_DATA_VERSION;
  readonly kind: "skinSet";
};

export interface TimelineData {
  readonly version: typeof ANIMATION_DATA_VERSION;
  readonly kind: "timeline";
  readonly doc: TimelineDoc;
}

export type AnimationData = ClipData | MachineData | SkinData | SkinSetData | TimelineData;

/** Throws unless `raw` is compiled data of this engine's version and of the kind expected. */
export function checkData<K extends AnimationData["kind"]>(
  raw: unknown,
  file: string,
  kind: K,
): Extract<AnimationData, { readonly kind: K }> {
  const data = raw as Partial<AnimationData> | null;
  if (typeof data !== "object" || data === null || data.version !== ANIMATION_DATA_VERSION) {
    throw new Error(
      `[animation] ${file} is not compiled animation data of version ${ANIMATION_DATA_VERSION} (found version ${String(data?.version)}); build the project again`,
    );
  }
  if (data.kind !== kind) throw new Error(`[animation] ${file} is a ${data.kind}, not a ${kind}`);
  return data as Extract<AnimationData, { readonly kind: K }>;
}
