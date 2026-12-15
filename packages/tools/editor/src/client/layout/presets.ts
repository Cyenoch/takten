import type { Group, Layout, Region } from "./model";

const group = (panels: readonly string[], share = 1): Group => ({
  panels,
  share,
});

const region = (mode: Region["mode"], size: number, ...groups: readonly Group[]): Region => ({
  mode,
  size,
  groups,
});

const entities = group(["entities"]);
const components = group(["components"]);
const below = ["problems", "console", "performance", "history", "tilemap", "wfc", "animation"];

/** Only what differs from where panels want to be is written here; `complete` adds the others. Panels may be missing. */
export const PRESETS = {
  default: {
    regions: {
      left: region("open", 256, entities),
      right: region("open", 288, components),
      bottom: region("auto", 260, group(below)),
    },
    closed: [],
    pinned: [],
  },
  level: {
    regions: {
      left: region("open", 256, entities, group(["assets"])),
      right: region("open", 288, components),
      bottom: region("open", 260, group(below)),
    },
    closed: [],
    pinned: ["tilemap"],
  },
  animation: {
    regions: {
      left: region("open", 256, entities),
      right: region("open", 288, components),
      // Also in a low window: the rows of a clip are what it is for.
      bottom: { ...region("open", 320, group(below)), sized: true },
    },
    closed: [],
    pinned: ["animation"],
  },
  debug: {
    regions: {
      left: region("edge", 256, entities),
      right: region("open", 288, components),
      bottom: region("open", 260, group(below.slice(0, 2)), group(below.slice(2), 1.3)),
    },
    closed: [],
    pinned: ["console", "performance"],
  },
  small: {
    regions: {
      left: region("edge", 240, entities),
      right: region("edge", 288, components),
      bottom: region("edge", 260, group(below)),
    },
    closed: [],
    pinned: [],
  },
} as const satisfies Readonly<Record<string, Layout>>;

export type PresetName = keyof typeof PRESETS;

export const PRESET_NAMES = Object.keys(PRESETS) as readonly PresetName[];
