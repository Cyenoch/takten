import {
  bool,
  defineComponent,
  eid,
  enumField,
  Read,
  f32,
  fixedArray,
  i32,
  isNullEntity,
  u32,
  u8,
  type AnyComponentDef,
  type AnyDataComponentDef,
  type ComponentSchema,
  type ComponentSnapshot,
  type EntityId,
  type World,
} from "@takten/ecs";

import { ChildOf } from "@takten/transform";
import { MAX_SHADER_PARAMS } from "./material";
import { qualityLevel, type QualityTier } from "./quality";

/** They sit on cameras, which are few. */
const FEW = { storage: "sparse", capacity: 16 } as const;

/** Effects of a camera run in ascending `order`; ties keep the order of `POST_EFFECTS`. */
const common = (order: number, minQuality = 0) => ({
  enabled: bool(true),
  order: i32(order),
  /** A `Quality`: below it the effect is skipped. */
  minQuality: u8(minQuality),
});

/** Draws the camera's picture in blocks. */
export const Pixelate = defineComponent(
  "Pixelate",
  { ...common(0), /** Logical pixels. */ size: f32(4) },
  FEW,
);

/** Splits the colours towards the edges of the picture. */
export const ChromaticAberration = defineComponent(
  "ChromaticAberration",
  { ...common(10), /** Logical pixels between red and blue in the corners. */ offset: f32(3) },
  FEW,
);

/** Bright parts of the picture glow. */
export const Bloom = defineComponent(
  "Bloom",
  {
    ...common(20),
    /** Brightness where the glow starts. Above 1 only lights and additive effects get there. */
    threshold: f32(0.8),
    /** Alternate spatial threshold in [0, 1) when highlights clip. -1 skips the effect. */
    ldrThreshold: f32(-1),
    /** Fail preparation on a spatial profile that cannot retain highlights. */
    requireHdr: bool(false),
    /** Width of the soft transition around the threshold. */
    knee: f32(0.2),
    intensity: f32(1.2),
    /** 0 keeps the glow close, 1 spreads it as wide as the quality tier allows. */
    spread: f32(0.6),
    tint: u32(0xffffff),
  },
  FEW,
);

/** Curves from the most to the least of the picture's own contrast and colour. */
export const Tonemap = {
  None: 0,
  /** Soft: colours stay as they are, highlights get flat. */
  Reinhard: 1,
  /** Strong contrast, colours shift where it is bright. */
  Aces: 2,
  /** Between the two, with soft shadows. */
  Filmic: 3,
  /** Bright colours turn white as on film, without changing into others. */
  AgX: 4,
} as const;

export const ColorAdjust = defineComponent(
  "ColorAdjust",
  {
    ...common(30),
    /** Stops: +1 doubles the light. */
    exposure: f32(0),
    contrast: f32(1),
    saturation: f32(1),
    /** Multiplied with the picture. */
    tint: u32(0xffffff),
    /** A `Tonemap`: brings brightness above 1 back into range instead of clipping it. */
    tonemap: u8(Tonemap.None),
    /** Texture handle of a colour table: n slices of n x n pixels side by side (256 x 16, 1024 x 32). */
    lut: u32(0),
    lutStrength: f32(1),
  },
  FEW,
);

export const Vignette = defineComponent(
  "Vignette",
  {
    ...common(40),
    strength: f32(0.4),
    /** Where it starts: 0 is the centre, 1 the corners. */
    radius: f32(0.5),
    color: u32(0x000000),
  },
  FEW,
);

/** Curved glass, scan lines and a shadow mask. */
export const Crt = defineComponent(
  "Crt",
  {
    ...common(50),
    curvature: f32(0.08),
    scanlines: f32(0.25),
    /** Logical pixels per scan line. */
    lineSize: f32(3),
    mask: f32(0.15),
  },
  FEW,
);

/** A custom full-screen shader, see `ShaderDef`. */
export const PostShader = defineComponent(
  "PostShader",
  {
    ...common(60),
    /** A camera ancestor in this World. Leave empty on the camera itself. */
    camera: eid(),
    /** Scene programs run before Bloom. Display programs run after tone mapping. */
    stage: enumField(["scene", "display"], "display"),
    /** Fraction of the spatial view dimensions rendered by this program. */
    scale: f32(1),
    shader: u32(0),
    map: u32(0),
    params: fixedArray(f32(0), MAX_SHADER_PARAMS),
  },
  FEW,
);

export const POST_EFFECTS = {
  pixelate: Pixelate,
  aberration: ChromaticAberration,
  bloom: Bloom,
  color: ColorAdjust,
  vignette: Vignette,
  crt: Crt,
  shader: PostShader,
} as const satisfies Record<string, AnyComponentDef>;

type Effects = typeof POST_EFFECTS;
export type PostKind = keyof Effects;

type Settings<S extends ComponentSchema> = ComponentSnapshot<S>;

/** One effect of a chain with the values of its component. */
export type PostPass<K extends PostKind = PostKind> = {
  readonly [P in K]: { readonly kind: P; readonly owner?: EntityId } & Readonly<
    Settings<Effects[P]["schema"]>
  >;
}[K];

