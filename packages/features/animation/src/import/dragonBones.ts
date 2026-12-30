import { createDeformationBaker } from "./dragonBonesDeform";
import { readDragonBonesAtlas, type DragonBonesAtlas } from "./dragonBonesAtlas";
import { markerTracks } from "./sequence";
import { detCos, detHypot, hashString, mat2d, type Mat2d } from "@takten/math";
import { blendModes, type BlendName } from "@takten/render";
import { authoring as renderAuthoring } from "@takten/render/authoring";
import {
  ComponentRegistry,
  isObject,
  normalizeDocument,
  stringifyCanonical,
  type JsonObject,
  type SourceDocument,
} from "@takten/scene";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { inheritedMatrix, type Inheritance } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";

import { authoring } from "../authoring";
import { serializeClip, type ClipDoc, type TrackDoc } from "../clipDoc";
import { MAX_VERTEX_BONES } from "../skinData";
import { serializeSkin, type SkinDoc } from "../skinDoc";
import { serializeSkinSet, type SkinSetDoc, type SkinSetPartDoc } from "../skinSetDoc";
import {
  isOn,
  type RawAction,
  type RawActions,
  type RawAnimation,
  type RawArmature,
  type RawBone,
  type RawColor,
  type RawDisplay,
  type RawFile,
  type RawFrame,
  type RawTransform,
  type RawTimeline,
  type RawSlot,
  type RawIk,
} from "./dragonBonesFormat";
import {
  nearestAngle,
  numberTrack,
  round,
  seen,
  switchTrack,
  timed,
  type FrameTimes,
} from "./dragonBonesKeys";

export interface DragonBonesImportOptions {
  /** Text of the `*_ske.json` file, exported as JSON of version 5.5. */
  readonly text: string;
  /** Text of a DragonBones texture atlas JSON. Its image path is relative to folder. */
  readonly atlas?: string;
  /** Explicitly bake deform tracks into native skin keys at this fixed sample rate. */
  readonly bakeDeformationHz?: number;
  /** Local cue tracks keyed by source armature and animation names. */
  readonly cues?: readonly {
    readonly armature: string;
    readonly animation: string;
    readonly markers: NonNullable<ClipDoc["markers"]>;
    readonly sounds?: ClipDoc["sounds"];
  }[];
  /** Folder for the documents, e.g. `heroes/knight`. */
  readonly folder: string;
  /** The path the game uses for an image, given its name in DragonBones. Default: `<folder>/<name>.png`. */
  readonly texture?: (name: string) => string;
  /** Render layer of everything that is drawn; default: the first one. */
  readonly layer?: string;
}

/** What could not be converted, or became something else. Show these to whoever runs the import. */
export interface ImportIssue {
  /** Armature, and what in it. */
  readonly where: string;
  readonly message: string;
}

export interface DragonBonesImportResult {
  /** Text of every prefab, clip, skin and skin set by path, ready to be written. */
  readonly documents: Readonly<Record<string, string>>;
  readonly issues: readonly ImportIssue[];
}

const DEG = Math.PI / 180;

type Json = Record<string, unknown>;
type Fail = (what: string, message: string) => void;

/**
 * Turns the armatures of a DragonBones file into prefabs with bones, sprites, meshes and inverse kinematics, and their
 * animations into clips. Throws if the file is not a DragonBones 5.5 one.
 */
export function importDragonBones(options: DragonBonesImportOptions): DragonBonesImportResult {
  const source: unknown = JSON.parse(options.text);
  if (!isObject(source)) throw new Error("[animation] expected a DragonBones JSON object");
  const raw = source as RawFile;
  const version = raw.compatibleVersion ?? raw.version ?? "";
  if (!Array.isArray(raw.armature) || !/^5\.[56](?:\.\d+)?$/.test(version)) {
    const skeleton = source["skeleton"];
    if (isObject(skeleton) && typeof skeleton["spine"] === "string") {
      throw new Error(
        `[animation] Spine ${skeleton["spine"]} JSON requires a separate runtime. ` +
          "Export an authorized PNG sequence and pass its frames and markers to imageSequenceClip.",
      );
    }
    throw new Error(
      `[animation] expected DragonBones JSON of version 5.5, got version "${version}"; export it again`,
    );
  }
  const atlas =
    options.atlas === undefined ? undefined : readDragonBonesAtlas(options.atlas, options.folder);
  const documents: Record<string, string> = {};
  const issues: ImportIssue[] = [];
  const files = new Names();
  const prefabs = new Map<string, ArmatureImport>();
  for (const armature of raw.armature) {
    if (!armature.name || prefabs.has(armature.name))
      throw new Error("missing or duplicate armature " + armature.name);
    const frameRate = armature.frameRate ?? raw.frameRate ?? 24;
    if (!Number.isFinite(frameRate) || frameRate <= 0)
      throw new Error(armature.name + ": invalid frameRate");
    const fail: Fail = (what, message) =>
      void issues.push({ where: `${armature.name}: ${what}`, message });
    const name = files.unique(armature.name, ".prefab");
    prefabs.set(
      armature.name,
      new ArmatureImport(armature, name, frameRate, options, files, fail, prefabs, atlas),
    );
  }
  const bound = new Set<string>();
  for (const { armature, animation } of options.cues ?? []) {
    const id = JSON.stringify([armature, animation]);
    const matches = prefabs.get(armature)?.raw.animation?.filter((a) => a.name === animation);
    if (matches?.length !== 1 || bound.has(id))
      throw new Error(
        armature + " / " + animation + ": missing or ambiguous animation for local cues",
      );
    bound.add(id);
  }
  const visited = new Set<string>();
  const visit = (armature: RawArmature, stack: string[]) => {
    if (stack.includes(armature.name))
      throw new Error("nested armature cycle: " + [...stack, armature.name].join(" -> "));
    if (visited.has(armature.name)) return;
    visited.add(armature.name);
    for (const skin of armature.skin ?? [])
      for (const slot of skin.slot ?? [])
        for (const display of slot.display ?? []) {
          if (!display || displayType(display) !== "armature") continue;
          const child = prefabs.get(display.path || display.name);
          if (child) visit(child.raw, [...stack, armature.name]);
        }
    prefabs.get(armature.name)!.run();
  };
  for (const armature of raw.armature) visit(armature, []);
  for (const armature of prefabs.values()) Object.assign(documents, armature.documents);
  return { documents, issues };
}

/** File names and entity ids: letters, digits, `-` and `_`, each once for an ending. */
class Names {
  private readonly taken = new Set<string>();

