import { Curve, wrapKeys, type CurveKey } from "../curve";
import { DataReader, regionPath } from "@takten/assets";
import { markerTracks } from "./sequence";
import { detCos, detHypot, detSin, hashString, mat2d, type Mat2d } from "@takten/math";
import { authoring as renderAuthoring } from "@takten/render/authoring";
import {
  ComponentRegistry,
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
  type RawAnimation,
  type RawArmature,
  type RawBone,
  type RawColor,
  type RawDisplay,
  type RawFile,
  type RawFlag,
  type RawFrame,
  type RawTransform,
} from "./dragonBonesFormat";
import { numberTrack, round, seen, switchTrack, timed, type FrameTimes } from "./dragonBonesKeys";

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
/** A scale or sine further than this from what DragonBones shows is worth an issue. */
const VISIBLE = 0.005;

type Json = Record<string, unknown>;
type Fail = (what: string, message: string) => void;

/**
 * Turns the armatures of a DragonBones file into prefabs with bones, sprites, meshes and inverse kinematics, and their
 * animations into clips. Throws if the file is not a DragonBones 5.5 one.
 */
export function importDragonBones(options: DragonBonesImportOptions): DragonBonesImportResult {
  const raw = JSON.parse(options.text) as RawFile;
  const version = raw.compatibleVersion ?? raw.version ?? "";
  if (!raw.armature || !/^5\.[56]/.test(version)) {
    throw new Error(
      `[animation] expected DragonBones JSON of version 5.5, got version "${version}"; export it again`,
    );
  }
  if (options.atlas !== undefined) {
    const atlas = new DataReader(JSON.parse(options.atlas), "DragonBones atlas");
    const url = options.folder + "/" + atlas.at("imagePath").string();
    const images = new Map<string, string>();
    for (const r of atlas.at("SubTexture").list()) {
      const name = r.at("name").string();
      if (images.has(name)) r.fail("duplicate region " + name);
      if (isOn(r.at("rotated").value as RawFlag, false))
        r.fail(name + ": export an unrotated texture atlas or separate images");
      const x = r.at("x").integer(0),
        y = r.at("y").integer(0),
        width = r.at("width").integer(1),
        height = r.at("height").integer(1);
      if (
        (atlas.has("width") && x + width > atlas.at("width").integer(1)) ||
        (atlas.has("height") && y + height > atlas.at("height").integer(1))
      )
        r.fail(name + ": region exceeds the atlas");
      const trim =
        r.has("frameWidth") || r.has("frameHeight")
          ? {
              origWidth: r.at("frameWidth").integer(1),
              origHeight: r.at("frameHeight").integer(1),
              trimX: -r.optional("frameX", (v) => v.integer(), 0),
              trimY: -r.optional("frameY", (v) => v.integer(), 0),
            }
          : undefined;
      images.set(name, regionPath(url, x, y, width, height, trim));
    }
    options = {
      ...options,
      texture: (name) => {
        const image = images.get(name);
        if (!image) throw new Error("DragonBones atlas: missing region " + name);
        return image;
      },
    };
  }
  const documents: Record<string, string> = {};
  const issues: ImportIssue[] = [];
  const files = new Names();
  const prefabs = new Map<string, string>();
  for (const armature of raw.armature) {
    if (prefabs.has(armature.name)) throw new Error("duplicate armature " + armature.name);
    prefabs.set(armature.name, files.unique(armature.name, ".prefab"));
  }
  const bound = new Set<string>();
  for (const { armature, animation } of options.cues ?? []) {
    const id = JSON.stringify([armature, animation]);
    const matches = raw.armature
      .find((a) => a.name === armature)
      ?.animation?.filter((a) => a.name === animation);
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
          if (display?.type !== "armature") continue;
          const child = raw.armature?.find((a) => a.name === (display.path || display.name));
          if (child) visit(child, [...stack, armature.name]);
        }
  };
  for (const armature of raw.armature) {
    visit(armature, []);
    const frameRate = armature.frameRate ?? raw.frameRate ?? 24;
    if (!Number.isFinite(frameRate) || frameRate <= 0)
      throw new Error(armature.name + ": invalid frameRate");
    const fail: Fail = (what, message) =>
      void issues.push({ where: `${armature.name}: ${what}`, message });
    const name = prefabs.get(armature.name)!;
    Object.assign(
      documents,
      new ArmatureImport(armature, name, frameRate, options, files, fail, prefabs).run(),
    );
  }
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
  readonly shown: number;
  readonly color: RawColor;
  readonly displays: readonly Display[];
}