export interface MutablePostStage {
  reader: PostStage["reader"];
  readonly colors: PostPass<ColorKind>[];
}

export function hasColorAdjustment(pass: PostPass<"color">): boolean {
  return (
    pass.exposure !== 0 ||
    pass.contrast !== 1 ||
    pass.saturation !== 1 ||
    pass.tint !== 0xffffff ||
    pass.tonemap !== Tonemap.None
  );
}

/** Spatial Bloom, exposure and tone mapping already ran on the linear scene. */
export function isSpatialDisplayPass(pass: PostPass): boolean {
  if (pass.kind === "bloom" || (pass.kind === "shader" && pass.stage === "scene")) return false;
  if (pass.kind !== "color") return true;
  return (
    pass.contrast !== 1 ||
    pass.saturation !== 1 ||
    pass.tint !== 0xffffff ||
    (pass.lut !== 0 && pass.lutStrength > 0)
  );
}

/** True when the settings leave the picture unchanged. */
export function isIdle(pass: PostPass): boolean {
  switch (pass.kind) {
    case "pixelate":
      return pass.size <= 1;
    case "aberration":
      return pass.offset === 0;
    case "bloom":
      return pass.intensity <= 0;
    case "color":
      return !hasColorAdjustment(pass) && (pass.lut === 0 || pass.lutStrength <= 0);
    case "vignette":
      return pass.strength === 0 || pass.radius >= 1;
    case "crt":
      return pass.curvature === 0 && pass.scanlines === 0 && pass.mask === 0;
    case "shader":
      return pass.shader === 0;
  }
}

const KINDS = Object.keys(POST_EFFECTS) as PostKind[];

const postEntries = (world: World) => world.query(Read(PostShader));
const entriesByWorld = new WeakMap<World, ReturnType<typeof postEntries>>();

/** A camera can own several independent instances of the same shader. */
function appendShaders(
  world: World,
  camera: EntityId,
  passes: PostPass[],
  level?: number,
  pool?: PostPassScratchPool,
) {
  if (!world.componentCount(PostShader)) return;
  let entries = entriesByWorld.get(world);
  if (!entries) entriesByWorld.set(world, (entries = postEntries(world)));
  const [entry] = entries.cursors;
  let next = 0;
  for (let i = 0, count = entries.count(); i < count; i++) {
    const owner = entries.seek(i);
    if (isNullEntity(entry.camera)) {
      if (owner !== camera) continue;
    } else {
      if (entry.camera !== camera) continue;
      let ancestor = world.getTarget(owner, ChildOf);
      while (!isNullEntity(ancestor) && ancestor !== camera)
        ancestor = world.getTarget(ancestor, ChildOf);
      if (ancestor !== camera)
        throw new Error(
          `[render] PostShader.camera on ${owner}: ${camera} must be an ancestor in the same World`,
        );
    }
    if (level !== undefined && (!entry.enabled || entry.minQuality > level || !entry.shader))
      continue;
    if (!(entry.scale > 0 && entry.scale <= 1))
      throw new Error("[render] PostShader.scale on " + owner + " must be in (0, 1]");
    if (!pool) {
      passes.push({ kind: "shader", owner, ...world.get(owner, PostShader) });
      continue;
    }
    const slots = (pool.shaders ??= []);
    const slot = (slots[next] ??= {});
    next++;
    slot.kind = "shader";
    slot.owner = owner;
    slot.stage = entry.stage;
    slot.scale = entry.scale;
    slot.camera = entry.camera;
    slot.order = entry.order;
    slot.minQuality = entry.minQuality;
    slot.enabled = entry.enabled;
    slot.shader = entry.shader;
    slot.map = entry.map;
    const params = (slot.params ??= new Float32Array(MAX_SHADER_PARAMS)) as Float32Array;
    for (let j = 0; j < params.length; j++) params[j] = entry.params.get(j);
    passes.push(slot as PostPass<"shader">);
  }
}

function comparePost(a: PostPass, b: PostPass) {
  return a.order - b.order || (a.owner ?? 0) - (b.owner ?? 0);
}

/** The effects of a camera that do something on this tier, in the order they run. */
export function postChain(world: World, camera: EntityId, tier: QualityTier): PostPass[] {
  const level = qualityLevel(tier);
  return postEffects(world, camera).filter(
    (pass) => pass.enabled && level >= pass.minQuality && !isIdle(pass),
  );
}

/** All effects that a camera has, also those that do not show now, in their order. */
export function postEffects(world: World, camera: EntityId): PostPass[] {
  if (isNullEntity(camera)) return [];
  const passes = KINDS.flatMap((kind) => {
    const def = POST_EFFECTS[kind];
    if (kind === "shader" || !world.has(camera, def)) return [];
    return [{ kind, ...world.get<ComponentSchema>(camera, def) } as unknown as PostPass];
  });
  appendShaders(world, camera, passes);
  return passes.sort(comparePost);
}

/** Effects that only change the colour of a pixel they already have. */
export type ColorKind = "color" | "vignette";