  unique(name: string, ending = ""): string {
    let base = name.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^[-_]+|-+$/g, "") || "part";
    // Numbers alone would go by the order in the file, and another import could swap two names.
    if (/[^\x20-\x7e]/.test(name)) base += `-${hashString(name).toString(36)}`;
    let id = base;
    // Names that differ only in case are one file on many systems.
    const key = () => (id + ending).toLowerCase();
    for (let n = 2; this.taken.has(key()); n++) id = `${base}-${n}`;
    this.taken.add(key());
    return id;
  }
}

interface Local {
  x: number;
  y: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
}

const matrixOf = ({ x, y, rotation, scaleX, scaleY }: Local): Mat2d =>
  mat2d.fromTRS(mat2d.identity(), x, y, rotation, scaleX, scaleY);

const times = (a: Mat2d, b: Mat2d): Mat2d => mat2d.multiply(mat2d.identity(), a, b);

/** The same for anything up to some hundred pixels away. */
const isClose = (m: Mat2d, n: Mat2d): boolean =>
  (["a", "b", "c", "d"] as const).every((key) => Math.abs(m[key] - n[key]) < 1e-5) &&
  detHypot(m.tx - n.tx, m.ty - n.ty) < 0.01;
const apply = (m: Mat2d, x: number, y: number) => ({
  x: m.a * x + m.c * y + m.tx,
  y: m.b * x + m.d * y + m.ty,
});
const matrixAt = (values: readonly number[], at: number): Mat2d => {
  const [a, b, c, d, tx, ty] = values.slice(at, at + 6) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return { a, b, c, d, tx, ty };
};

const roundLocal = (t: Local): Local => ({
  x: round(t.x),
  y: round(t.y),
  rotation: round(t.rotation),
  scaleX: round(t.scaleX),
  scaleY: round(t.scaleY),
});

interface Bone {
  readonly raw: RawBone;
  readonly id: string;
  readonly part: string;
  readonly parent: Bone | undefined;
  readonly rest: Local;
  readonly inherit: Inheritance | undefined;
  /** In the space of the armature. */
  readonly matrix: Mat2d;
}

/** One picture or mesh that a slot can show. */
interface Display {
  readonly raw: RawDisplay;
  readonly index: number;
  readonly id: string;
  readonly part: string;
  readonly component: "Sprite" | "SkinnedMesh2D";
}

interface Slot {
  readonly name: string;
  readonly zIndex: number;
  readonly blend: BlendName | undefined;
  readonly shown: number;
  readonly color: RawColor;
  readonly displays: readonly Display[];
}

class ArmatureImport {
  readonly documents: Record<string, string> = {};
  private readonly entities: Record<string, Json> = {};
  private readonly ids = new Names();
  private readonly parts = new Set<string>();
  private readonly bones = new Map<string, Bone>();
  private readonly ikJoints = new Set<Bone>();
  private readonly constraints = new Map<string, { tip: Bone; constraint: RawIk; two: boolean }>();
  private readonly slots: Slot[] = [];
  private readonly meshes = new Map<RawDisplay, { doc: SkinDoc; place: Mat2d }>();
  private readonly bake: ReturnType<typeof createDeformationBaker> | undefined;
  private readonly registry: ComponentRegistry;
  private readonly root: string;
  private readonly clips = new Map<string, { file: string; doc: ClipDoc }>();
  private readonly nestedClips = new Map<string, string>();
  private readonly nested = new Map<
    string,
    { child: ArmatureImport; part: string; initial: string; parent: string }
  >();

  constructor(
    readonly raw: RawArmature,
    private readonly name: string,
    private readonly frameRate: number,
    private readonly options: DragonBonesImportOptions,
    /** Of everything that is imported together. */
    private readonly files: Names,
    private readonly fail: Fail,
    private readonly prefabs: ReadonlyMap<string, ArmatureImport>,
    private readonly atlas: DragonBonesAtlas | undefined,
  ) {
    const { layer } = options;
    // The first name stands for the project's first layer, which documents leave out.
    const layers = ["first-of-the-project", ...(layer === undefined ? [] : [layer])];
    this.registry = new ComponentRegistry({ names: { layer: layers } });
    this.registry.use(transformAuthoring, renderAuthoring, spriteAuthoring, authoring);
    this.root = this.ids.unique(name);
    if (options.bakeDeformationHz !== undefined) {
      this.bake = createDeformationBaker(options.bakeDeformationHz, fail, (name, text) => {
        const file = this.newFile(name, "skin");
        this.documents[file] = text;
        return file;
      });
    }
  }

  run(): void {
    this.entities[this.root] = { Transform2D: {}, SortGroup: {} };
    for (const [kind, entries] of [
      ["bone", this.raw.bone],
      ["slot", this.raw.slot],
      ["ik", this.raw.ik],
      ["skin", this.raw.skin],
    ] as const) {
      const names = new Set<string>();
      for (const entry of entries ?? []) {
        const name = kind === "skin" ? entry.name || "default" : entry.name;
        if (!name || names.has(name))
          throw new Error(this.raw.name + ": missing or duplicate " + kind + " name " + name);
        names.add(name);
      }
    }
    for (const bone of this.raw.bone ?? []) this.addBone(bone);
    this.addIk();
    this.addSlots();
    this.addSkins();
    this.addAnimations();
    const file = this.path(`${this.name}.prefab`);
    const doc = { root: this.root, entities: this.entities } as unknown as SourceDocument;
    this.documents[file] = stringifyCanonical(
      normalizeDocument(doc, file, this.registry) as unknown as JsonObject,
    );
  }

  private path(file: string): string {
    return `${this.options.folder}/${file}`;
  }

  /** The path of another document of this armature. */
  private newFile(name: string, kind: "clip" | "skin" | "skinset"): string {
    const ending = `.${kind}.json`;
    return this.path(this.files.unique(`${this.name}-${name}`, ending) + ending);
  }

  private texture({ path, name }: RawDisplay): string {
    const image = path || name;
    return (
      this.atlas?.get(image).path ?? this.options.texture?.(image) ?? this.path(`${image}.png`)
    );
  }

  /** Part names keep the name from DragonBones, except for what track paths cannot hold. */
  private part(name: string): string {
    const base = name.replaceAll(":", "_");
    let part = base;
    for (let n = 2; this.parts.has(part); n++) part = `${base} ${n}`;
    this.parts.add(part);
    return part;
  }

  // ---- Bones ----

  private local(what: string, raw: RawTransform = {}): Local {
    const { x = 0, y = 0, scX = 1, scY = 1 } = raw;
    const { rotation, degrees } = angles(raw);
    const skew = degrees * DEG;
    if (degrees % 180 !== 0) {
      this.fail(what, `a skew of ${round(degrees)} degrees was left out`);
    }
    // A skew of half a turn is how DragonBones writes a mirrored part.
    return { x, y, rotation: rotation * DEG, scaleX: scX, scaleY: detCos(skew) < 0 ? -scY : scY };
  }