class ArmatureImport {
  private readonly documents: Record<string, string> = {};
  private readonly entities: Record<string, Json> = {};
  private readonly ids = new Names();
  private readonly parts = new Set<string>();
  private readonly bones = new Map<string, Bone>();
  private readonly slots: Slot[] = [];
  private readonly meshes = new Map<RawDisplay, { doc: SkinDoc; place: Mat2d }>();
  private bakedVertices = 0;
  private readonly registry: ComponentRegistry;
  private readonly root: string;

  constructor(
    private readonly raw: RawArmature,
    private readonly name: string,
    private readonly frameRate: number,
    private readonly options: DragonBonesImportOptions,
    /** Of everything that is imported together. */
    private readonly files: Names,
    private readonly fail: Fail,
    private readonly prefabs: ReadonlyMap<string, string>,
  ) {
    const { layer } = options;
    // The first name stands for the project's first layer, which documents leave out.
    const layers = ["first-of-the-project", ...(layer === undefined ? [] : [layer])];
    this.registry = new ComponentRegistry({ names: { layer: layers } });
    this.registry.use(transformAuthoring, renderAuthoring, spriteAuthoring, authoring);
    this.root = this.ids.unique(name);
  }

  run(): Readonly<Record<string, string>> {
    this.entities[this.root] = { Transform2D: {}, SortGroup: {} };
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
    return this.documents;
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
    return this.options.texture?.(image) ?? this.path(`${image}.png`);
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
    const { x = 0, y = 0, skX = 0, skY = 0, scX = 1, scY = 1 } = raw;
    const skew = (skX - skY) * DEG;
    if (Math.abs(detSin(skew)) > VISIBLE) {
      this.fail(what, `a skew of ${round(skX - skY)} degrees was left out`);
    }
    // A skew of half a turn is how DragonBones writes a mirrored part.
    return { x, y, rotation: skY * DEG, scaleX: scX, scaleY: detCos(skew) < 0 ? -scY : scY };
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
      .flatMap((timeline) => timeline.scaleFrame ?? []);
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
      entity["IkChain2D"] = {
        target: target.id,
        bones: two ? 2 : 1,
        solver: two ? "twoBone" : "fabrik",
        flip: !isOn(ik.bendPositive, true),
        weight: ik.weight ?? 1,
        order,
      };
    });
  }

  // ---- Slots and skins ----

  private addSlots(): void {
    const { slot: slots = [], skin: skins = [] } = this.raw;
    const skin = this.defaultSkin();
    if (skins.length > 0 && !skin) throw new Error(`[animation] ${this.name} has no default skin`);
    slots.forEach((raw, zIndex) => {
      const what = `slot "${raw.name}"`;
      const bone = this.boneAt(raw.parent, what);
      const { displayIndex: shown = 0, color = {}, blendMode = "normal" } = raw;
      if (blendMode !== "normal") this.fail(what, `the blend mode "${blendMode}" was left out`);
      const all = skin?.slot?.find((s) => s.name === raw.name)?.display ?? [];
      const displays = all.flatMap((display, index): Display[] => {
        const type = display?.type ?? "image";
        if (!display) return [];
        if (type === "armature") {
          const child = this.prefabs.get(display.path || display.name);
          if (child) {
            if (
              all.length !== 1 ||
              shown !== index ||
              this.raw.animation?.some((a) => a.slot?.some((s) => s.name === raw.name))
            ) {
              this.fail(what, "animated nested display selection requires a rendered sequence");
              return [];
            }
            const anchor = this.ids.unique("slot " + raw.name);
            this.entities[anchor] = {
              parent: bone.id,
              Transform2D: roundLocal(this.local(what, display.transform)),
              SortGroup: {},
            };
            this.entities[this.ids.unique(anchor + "-child")] = {
              parent: anchor,
              prefab: this.path(child),
            };
            if (alphaOf(color) !== 1 || tintOf(color) !== "#ffffff")
              this.fail(what, "nested tint requires a rendered sequence");
            return [];
          }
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
      const slot = { name: raw.name, zIndex, shown, color };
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
    this.checkColor(what, slot.color);
    if (component === "Sprite") {
      this.entities[id] = {
        parent: bone.id,
        Transform2D: { ...roundLocal(this.local(`${what}, "${raw.name}"`, raw.transform)) },
        AnimationPart: { id: part },
        Sprite: { ...draw, ...anchorOf(raw) },
      };
      return true;
    }
    const file = this.addMesh(raw, bone, slot.name, this.defaultSkin()?.slot ?? []);
    if (file === undefined) return false;
    this.entities[id] = {
      parent: this.root,
      Transform2D: {},
      AnimationPart: { id: part },
      SkinnedMesh2D: { ...draw, skin: file, skeleton: this.root },
    };
    return true;
  }

  private checkColor(what: string, { aO = 0, rO = 0, gO = 0, bO = 0 }: RawColor): void {
    if (aO || rO || gO || bO)
      this.fail(what, "colour offsets were left out; a tint only multiplies");
  }

  /** Returns the path of the skin. */
  private addMesh(
    display: RawDisplay,
    slotBone: Bone,
    slot: string,
    slots: NonNullable<NonNullable<RawArmature["skin"]>[number]["slot"]>,
  ): string | undefined {
    const what = `mesh "${display.name}"`;
    let raw: RawDisplay | undefined = display;
    if (display.share !== undefined) {
      const all = [...slots.filter((s) => s.name === slot), ...slots].flatMap(
        (s) => s.display ?? [],
      );
      raw =
        all.find((d) => d?.type === "mesh" && d.vertices && d.name === display.share) ?? undefined;
    }
    const { vertices, uvs, triangles, weights, slotPose, bonePose } = raw ?? {};
    if (!raw || !vertices || !uvs || !triangles || (weights && !(slotPose && bonePose))) {
      this.fail(what, "it was left out: its geometry is missing");
      return undefined;
    }
    const bones = this.raw.bone ?? [];
    const count = vertices.length / 2;
    const id = (v: number) => `v${String(v).padStart(String(count - 1).length, "0")}`;
    const out: Record<string, SkinDoc["vertices"][string]> = {};

    const binds: Record<string, Mat2d> = {};
    const leaveFlat = (bone: Bone): undefined =>
      this.fail(what, `it was left out: "${bone.raw.name}" is scaled to nothing`) as undefined;
    for (let at = 0; at < (bonePose?.length ?? 0); at += 7) {
      const bone = this.boneAt((bones[bonePose?.[at] as number] as RawBone).name, what);
      const bind = matrixAt(bonePose as readonly number[], at + 1);
      if (mat2d.isFlat(bind)) return leaveFlat(bone);
      if (!isClose(bind, bone.matrix)) binds[bone.part] = bind;
    }
    const place = weights
      ? matrixAt(slotPose as readonly number[], 0)
      : times(slotBone.matrix, matrixOf(this.local(what, raw.transform)));

    let next = 0;
    let dropped = 0;
    for (let v = 0; v < count; v++) {
      const at = apply(place, vertices[v * 2] as number, vertices[v * 2 + 1] as number);
      let shares: (readonly [bone: number, weight: number])[] = [];
      if (weights) {
        const n = weights[next++] as number;
        for (let i = 0; i < n; i++)
          shares.push([weights[next++] as number, weights[next++] as number]);
        shares = shares.filter(([, weight]) => round(weight) > 0).sort((a, b) => b[1] - a[1]);
        if (shares.length > MAX_VERTEX_BONES) dropped++;
      }
      const used = shares.slice(0, MAX_VERTEX_BONES);
      if (used.length === 0 && mat2d.isFlat(slotBone.matrix)) return leaveFlat(slotBone);
      out[id(v)] = {
        x: round(at.x),
        y: round(at.y),
        u: round(uvs[v * 2] as number),
        v: round(uvs[v * 2 + 1] as number),
        bones:
          used.length === 0
            ? { [slotBone.part]: 1 }
            : Object.fromEntries(
                used.map(([bone, weight]) => [
                  this.boneAt((bones[bone] as RawBone).name, what).part,
                  round(weight),
                ]),
              ),
      };
    }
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
          const type = raw.type ?? "image";
          if (!known || type !== (known.raw.type ?? "image")) {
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
          const look = (display: RawDisplay, file?: string): SkinSetPartDoc =>
            known.component === "Sprite"
              ? { texture: this.texture(display), ...anchorOf(display) }
              : { texture: this.texture(display), ...(file !== undefined && { skin: file }) };
          const before = (this.entities[known.id]?.["SkinnedMesh2D"] as Json | undefined)?.["skin"];
          const file =
            type === "mesh" ? this.addMesh(raw, slotBone, name, skin.slot ?? []) : undefined;
          if (type === "mesh" && file === undefined) return;
          original[known.part] = look(known.raw, before as string | undefined);
          parts[known.part] = look(raw, file);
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

  private addAnimations(): void {
    const { animation: animations = [], defaultActions = [] } = this.raw;
    if (animations.length === 0) return;
    if (new Set(animations.map((a) => a.name)).size !== animations.length)
      throw new Error(this.raw.name + ": duplicate animation name");
    const clips = animations.map((raw) => ({ raw, doc: this.clip(raw) }));
    const paths = new Map<string, string>();
    /** What any clip changes, as it is in the rest pose. */
    const rest: Record<string, TrackDoc> = {};
    for (const { raw, doc } of clips) {
      const file = this.newFile(raw.name, "clip");
      paths.set(raw.name, file);
      this.documents[file] = serializeClip(doc, file, { registry: this.registry });
      for (const path of Object.keys(doc.tracks ?? {}))
        rest[path] = { keys: { 0: this.restOf(path) } };
    }
    const file = this.newFile("rest", "clip");
    this.documents[file] = serializeClip({ tracks: rest }, file, { registry: this.registry });
    const first = paths.get(defaultActions[0]?.gotoAndPlay ?? "") ?? [...paths.values()][0];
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
    const { frameRate } = this;
    const what = (more: string) => `animation "${raw.name}", ${more}`;
    if (playTimes > 1)
      this.fail(`animation "${raw.name}"`, `it plays once, not ${playTimes} times`);
    const loops = playTimes === 0;
    const length = round(Math.max(duration, 1) / frameRate);
    const frames: FrameTimes = { frameRate, length, loops };
    const tracks: Record<string, TrackDoc> = {};
    const add = (path: string, track: TrackDoc | undefined) => {
      if (track) tracks[path] = track;
    };
    for (const timeline of raw.bone ?? []) {
      const at = what(`bone "${timeline.name}"`);
      const { part, rest } = this.boneAt(timeline.name, at);
      const {
        translateFrame: moves = [],
        rotateFrame: turns = [],
        scaleFrame: scales = [],
      } = timeline;
      if (timeline.frame) this.fail(at, "frames of an older format were left out");
      if (timeline.offset || (timeline.scale ?? 1) !== 1) {
        this.fail(at, "the offset and scale of its time were left out");
      }
      if (turns.some(({ skew = 0 }) => Math.abs(detSin(skew * DEG)) > VISIBLE)) {
        this.fail(at, "its skew is not animated");
      }
      const curve = (
        field: keyof Local,
        of: readonly RawFrame[],
        value: (frame: RawFrame, i: number) => number,
      ) =>
        add(
          `${part}:Transform2D.${field}`,
          numberTrack(of, of.map(value), rest[field], frames, (m) => this.fail(at, m)),
        );
      curve("x", moves, ({ x = 0 }) => rest.x + x);
      curve("y", moves, ({ y = 0 }) => rest.y + y);
      const angles = anglesOf(turns);
      curve("rotation", turns, (_, i) => rest.rotation + (angles[i] as number));
      curve("scaleX", scales, ({ x = 1 }) => rest.scaleX * x);
      curve("scaleY", scales, ({ y = 1 }) => rest.scaleY * y);
    }
    for (const timeline of raw.slot ?? []) {
      const at = what(`slot "${timeline.name}"`);
      const slot = this.slots.find((s) => s.name === timeline.name);
      if (!slot) continue;
      const { displayFrame: switches = timeline.frame ?? [], colorFrame: colors = [] } = timeline;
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
        add(`${part}:${component}.tint`, this.tintTrack(colors, tintOf(slot.color), at));
      }
      for (const frame of colors) this.checkColor(at, colorOf(frame));
    }
    this.addOrder(raw, tracks);
    for (const { name, slot, skin, frame = [] } of raw.ffd ?? []) {
      const display = this.slots
        .find((s) => s.name === slot)
        ?.displays.find((d) => d.raw.name === name);
      const mesh = display && this.meshes.get(display.raw);
      const hz = this.options.bakeDeformationHz;
      if (
        display &&
        mesh &&
        frame.length &&
        hz !== undefined &&
        (!skin || skin === (this.defaultSkin()?.name || "default"))
      ) {
        const path = display.part + ":SkinnedMesh2D.skin";
        if (tracks[path]) throw new Error(what("duplicate deformation of " + name));
        tracks[path] = this.bakeMesh(what(name), mesh.doc, mesh.place, frame, frames, hz);
        continue;
      }
      this.fail(what(`slot "${slot}"`), `the deformation of the mesh "${name}" was left out`);
    }
    for (const { name, frame = [] } of raw.ik ?? []) {
      const constraint = this.raw.ik?.find((ik) => ik.name === name);
      const tip = constraint && this.bones.get(constraint.bone);
      const at = what('ik "' + name + '"');
      if (!tip || !constraint || !this.entities[tip.id]?.["IkChain2D"]) {
        this.fail(at, "its changes were left out");
        continue;
      }
      const weights = frame.map((k) => Math.round((k.weight ?? 1) * 100) / 100);
      add(
        tip.part + ":IkChain2D.weight",
        numberTrack(frame, weights, constraint.weight ?? 1, frames, (m) => this.fail(at, m)),
      );
      if (constraint.chain)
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
    const cues: { time: number; name: string }[] = [];
    // DragonBones merges main, bone, then slot actions, preserving source order at equal times.
    const timelines = [
      raw.frame ?? [],
      ...(raw.bone ?? []).map((b) => b.frame ?? []),
      ...(raw.slot ?? []).map((s) => s.displayFrame ?? s.frame ?? []),
    ];
    const actions = timelines
      .flatMap((frames) => timed(frames, frameRate))
      .sort((a, b) => a.time - b.time);
    for (const { time, frame } of actions) {
      if (frame.event) cues.push({ time, name: frame.event });
      if (frame.sound) cues.push({ time, name: "sound:" + frame.sound });
      for (const { name } of frame.events ?? []) cues.push({ time, name });
      for (const { type = 0, name = "" } of frame.actions ?? []) {
        const kind = typeof type === "string" ? type.toLowerCase() : type;
        if (kind === 10 || kind === "frame") cues.push({ time, name });
        else if (kind === 11 || kind === "sound") cues.push({ time, name: "sound:" + name });
        else
          this.fail(
            'animation "' + raw.name + '"',
            'the action "' + name + '" at ' + time + " s was left out; add it to the clip",
          );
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
      length,
      ...(loops && { loop: "loop" as const }),
      tracks,
      ...(Object.keys(markers).length && { markers }),
      ...(local?.sounds && { sounds: local.sounds }),
    };
  }

  private bakeMesh(
    at: string,
    doc: SkinDoc,
    place: Mat2d,
    frames: readonly RawFrame[],
    timing: FrameTimes,
    hz: number,
  ): TrackDoc<string> {
    const vertices = Object.entries(doc.vertices);
    const samples = Math.ceil(timing.length * hz);
    this.bakedVertices += vertices.length * (samples + 1);
    if (
      !Number.isInteger(hz) ||
      hz < 1 ||
      hz > 240 ||
      !Number.isFinite(samples) ||
      samples > 10000 ||
      this.bakedVertices > 1000000 ||
      frames.length * vertices.length > 1000000
    )
      throw new Error(at + ": invalid bake rate or deformation budget exceeded");
    for (const frame of frames) {
      const { offset = 0, vertices: values = [] } = frame;
      if (
        !Number.isInteger(offset) ||
        offset < 0 ||
        offset + values.length > vertices.length * 2 ||
        !values.every(Number.isFinite)
      )
        throw new Error(at + ": invalid deform offsets");
    }
    const curves = Array.from({ length: vertices.length * 2 }, (_, i) => {
      const values = frames.map((f) => f.vertices?.[i - (f.offset ?? 0)] ?? 0);
      const track = numberTrack(frames, values, 0, timing, (m) => this.fail(at, m));
      if (!track) return undefined;
      const keys = Object.entries(track.keys)
        .map(([time, value]): CurveKey => ({
          time: Number(time),
          ease: "linear",
          ...(typeof value === "number" ? { value } : value),
        }))
        .sort((a, b) => a.time - b.time);
      return new Curve(timing.loops ? wrapKeys(keys, timing.length) : keys, false, 1);
    });
    const keys: Record<number, string> = {};
    const unique = new Map<string, string>();
    let previous: string | undefined;
    for (let i = 0; i <= samples; i++) {
      const time = round(Math.min(timing.length, i / hz));
      const posed = Object.fromEntries(
        vertices.map(([id, vertex], v) => {
          const x = curves[v * 2]?.sample(time) ?? 0,
            y = curves[v * 2 + 1]?.sample(time) ?? 0;
          return [
            id,
            {
              ...vertex,
              x: round(vertex.x + place.a * x + place.c * y),
              y: round(vertex.y + place.b * x + place.d * y),
            },
          ];
        }),
      );
      const text = serializeSkin({ ...doc, vertices: posed }, at);
      let file = unique.get(text);
      if (!file) {
        file = this.newFile(at + "-" + i, "skin");
        this.documents[file] = text;
        unique.set(text, file);
      }
      if (file !== previous) keys[time] = file;
      previous = file;
    }
    return { keys };
  }

  private tintTrack(
    colors: readonly RawFrame[],
    rest: string,
    at: string,
  ): TrackDoc<string> | undefined {
    const tints = colors.map((frame) => tintOf(colorOf(frame)));
    if (tints.every((tint) => tint === rest)) return undefined;
    if (colors.some(({ curve, tweenEasing }) => curve || tweenEasing)) {
      this.fail(at, "its colour changes linearly");
    }
    const keys: Record<string, string | { value: string; ease: "step" }> = {};
    for (const { time, frame, index } of seen(colors, this.frameRate)) {
      const value = tints[index] as string;
      const tweens = frame.curve !== undefined || typeof frame.tweenEasing === "number";
      keys[time] = tweens ? value : { value, ease: "step" };
    }
    return { keys };
  }

  private addOrder({ zOrder }: RawAnimation, tracks: Record<string, TrackDoc>): void {
    const frames = zOrder?.frame ?? [];
    const orders = frames.map(({ zOrder: moves = [] }) => orderAfter(moves, this.slots.length));
    this.slots.forEach(({ displays, zIndex }, i) => {
      const values = orders.map((order) => order.indexOf(i));
      const track = switchTrack(frames, values, zIndex, this.frameRate);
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

const sameTransform = (a: RawTransform = {}, b: RawTransform = {}): boolean =>
  (["x", "y", "skX", "skY", "scX", "scY"] as const).every((key) => {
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
    if (i > 0 && turns === 0) angle -= turn * Math.round((angle - before) / turn);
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
