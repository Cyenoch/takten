# `@takten/atlas`

Type-safe, extensible sprite atlas packer, Bun build plugin, and optional PixiJS v8 adapter.

## Entry points

- `@takten/atlas` — Zero-dependency, ES2018-safe runtime config helpers, distributive schema/frame ID types, and `createAtlasClient` (browser & WeChat Mini Game safe).
- `@takten/atlas/plugin` — Build-time scanner, MaxRects 2D packer, Sharp RGBA compositor with edge/corner extrusion & alpha trimming, integrity-verified content-addressed disk cache, `.d.ts` generator, and `createAtlasPlugin` for `Bun.build`.
- `@takten/atlas/pixi` — Optional PixiJS v8 runtime (`createPixiAtlas`, `drawTextureFrame`) with shared-page load deduplication, cancellation-safe unload barriers, and CDN resolution alignment.

## Quick start

```ts
import { atlasFolder, defineAtlasConfig } from "@takten/atlas";

export const atlasConfig = defineAtlasConfig({
  // 1) Folder shorthand → "synergies/fire", "synergies/crit", ...
  synergies: "assets/synergies",

  // 2) Filtered folder in sequence mode, packed into shared group "fx-anim" → "explosion#0..7"
  explosion: {
    images: atlasFolder("assets/fx/anim", { include: "explosion-*.webp", mode: "sequence" }),
    group: "fx-anim",
    trim: true,
  },

  // 3) Explicit named map → "hud/base", "hud/knob", "hud/dash"
  hud: {
    images: {
      base: "assets/ui/joystick-base.webp",
      knob: "assets/ui/joystick-knob.webp",
      dash: "assets/ui/dash-button.webp",
    },
  },
});
```

## Type safety (static vs folder entries)

- **Explicit arrays & named maps**: `InferAtlasSchema<typeof atlasConfig>` infers exact indices (`0 | 1 | ...`) and member names directly in TypeScript with zero codegen.
- **Folder entries**: TypeScript cannot scan the filesystem during type-checking, so pair folder configs with `generateAtlasTypes(...)` (or `dtsPath` in `createAtlasPlugin`) to emit exact discovered member unions:
  - Normal module mode (`dtsPath: "src/atlas.gen.d.ts"`): exports `AtlasGeneratedSchema` + helper types.
  - Virtual module mode (`typegen: { virtualModule: "virtual:atlas" }`): emits a pure ambient `declare module "virtual:atlas"` file (no top-level `import`/`export`, safe under strict `tsc`).

## Usage

```ts
// Combined ID: "key/name" for named & folder-named, "key#index" for sequences
const frame = atlas.frame("hud/base");
const firstExplosion = atlas.frame("explosion#0");

// Two-argument narrowed lookup (great for dynamic typed IDs)
const knob = atlas.get("hud", "knob");
const peak = atlas.get("explosion", 3);

// Type-guard checks for dynamic strings
if (atlas.has(dynamicId)) {
  const f = atlas.frame(dynamicId);
}

// Full ordered list
const frames = atlas.frames("explosion");
```

## Preview a measured grouping

`planAtlasGroups` in `@takten/atlas/plugin` takes the same build inputs as `packAtlases`, plus a residency budget, sampling policy for each entry and recorded frame IDs. Start a new sequence at each camera, frame or material barrier. Give independently unloaded entries distinct residency names.

```ts
import { planAtlasGroups } from "@takten/atlas/plugin";

const room = { filter: "linear", colorSpace: "srgb", residency: "room" } as const;
const preview = await planAtlasGroups(
  { rootDir: "assets", config: { hero: ["hero.png"], hat: ["hat.png"], hud: ["hud.png"] } },
  {
    residentBytes: 8 * 1024 * 1024,
    entries: { hero: room, hat: room, hud: { ...room, residency: "hud" } },
    sequences: [["hero#0", "hat#0", "hero#0", "hud#0"]],
  },
  replay,
);
```

Supply an optional `replay(packed)` that returns measured `{ draws, uploadBytes }` for the same scene and device. Without it, `measured` is undefined. The planner tries frequently adjacent entries first, preserving existing groups and shared packing settings. It keeps changes that lower page transitions within the RGBA8 budget. `before` and `after` show page dimensions, encoded and resident bytes, transitions and any measurements. `decisions` explains rejected pairs. Review these before saving `preview.config` or publishing the pages and manifest from `preview.packed` together.

The `work-atlas` pixel check replays seven draws after packing and reloading a trimmed sprite with its neighbour. Page transitions fell from six to two and draws from seven to three. Resident bytes rose from 20,944 to 21,664. Three frames including initial uploads cost 42,184 → 42,904 bytes on WebGL2 and 307,396 → 308,116 on WebGPU. All channels matched within one unit with non-central anchors, mirrored frames and linear filtering.