  private addBone(raw: RawBone, below: readonly string[] = []): void {
    if (this.bones.has(raw.name)) return;
    const path = [...below, raw.name];
    if (below.includes(raw.name)) {
      throw new Error(`[animation] ${this.name}: bones are above each other: ${path.join(" < ")}`);
    }
    // Files list some bones before the one above them.
    const above = this.raw.bone?.find(({ name }) => name === raw.parent);
    if (above) this.addBone(above, path);
    const what = `bone "${raw.name}"`;
    if (raw.type !== undefined && raw.type !== "bone") {
      this.fail(what, `a ${raw.type} became a plain bone`);
    }
    const parent = raw.parent === undefined ? undefined : this.boneAt(raw.parent, what);
    const rest = roundLocal(this.local(what, raw.transform));
    const inherit = this.inheritance(raw, parent);
    const outer = parent?.matrix ?? mat2d.identity();
    const seen = inherit
      ? inheritedMatrix(mat2d.identity(), outer, null, inherit, rest.x, rest.y)
      : outer;
    const bone: Bone = {
      raw,
      id: this.ids.unique(raw.name),
      part: this.part(raw.name),
      parent,
      rest,
      inherit,
      matrix: times(seen, matrixOf(rest)),
    };
    this.bones.set(raw.name, bone);
    this.entities[bone.id] = {
      parent: parent?.id ?? this.root,
      Transform2D: { ...rest },
      ...(inherit && { Inherit2D: { ...inherit, within: this.root } }),
      AnimationPart: { id: bone.part },
      Bone2D: {
        length: round(raw.length ?? 0),
        restX: rest.x,
        restY: rest.y,
        restRotation: rest.rotation,
        restScaleX: rest.scaleX,
        restScaleY: rest.scaleY,
      },
    };
  }

  private boneAt(name: string, what: string): Bone {
    const bone = this.bones.get(name);
    if (!bone)
      throw new Error(`[animation] ${this.name}: ${what} names the unknown bone "${name}"`);
    return bone;
  }

  /** What of the bones above reaches a bone; undefined if all of it does, or the rest makes no difference. */
  private inheritance(raw: RawBone, parent: Bone | undefined): Inheritance | undefined {
    if (!parent) return undefined;
    const position = isOn(raw.inheritTranslation, true);
    const rotation = isOn(raw.inheritRotation, true);
    const scale = isOn(raw.inheritScale, true) || !this.scales(parent, (s) => s !== 1);
    if (position && rotation && scale) return undefined;
    const what = `bone "${raw.name}"`;
    const isMirrored = (s: number) => s < 0;
    if (
      !isOn(raw.inheritReflection, true) &&
      rotation &&
      !scale &&
      this.scales(parent, isMirrored)
    ) {
      this.fail(what, "it is mirrored with the bones above it");
    }
    if (!rotation && scale && this.scales(parent, isMirrored)) {
      this.fail(what, "its rotation may be another one while the bones above it are mirrored");
    }
    return { position, rotation, scale };
  }

  /** Whether a bone or one above it ever has such a scale. */
  private scales(bone: Bone, isSuch: (scale: number) => boolean): boolean {
    const { scaleX, scaleY } = bone.rest;
    const frames = (this.raw.animation ?? [])
      .flatMap((a) => a.bone ?? [])
      .filter(({ name }) => name === bone.raw.name)
      .flatMap((timeline) => timeline.scaleFrame ?? combinedFrames(timeline.frame ?? []).scales);
    return (
      [{}, ...frames].some(
        ({ x = 1, y = 1 }: { x?: number; y?: number }) => isSuch(scaleX * x) || isSuch(scaleY * y),
      ) ||
      (bone.parent !== undefined && this.scales(bone.parent, isSuch))
    );
  }

  private addIk(): void {
    (this.raw.ik ?? []).forEach((ik, order) => {
      const what = `ik "${ik.name}"`;
      const bone = this.boneAt(ik.bone, what);
      const target = this.boneAt(ik.target, what);
      const entity = this.entities[bone.id] as Json;
      if (entity["IkChain2D"]) {
        this.fail(what, `it was left out: "${ik.bone}" already has another one`);
        return;
      }
      const two = (ik.chain ?? 0) > 0 && bone.parent !== undefined;
      if (two && bone.inherit?.position === false) {
        this.fail(what, `it was left out: "${ik.bone}" does not move with the bone above it`);
        return;
      }
      if (isOn(ik.scale, false)) this.fail(what, "it does not stretch the bones here");
      this.constraints.set(ik.name, { tip: bone, constraint: ik, two });
      this.ikJoints.add(bone);
      if (two) this.ikJoints.add(bone.parent!);
      entity["IkChain2D"] = {
        target: target.id,
        bones: two ? 2 : 1,
        solver: two ? "twoBoneSequential" : "fabrik",
        flip: !isOn(ik.bendPositive, true),
        weight: ik.weight ?? 1,
        order,
      };
    });
  }

  // ---- Slots and skins ----

  private addNested(
    child: ArmatureImport,
    display: RawDisplay,
    slot: RawSlot,
    bone: Bone,
    what: string,
  ): void {
    const anchor = this.ids.unique("slot " + slot.name);
    this.entities[anchor] = {
      parent: bone.id,
      Transform2D: roundLocal(this.local(what, display.transform)),
    };
    const initial = child.initialClip(display.actions ?? slot.actions, what);
    const part = this.part("slot " + slot.name);
    const linked = initial !== undefined && !!this.raw.animation?.length;
    if (linked) this.nested.set(slot.name, { child, part, initial, parent: slot.parent });
    const added: Json = { AnimationPart: { id: part } };
    const overrides: Json = {};
    // A static armature still owns its parts. Its parent must stop the bone search here.
    if (initial === undefined) added["AnimationPlayer"] = { playing: false };
    else if (linked) overrides["AnimationPlayer"] = { playing: false };
    else if (display.actions || slot.actions)
      overrides["AnimationPlayer"] = { clip: child.clips.get(initial)!.file };
    this.entities[this.ids.unique(anchor + "-child")] = {
      parent: anchor,
      prefab: this.path(child.name),
      added: { [child.root]: added },
      ...(Object.keys(overrides).length && { overrides: { [child.root]: overrides } }),
    };
    if (slot.color && (alphaOf(slot.color) !== 1 || tintOf(slot.color) !== "#ffffff"))
      this.fail(what, "nested tint requires a rendered sequence");
    if ((this.raw.slot?.length ?? 0) > 1 && child.slots.some((s) => s.displays.length))
      this.fail(
        what,
        "nested draw order uses the child slot indices; review overlap with sibling slots",
      );
  }