/** One full-screen draw: at most one effect that reads the picture, then any number that only change colours. */
export interface PostStage {
  readonly reader: PostPass<Exclude<PostKind, ColorKind>> | undefined;
  readonly colors: readonly PostPass<ColorKind>[];
}

/** Full-screen draws are what costs time on phones, so colour effects join the draw before them. */
export function planPost(passes: readonly PostPass[]): PostStage[] {
  const stages: { reader: PostStage["reader"]; colors: PostPass<ColorKind>[] }[] = [];
  for (const pass of passes) {
    if (pass.kind === "color" || pass.kind === "vignette") {
      let last = stages.at(-1);
      if (!last) stages.push((last = { reader: undefined, colors: [] }));
      last.colors.push(pass);
    } else {
      stages.push({ reader: pass, colors: [] });
    }
  }
  return stages;
}

/** Caller-owned per-kind scratch slots avoiding module-global mutable state and cross-kind field leaks. */
export type PostPassScratchPool = Partial<
  Record<Exclude<PostKind, "shader">, Record<string, unknown>>
> & {
  shaders?: Record<string, unknown>[];
};

/**
 * Zero-allocation variant of `planPost(postChain(world, camera, tier))` for hot frame loops.
 * Populates `outStages` (reusing `MutablePostStage` objects inside `stagePool`) using `world.read`.
 * A spatial camera consumes scene operations from `passScratch` and only display effects from `outStages`.
 */
export function planPostInto(
  world: World,
  camera: EntityId,
  tier: QualityTier,
  stagePool: MutablePostStage[],
  outStages: PostStage[],
  passScratch: PostPass[] = [],
  passPool: PostPassScratchPool = {},
  spatial = false,
): void {
  outStages.length = 0;
  passScratch.length = 0;
  if (isNullEntity(camera)) return;
  const level = qualityLevel(tier);
  for (let i = 0; i < KINDS.length; i++) {
    const kind = KINDS[i]!;
    const def = POST_EFFECTS[kind];
    if (kind === "shader" || !world.has(camera, def)) continue;
    const slot = passPool[kind] ?? (passPool[kind] = {});
    world.read(camera, def as AnyDataComponentDef<ComponentSchema>, (cursor) => {
      const enabled = Boolean(cursor.enabled);
      const minQuality = cursor.minQuality as number;
      if (!enabled || level < minQuality) return;
      slot["kind"] = kind;
      slot["enabled"] = enabled;
      slot["order"] = cursor.order as number;
      slot["minQuality"] = minQuality;
      switch (kind) {
        case "pixelate":
          slot["size"] = cursor.size as number;
          break;
        case "aberration":
          slot["offset"] = cursor.offset as number;
          break;
        case "bloom":
          slot["threshold"] = cursor.threshold as number;
          slot["ldrThreshold"] = cursor.ldrThreshold as number;
          slot["requireHdr"] = cursor.requireHdr as boolean;
          slot["knee"] = cursor.knee as number;
          slot["intensity"] = cursor.intensity as number;
          slot["spread"] = cursor.spread as number;
          slot["tint"] = cursor.tint as number;
          break;
        case "color":
          slot["exposure"] = cursor.exposure as number;
          slot["contrast"] = cursor.contrast as number;
          slot["saturation"] = cursor.saturation as number;
          slot["tint"] = cursor.tint as number;
          slot["tonemap"] = cursor.tonemap as number;
          slot["lut"] = cursor.lut as number;
          slot["lutStrength"] = cursor.lutStrength as number;
          break;
        case "vignette":
          slot["strength"] = cursor.strength as number;
          slot["radius"] = cursor.radius as number;
          slot["color"] = cursor.color as number;
          break;
        case "crt":
          slot["curvature"] = cursor.curvature as number;
          slot["scanlines"] = cursor.scanlines as number;
          slot["lineSize"] = cursor.lineSize as number;
          slot["mask"] = cursor.mask as number;
          break;
      }
      if (!isIdle(slot as unknown as PostPass)) {
        passScratch.push(slot as unknown as PostPass);
      }
    });
  }
  appendShaders(world, camera, passScratch, level, passPool);
  if (passScratch.length === 0) return;
  passScratch.sort(comparePost);
  let stageCount = 0;
  for (let i = 0; i < passScratch.length; i++) {
    const pass = passScratch[i]!;
    if (spatial && !isSpatialDisplayPass(pass)) continue;
    if (pass.kind === "color" || pass.kind === "vignette") {
      let last = stageCount > 0 ? stagePool[stageCount - 1] : undefined;
      if (!last) {
        last = stagePool[stageCount] ?? (stagePool[stageCount] = { reader: undefined, colors: [] });
        last.reader = undefined;
        last.colors.length = 0;
        outStages.push(last);
        stageCount++;
      }
      last.colors.push(pass);
    } else {
      const stage =
        stagePool[stageCount] ?? (stagePool[stageCount] = { reader: undefined, colors: [] });
      stage.reader = pass;
      stage.colors.length = 0;
      outStages.push(stage);
      stageCount++;
    }
  }
}