  private addSlots(): void {
    const { slot: slots = [], skin: skins = [] } = this.raw;
    const skin = this.defaultSkin();
    if (skins.length > 0 && !skin) throw new Error(`[animation] ${this.name} has no default skin`);
    slots.forEach((raw, zIndex) => {
      const what = `slot "${raw.name}"`;
      const bone = this.boneAt(raw.parent, what);
      const { displayIndex: shown = 0, color = {}, blendMode = "normal" } = raw;
      if (raw.zIndex) this.fail(what, "explicit zIndex was left out; review slot order");
      this.checkColor(what, color);
      const mode = typeof blendMode === "string" ? blendMode.toLowerCase() : BLENDS[blendMode];
      const blend = mode && Object.hasOwn(blendModes, mode) ? (mode as BlendName) : undefined;
      if (!blend) this.fail(what, `the blend mode "${blendMode}" was left out`);
      const all = skin?.slot?.find((s) => s.name === raw.name)?.display ?? [];
      const displays = all.flatMap((display, index): Display[] => {
        if (!display) return [];
        const type = displayType(display);
        if (type === "armature") {
          if (blend && blend !== "normal")
            this.fail(what, `the blend mode "${blendMode}" was left out`);
          const child = this.prefabs.get(display.path || display.name);
          if (child) {
            if (
              all.length !== 1 ||
              shown !== index ||
              this.raw.animation?.some((a) =>
                a.slot?.some(
                  (s) =>
                    s.name === raw.name &&
                    ((s.displayFrame ?? s.frame)?.some((frame) => displayOf(frame) !== index) ||
                      s.colorFrame?.length ||
                      s.frame?.some((f) => f.color)),
                ),
              )
            ) {
              this.fail(what, "animated nested display selection requires a rendered sequence");
              return [];
            }
            this.addNested(child, display, raw, bone, what);
            return [];
          }
        }
        if (type === "boundingbox") {
          this.fail(what, '"' + display.name + '" needs manually authored collision bounds');
          return [];
        }
        if (type !== "image" && type !== "mesh") {
          this.fail(what, `"${display.name}" was left out: there is no ${type} here`);
          return [];
        }
        const name = all.length > 1 ? `slot ${raw.name} ${index}` : `slot ${raw.name}`;
        return [
          {
            raw: display,
            index,
            id: this.ids.unique(name),
            part: this.part(name),
            component: type === "image" ? "Sprite" : "SkinnedMesh2D",
          },
        ];
      });
      const slot = { name: raw.name, zIndex, shown, color, blend };
      const added = displays.filter((display) => this.addDisplay(slot, display, bone, what));
      this.slots.push({ ...slot, displays: added });
    });
  }

  private defaultSkin() {
    const { skin: skins = [] } = this.raw;
    return skins.find(({ name = "" }) => name === "" || name === "default") ?? skins[0];
  }

  /** Returns false if it was left out. */
  private addDisplay(
    slot: Omit<Slot, "displays">,
    { raw, index, id, part, component }: Display,
    bone: Bone,
    what: string,
  ): boolean {
    const { layer } = this.options;
    const draw = {
      texture: this.texture(raw),
      zIndex: slot.zIndex,
      visible: index === slot.shown,
      alpha: alphaOf(slot.color),
      tint: tintOf(slot.color),
      ...(layer !== undefined && { layer }),
    };
    const material =
      slot.blend && slot.blend !== "normal" ? { Material: { blend: slot.blend } } : {};
    if (component === "Sprite") {
      const local = this.local(`${what}, "${raw.name}"`, raw.transform);
      local.scaleX /= this.atlas?.scale ?? 1;
      local.scaleY /= this.atlas?.scale ?? 1;
      this.entities[id] = {
        parent: bone.id,
        Transform2D: roundLocal(local),
        ...material,
        AnimationPart: { id: part },
        Sprite: { ...draw, ...anchorOf(raw) },
      };
      return true;
    }
    const file = this.addMesh(raw, bone, slot.name);
    if (file === undefined) return false;
    this.entities[id] = {
      parent: this.root,
      Transform2D: {},
      AnimationPart: { id: part },
      SkinnedMesh2D: { ...draw, skin: file, skeleton: this.root },
      ...material,
    };
    return true;
  }

  private checkColor(
    what: string,
    { aO = 0, rO = 0, gO = 0, bO = 0, aM = 100, rM = 100, gM = 100, bM = 100 }: RawColor,
  ): void {
    if ([aM, rM, gM, bM].some((v) => v < 0 || v > 100))
      this.fail(what, "colour multipliers were clamped to 0–100%");
    if (aO || rO || gO || bO)
      this.fail(what, "colour offsets were left out; a tint only multiplies");
  }

  /** Returns the path of the skin. */
  private addMesh(
    display: RawDisplay,
    slotBone: Bone,
    slot: string,
    skinName = this.defaultSkin()?.name || "default",
  ): string | undefined {
    const what = `mesh "${display.name}"`;
    let raw = display;
    if (display.share) {
      const source = display.skin || "default";
      const skin = this.raw.skin?.find((s) => (s.name || "default") === source);
      const matches = (skin?.slot ?? []).flatMap((s) =>
        (s.display ?? []).filter(
          (d): d is RawDisplay =>
            !!d && displayType(d) === "mesh" && d.name === display.share && !!d.vertices,
        ),
      );
      const where = `skin "${skinName}", slot "${slot}", ${what}`;
      const reference = `shared mesh "${display.share}" from skin "${source}"`;
      if (matches.length !== 1) {
        this.fail(where, reference + (matches.length ? " is ambiguous" : " is missing"));
        return undefined;
      }
      raw = matches[0]!;
      this.fail(where, reference + " was expanded into independent geometry");
    }
    const { vertices, uvs, triangles, weights, slotPose, bonePose } = raw;
    if (!vertices || !uvs || !triangles || (weights && !(slotPose && bonePose))) {
      this.fail(what, "it was left out: its geometry is missing");
      return undefined;
    }
    const region = this.atlas?.get(display.path || display.name).region;
    const bones = this.raw.bone ?? [];
    const count = vertices.length / 2;
    const invalid = (field: string): never => {
      throw new Error(this.raw.name + ": " + what + " has invalid " + field);
    };
    if (
      !Number.isInteger(count) ||
      count > 65535 ||
      !vertices.every(Number.isFinite) ||
      uvs.length !== vertices.length ||
      !uvs.every(Number.isFinite)
    )
      invalid("vertices or UVs");
    if (
      triangles.length % 3 !== 0 ||
      !triangles.every((i) => Number.isInteger(i) && i >= 0 && i < count)
    )
      invalid("triangles");
    if (
      weights &&
      (slotPose?.length !== 6 ||
        !slotPose.every(Number.isFinite) ||
        !bonePose ||
        bonePose.length % 7 !== 0 ||
        !bonePose.every(Number.isFinite))
    )
      invalid("bind matrices");
    const parts = new Map<number, string>();
    const id = (v: number) => `v${String(v).padStart(String(count - 1).length, "0")}`;
    const out: Record<string, SkinDoc["vertices"][string]> = {};

    const binds: Record<string, Mat2d> = {};
    const leaveFlat = (bone: Bone): undefined =>
      this.fail(what, `it was left out: "${bone.raw.name}" is scaled to nothing`) as undefined;
    for (let at = 0; at < (bonePose?.length ?? 0); at += 7) {
      const index = bonePose![at]!;
      if (!bones[index] || parts.has(index)) invalid("bonePose at " + at);
      const bone = this.boneAt(bones[index]!.name, what);
      parts.set(index, bone.part);
      const bind = matrixAt(bonePose as readonly number[], at + 1);
      if (mat2d.isFlat(bind)) return leaveFlat(bone);
      if (!isClose(bind, bone.matrix)) binds[bone.part] = bind;
    }
    const place = weights
      ? matrixAt(slotPose as readonly number[], 0)
      : times(slotBone.matrix, matrixOf(this.local(what, display.transform)));

    let next = 0;
    let dropped = 0;
    for (let v = 0; v < count; v++) {
      const at = apply(place, vertices[v * 2] as number, vertices[v * 2 + 1] as number);
      const shares: [part: string, weight: number][] = [];
      if (weights) {
        const n = weights[next++] as number;
        if (!Number.isInteger(n) || n < 1 || next + n * 2 > weights.length)
          invalid("weight count at vertex " + v);
        const used = new Set<string>();
        for (let i = 0; i < n; i++) {
          const part = parts.get(weights[next++]!) ?? invalid("bone index at vertex " + v);
          const weight = weights[next++]!;
          if (!Number.isFinite(weight) || weight < 0 || used.has(part))
            invalid("influence at vertex " + v);
          used.add(part);
          if (weight > 0) shares.push([part, weight]);
        }
        if (!shares.length) invalid("zero weights at vertex " + v);
        shares.sort((a, b) => b[1] - a[1]);
        if (shares.length > MAX_VERTEX_BONES) dropped++;
      }
      const used = shares.slice(0, MAX_VERTEX_BONES);
      if (used.length === 0 && mat2d.isFlat(slotBone.matrix)) return leaveFlat(slotBone);
      const u = uvs[v * 2] as number;
      const t = uvs[v * 2 + 1] as number;
      out[id(v)] = {
        x: round(at.x),
        y: round(at.y),
        u: round(region?.origWidth ? (region.trimX! + u * region.width) / region.origWidth : u),
        v: round(region?.origHeight ? (region.trimY! + t * region.height) / region.origHeight : t),
        bones: used.length === 0 ? { [slotBone.part]: 1 } : Object.fromEntries(used),
      };
    }
    if (weights && next !== weights.length) invalid("trailing weights");
    if (dropped > 0) {
      this.fail(
        what,
        `${dropped} vertices follow more than ${MAX_VERTEX_BONES} bones; only the heaviest ${MAX_VERTEX_BONES} were kept`,
      );
    }
    const followed = new Set(Object.values(out).flatMap((vertex) => Object.keys(vertex.bones)));
    const doc: SkinDoc = {
      vertices: out,
      triangles: Object.fromEntries(
        Array.from({ length: triangles.length / 3 }, (_, t) => [
          `t${String(t).padStart(String(triangles.length / 3 - 1).length, "0")}`,
          triangles
            .slice(t * 3, t * 3 + 3)
            .map(id)
            .join(" "),
        ]),
      ),
      binds: Object.fromEntries(Object.entries(binds).filter(([part]) => followed.has(part))),
    };
    this.meshes.set(display, { doc, place });
    const file = this.newFile(display.name, "skin");
    this.documents[file] = serializeSkin(doc, file);
    return file;
  }

  /** Skins other than the default one become skin sets, and so does the default one, to get back to it. */
  private addSkins(): void {
    const standard = this.defaultSkin();
    const others = (this.raw.skin ?? []).filter((skin) => skin !== standard);
    if (others.length === 0) return;
    const looks = new Map<string, Record<string, SkinSetPartDoc>>();
    const original: Record<string, SkinSetPartDoc> = {};
    for (const skin of others) {
      const parts: Record<string, SkinSetPartDoc> = {};
      looks.set(skin.name ?? "", parts);
      for (const { name, display: displays = [] } of skin.slot ?? []) {
        const what = `skin "${skin.name}", slot "${name}"`;
        const slot = this.slots.find((s) => s.name === name);
        displays.forEach((raw, index) => {
          if (!raw) return;
          const known = slot?.displays.find((d) => d.index === index);
          const type = displayType(raw);
          if (!known || type !== displayType(known.raw)) {
            this.fail(
              what,
              `"${raw.name}" was left out: the default skin has no ${type} in its place`,
            );
            return;
          }
          if (type === "image" && !sameTransform(raw.transform, known.raw.transform)) {
            this.fail(what, `"${raw.name}" is where the picture of the default skin is`);
          }
          const slotBone = this.boneAt(
            (this.raw.slot ?? []).find((s) => s.name === name)?.parent as string,
            what,
          );
          const texture = this.texture(raw);
          const look = (display: RawDisplay, texture: string, file?: string): SkinSetPartDoc =>
            known.component === "Sprite"
              ? { texture, ...anchorOf(display) }
              : { texture, ...(file !== undefined && { skin: file }) };
          const before = (this.entities[known.id]?.["SkinnedMesh2D"] as Json | undefined)?.["skin"];
          const file = type === "mesh" ? this.addMesh(raw, slotBone, name, skin.name) : undefined;
          if (type === "mesh" && file === undefined) return;
          if (
            file &&
            this.options.bakeDeformationHz &&
            this.raw.animation?.some((a) =>
              a.ffd?.some((t) => t.slot === name && t.name === known.raw.name),
            )
          )
            this.fail(what, "baked deformation keys replace this alternate mesh during playback");
          original[known.part] = look(
            known.raw,
            this.texture(known.raw),
            before as string | undefined,
          );
          parts[known.part] = look(raw, texture, file);
        });
      }
    }
    // Nothing that another skin changes has a place here; the issues say so.
    if (Object.keys(original).length === 0) return;
    const write = (name: string, parts: Readonly<Record<string, SkinSetPartDoc>>) => {
      const file = this.newFile(name, "skinset");
      // Sets to choose from name the same parts.
      const doc: SkinSetDoc = { parts: { ...original, ...parts } };
      this.documents[file] = serializeSkinSet(doc, file);
    };
    write(standard?.name || "default", {});
    for (const [name, parts] of looks) write(name, parts);
  }

  // ---- Animations ----

  private initialClip(
    actions: RawActions | undefined = this.raw.defaultActions,
    at = "defaultActions",
  ): string | undefined {
    let initial = this.raw.animation?.[0]?.name;
    for (const action of actionsOf(actions)) {
      const name = action.gotoAndPlay ?? action.name;
      if (name && this.clips.has(name) && (action.gotoAndPlay !== undefined || isPlay(action.type)))
        initial = name;
      else this.fail(at, "unknown or unsupported initial action " + name);
    }
    return initial;
  }

  /** A looping parent starts the child once per pass. Close the curve without a second cue at zero. */
  private nestedClip(name: string, parent: FrameTimes, at: string): string {
    const {
      file,
      doc: { loop, ...doc },
    } = this.clips.get(name)!;
    if (!parent.loops) return file;
    if (doc.length !== parent.length || loop !== "loop") {
      this.fail(at, "the nested animation restarts with its parent; export matching loop periods");
      return file;
    }
    const existing = this.nestedClips.get(file);
    if (existing) return existing;
    const tracks: Record<string, TrackDoc> = {};
    for (const [path, track] of Object.entries(doc.tracks ?? {})) {
      const first = track.keys[0];
      tracks[path] =
        first === undefined || track.keys[parent.length] !== undefined
          ? track
          : { ...track, keys: { ...track.keys, [parent.length]: first } };
    }
    const path = this.newFile(name + "-nested", "clip");
    this.documents[path] = serializeClip({ ...doc, tracks }, path, { registry: this.registry });
    this.nestedClips.set(file, path);
    return path;
  }

  private addAnimations(): void {
    const { animation: animations = [] } = this.raw;
    if (animations.length === 0) return;
    /** What any clip changes, as it is in the rest pose. */
    const rest: Record<string, TrackDoc> = {};
    for (const raw of animations) {
      if (this.clips.has(raw.name)) throw new Error(this.raw.name + ": duplicate animation name");
      const doc = this.clip(raw);
      const file = this.newFile(raw.name, "clip");
      this.clips.set(raw.name, { file, doc });
      this.documents[file] = serializeClip(doc, file, { registry: this.registry });
      for (const path of Object.keys(doc.tracks ?? {}))
        rest[path] = { keys: { 0: this.restOf(path) } };
    }
    const file = this.newFile("rest", "clip");
    this.documents[file] = serializeClip({ tracks: rest }, file, { registry: this.registry });
    const first = this.clips.get(this.initialClip()!)!.file;
    (this.entities[this.root] as Json)["AnimationPlayer"] = { clip: first, reset: file };
  }

  /** What the prefab has in the field that a track animates. */
  private restOf(path: string): number | boolean | string {
    const [part, field] = splitPath(path);
    const entity = Object.values(this.entities).find(
      (e) => (e["AnimationPart"] as Json | undefined)?.["id"] === part,
    ) as Json;
    const [component, name] = field.split(".") as [string, string];
    return (entity[component] as Json)[name] as number | boolean | string;
  }

  private clip(raw: RawAnimation): ClipDoc {
    const { duration = 1, playTimes = 1 } = raw;
    const scale = raw.scale ?? 1;
    if (!Number.isFinite(scale) || scale <= 0)
      throw new Error(this.raw.name + " / " + raw.name + ": invalid animation scale");
    const frameRate = this.frameRate / scale;
    const what = (more: string) => `animation "${raw.name}", ${more}`;
    if (playTimes > 1)
      this.fail(`animation "${raw.name}"`, `it plays once, not ${playTimes} times`);
    const loops = playTimes === 0;
    const length = round(Math.max(duration, 1) / frameRate);
    if (!Number.isSafeInteger(duration) || duration < 0 || !Number.isFinite(length) || length <= 0)
      throw new Error(this.raw.name + ": " + what("invalid duration"));
    const frames: FrameTimes = { frameRate, length, loops };
    const checkTiming = (at: string, timeline: RawTimeline) => {
      if (timeline.offset || (timeline.scale ?? 1) !== 1)
        this.fail(at, "the offset and scale of its time were left out");
    };
    const tracks: Record<string, TrackDoc> = {};
    const add = (path: string, track: TrackDoc | undefined) => {
      if (track) tracks[path] = track;
    };
    // IK writes rotations after sampling. Each solve must start from the authored pose.
    for (const bone of this.ikJoints)
      tracks[bone.part + ":Transform2D.rotation"] = { keys: { 0: bone.rest.rotation } };
    for (const timeline of raw.bone ?? []) {
      const at = what(`bone "${timeline.name}"`);
      const { part, rest } = this.boneAt(timeline.name, at);
      const combined = combinedFrames(timeline.frame ?? []);
      const {
        translateFrame: moves = combined.moves,
        rotateFrame: turns = combined.turns,
        scaleFrame: scales = combined.scales,
      } = timeline;
      if (
        timeline.frame &&
        (timeline.translateFrame || timeline.rotateFrame || timeline.scaleFrame)
      )
        this.fail(at, "separate tracks take precedence over combined keys");
      checkTiming(at, timeline);
      if (turns.some(({ skew = 0 }) => skew !== 0)) {
        this.fail(at, "its skew is not animated");
      }
      const curve = (
        field: keyof Local,
        of: readonly RawFrame[],
        value: (frame: RawFrame, i: number) => number,
      ) =>
        add(
          `${part}:Transform2D.${field}`,
          numberTrack(
            of,
            of.map(value),
            rest[field],
            frames,
            (m) => this.fail(at, m),
            field === "rotation",
          ),
        );
      curve("x", moves, ({ x = 0 }) => rest.x + x);
      curve("y", moves, ({ y = 0 }) => rest.y + y);
      const angles = anglesOf(turns);
      curve("rotation", turns, (_, i) => rest.rotation + angles[i]!);
      curve("scaleX", scales, ({ x = 1 }) => rest.scaleX * x);
      curve("scaleY", scales, ({ y = 1 }) => rest.scaleY * y);
    }
    for (const timeline of raw.slot ?? []) {
      const at = what(`slot "${timeline.name}"`);
      const slot = this.slots.find((s) => s.name === timeline.name);
      if (!slot) throw new Error(this.raw.name + ": " + at + " is missing");
      checkTiming(at, timeline);
      const {
        displayFrame: switches = timeline.frame ?? [],
        colorFrame: colors = timeline.frame ?? [],
      } = timeline;
      for (const { part, component, index } of slot.displays) {
        const values = switches.map((frame) => displayOf(frame) === index);
        add(
          `${part}:${component}.visible`,
          switchTrack(switches, values, index === slot.shown, frameRate),
        );
        const alphas = colors.map((frame) => alphaOf(colorOf(frame)));
        add(
          `${part}:${component}.alpha`,
          numberTrack(colors, alphas, alphaOf(slot.color), frames, (m) => this.fail(at, m)),
        );
        add(`${part}:${component}.tint`, this.tintTrack(colors, tintOf(slot.color), at, frameRate));
      }
      for (const frame of colors) this.checkColor(at, colorOf(frame));
    }
    if (raw.zOrder) checkTiming(what("zOrder"), raw.zOrder);
    this.addOrder(raw, tracks, frameRate);
    for (const timeline of raw.ffd ?? []) {
      const { name, slot, skin, frame = [] } = timeline;
      checkTiming(what("deform " + name), timeline);
      const display = this.slots
        .find((s) => s.name === slot)
        ?.displays.find((d) => d.raw.name === name);
      const mesh = display && this.meshes.get(display.raw);
      if (
        display &&
        mesh &&
        isOn(display.raw.inheritDeform, true) &&
        frame.length &&
        this.bake &&
        (!skin || skin === (this.defaultSkin()?.name || "default"))
      ) {
        const path = display.part + ":SkinnedMesh2D.skin";
        if (tracks[path]) throw new Error(what("duplicate deformation of " + name));
        tracks[path] = this.bake(what(name), mesh, frame, frames);
        continue;
      }
      this.fail(what(`slot "${slot}"`), `the deformation of the mesh "${name}" was left out`);
    }
    for (const timeline of raw.ik ?? []) {
      const { name, frame = [] } = timeline;
      checkTiming(what("ik " + name), timeline);
      const at = what('ik "' + name + '"');
      const imported = this.constraints.get(name);
      if (!imported) {
        this.fail(at, "its changes were left out");
        continue;
      }
      const { tip, constraint, two } = imported;
      const weights = frame.map((k) => Math.round((k.weight ?? 1) * 100) / 100);
      add(
        tip.part + ":IkChain2D.weight",
        numberTrack(frame, weights, constraint.weight ?? 1, frames, (m) => this.fail(at, m)),
      );
      if (two)
        add(
          tip.part + ":IkChain2D.flip",
          switchTrack(
            frame,
            frame.map((k) => !isOn(k.bendPositive, true)),
            !isOn(constraint.bendPositive, true),
            frameRate,
          ),
        );
    }
    for (const { name = "", type } of raw.timeline ?? []) {
      this.fail(what(`timeline "${name}"`), `type ${type} of DragonBones 5.6 was left out`);
    }
    return {
      length,
      ...(loops && { loop: "loop" as const }),
      tracks,
      ...this.actions(raw, frames, what),
    };
  }

  private actions(
    raw: RawAnimation,
    frames: FrameTimes,
    what: (item: string) => string,
  ): Pick<ClipDoc, "markers" | "clips" | "sounds"> {
    const { frameRate, length } = frames;
    const clips = new Map<string, { part: string; keys: Record<number, string> }>();
    for (const [slot, { child, part, initial }] of this.nested) {
      const selected = child.nestedClip(
        child.clips.has(raw.name) ? raw.name : initial,
        frames,
        this.raw.name + " / " + what(slot),
      );
      clips.set(slot, { part, keys: { 0: selected } });
    }
    const cues: { time: number; name: string }[] = [];
    // DragonBones merges main, bone, then slot actions, preserving source order at equal times.
    const actions = [
      ...timed(raw.frame ?? [], frameRate),
      ...(raw.bone ?? []).flatMap((b) =>
        timed(b.frame ?? [], frameRate).map((key) => ({
          ...key,
          bone: b.name,
          slot: this.slots.find((s) => s.name === b.name)?.name,
        })),
      ),
      ...(raw.slot ?? []).flatMap((s) =>
        timed(s.displayFrame ?? s.frame ?? [], frameRate).map((key) => ({ ...key, slot: s.name })),
      ),
    ].sort((a, b) => a.time - b.time);
    for (const key of actions) {
      const { time, frame } = key;
      for (const { kind, name, slot, bone, payload } of frameActions(frame)) {
        if (!name.trim() || time > length)
          throw new Error(what("invalid action at " + time + " s"));
        if (payload)
          this.fail(what("action " + name + " at " + time + " s"), "marker payload was left out");
        if (kind === "frame" || kind === "sound") {
          cues.push({ time, name: kind === "sound" ? "sound:" + name : name });
          continue;
        }
        const target = slot ?? ("slot" in key ? key.slot : undefined);
        const parent = bone ?? ("bone" in key ? key.bone : undefined);
        let started = false;
        if (isPlay(kind))
          for (const [id, { child, parent: owner }] of this.nested) {
            if (target ? target !== id : parent !== owner) continue;
            const next = child.clips.get(name);
            if (!next) continue;
            const { keys } = clips.get(id)!;
            if (time && keys[time])
              this.fail(what(id), "multiple playback actions at " + time + " s; the last one wins");
            keys[time] = time === 0 ? child.nestedClip(name, frames, what(id)) : next.file;
            started = true;
          }
        if (!started)
          this.fail(what("action " + name), "playback action at " + time + " s was left out");
      }
    }
    const local = this.options.cues?.find(
      (c) => c.armature === this.raw.name && c.animation === raw.name,
    );
    const sourceMarkers = markerTracks(cues);
    for (const id of Object.keys(local?.markers ?? {})) {
      if (Object.hasOwn(sourceMarkers, id))
        throw new Error(what("local marker " + id + " conflicts with a source cue"));
    }
    const markers = { ...sourceMarkers, ...local?.markers };
    for (const [id, track] of [
      ...Object.entries(local?.markers ?? {}),
      ...Object.entries(local?.sounds ?? {}),
    ]) {
      if (track.part && !this.parts.has(track.part))
        throw new Error(what("local cue " + id + " has missing part " + track.part));
      if (Object.keys(track.keys).some((time) => Number(time) > length))
        throw new Error(what("local cue " + id + " is past the end of the animation"));
    }
    return {
      ...(clips.size && {
        clips: Object.fromEntries(
          [...clips.values()].map((track, i) => ["attachment" + String(i).padStart(6, "0"), track]),
        ),
      }),
      ...(Object.keys(markers).length && { markers }),
      ...(local?.sounds && { sounds: local.sounds }),
    };
  }

  private tintTrack(
    colors: readonly RawFrame[],
    rest: string,
    at: string,
    frameRate: number,
  ): TrackDoc<string> | undefined {
    const tints = colors.map((frame) => tintOf(colorOf(frame)));
    if (tints.every((tint) => tint === rest)) return undefined;
    if (colors.some(({ curve, tweenEasing }) => curve || (tweenEasing && tweenEasing !== -2))) {
      this.fail(at, "its colour changes linearly");
    }
    const keys: Record<string, string | { value: string; ease: "step" }> = {};
    for (const { time, frame, index } of seen(colors, frameRate)) {
      const value = tints[index] as string;
      const tweens =
        frame.curve !== undefined ||
        (typeof frame.tweenEasing === "number" && frame.tweenEasing !== -2);
      keys[time] = tweens ? value : { value, ease: "step" };
    }
    return { keys };
  }

  private addOrder(
    { zOrder }: RawAnimation,
    tracks: Record<string, TrackDoc>,
    frameRate: number,
  ): void {
    const frames = zOrder?.frame ?? [];
    const orders = frames.map(({ zOrder: moves = [] }) => orderAfter(moves, this.slots.length));
    this.slots.forEach(({ displays, zIndex }, i) => {
      const values = orders.map((order) => order.indexOf(i));
      const track = switchTrack(frames, values, zIndex, frameRate);
      if (!track) return;
      for (const { part, component } of displays) tracks[`${part}:${component}.zIndex`] = track;
    });
  }
}

/** Part names may contain dots, so the component starts after the only colon. */
const splitPath = (path: string): [part: string, field: string] => {
  const colon = path.indexOf(":");
  return [path.slice(0, colon), path.slice(colon + 1)];
};

const BLENDS: Readonly<Record<number, string>> = {
  0: "normal",
  1: "add",
  5: "erase",
  10: "multiply",
  12: "screen",
  13: "subtract",
};

const displayType = ({ type = "image" }: RawDisplay) =>
  typeof type === "number"
    ? (["image", "armature", "mesh", "boundingbox", "path"][type] ?? String(type))
    : type.toLowerCase();

const isPlay = (type: RawAction["type"]) =>
  type === undefined || type === 0 || (typeof type === "string" && type.toLowerCase() === "play");

const actionsOf = (raw: RawActions | undefined): readonly RawAction[] =>
  typeof raw === "string" ? [{ name: raw }] : (raw ?? []);

function* frameActions(frame: RawFrame) {
  for (const [source, fallback] of [
    [frame.event, 10],
    [frame.sound, 11],
    [frame.action, 0],
    [frame.events, 10],
    [frame.actions, 0],
  ] as const) {
    for (const action of actionsOf(source)) {
      const { type = fallback, gotoAndPlay, slot, bone } = action;
      const value =
        gotoAndPlay !== undefined ? 0 : typeof type === "string" ? type.toLowerCase() : type;
      const kind = value === 10 ? "frame" : value === 11 ? "sound" : value;
      const payload = action.ints?.length || action.floats?.length || action.strings?.length;
      yield { kind, name: gotoAndPlay ?? action.name ?? "", slot, bone, payload };
    }
  }
}

const anchorOf = ({ pivot }: RawDisplay) =>
  pivot
    ? { anchorX: round(pivot.x ?? 0), anchorY: round(pivot.y ?? 0) }
    : { anchorX: 0.5, anchorY: 0.5 };

const displayOf = ({ value, displayIndex = 0 }: RawFrame): number =>
  typeof value === "number" ? value : displayIndex;

const colorOf = ({ value, color = {} }: RawFrame): RawColor =>
  typeof value === "object" ? value : color;

const alphaOf = ({ aM = 100 }: RawColor): number => round(Math.min(100, Math.max(0, aM)) / 100);

const tintOf = ({ rM = 100, gM = 100, bM = 100 }: RawColor): string =>
  `#${[rM, gM, bM]
    .map((share) => Math.round((Math.min(100, Math.max(0, share)) / 100) * 255))
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("")}`;

function combinedFrames(frames: readonly RawFrame[]) {
  return {
    moves: frames.map((f) => ({ ...f, x: f.transform?.x, y: f.transform?.y })),
    turns: frames.map((f) => {
      const { rotation, degrees } = angles(f.transform);
      return { ...f, rotate: rotation, skew: degrees, clockwise: f.tweenRotate };
    }),
    scales: frames.map((f) => ({ ...f, x: f.transform?.scX, y: f.transform?.scY })),
  };
}

function angles(raw: RawTransform = {}) {
  const modern = raw.rotate !== undefined || raw.skew !== undefined;
  const rotation = modern ? (raw.rotate ?? 0) : (raw.skY ?? 0);
  const degrees = modern ? (raw.skew ?? 0) : (raw.skX ?? 0) - rotation;
  return { rotation, degrees };
}

const sameTransform = (a: RawTransform = {}, b: RawTransform = {}): boolean =>
  (["x", "y", "skX", "skY", "scX", "scY", "rotate", "skew"] as const).every((key) => {
    const standard = key === "scX" || key === "scY" ? 1 : 0;
    return Math.abs((a[key] ?? standard) - (b[key] ?? standard)) < 0.01;
  });

/** Radians, each reached from the one before in the direction that frame says. */
function anglesOf(frames: readonly RawFrame[]): number[] {
  const turn = 2 * Math.PI;
  let before = 0;
  let turns = 0;
  return frames.map(({ rotate = 0, clockwise = 0 }, i) => {
    let angle = rotate * DEG;
    if (i > 0 && turns === 0) angle = nearestAngle(angle, before);
    else if (i > 0) {
      if (turns > 0 ? angle >= before : angle <= before) turns -= Math.sign(turns);
      angle += turn * turns;
    }
    before = angle;
    turns = clockwise;
    return angle;
  });
}

/** Which slot is at each place once `moves` (slot, how far it moves, ...) are done; the others close up. */
function orderAfter(moves: readonly number[], count: number): number[] {
  const order: (number | undefined)[] = Array.from({ length: count });
  const moved = new Set<number>();
  for (let i = 0; i < moves.length; i += 2) {
    const slot = moves[i] as number;
    order[slot + (moves[i + 1] as number)] = slot;
    moved.add(slot);
  }
  let next = 0;
  return order.map((slot) => {
    if (slot !== undefined) return slot;
    while (moved.has(next)) next++;
    return next++;
  });
}
