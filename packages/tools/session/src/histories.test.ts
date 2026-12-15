import { expect, spyOn, test } from "bun:test";
import { readdirSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { defineComponent, eid, f32, fixedArray, i32, u8 } from "@takten/ecs";
import {
  assetUses,
  codeUses,
  CommandError,
  EditSession,
  type DataKind,
  type DataRoot,
  type Source,
} from "@takten/commands";
import {
  ComponentRegistry,
  DocumentError,
  parseDocument,
  resolveDocument,
  serializeDocument,
  type DocumentSet,
  type SourceDocument,
} from "@takten/scene";
import type { Replaced } from "@takten/tools-host";
import { Transform2D } from "@takten/transform";

import { NotSavedError, OutdatedError, ProjectDocuments, type DiskConflict } from "./documents";
import { ProjectFiles } from "./files";
import { SessionHub } from "./hub";
import type { ServerMessage, SessionRequest } from "./protocol";

/*
 * Histories of a person, an agent and somebody who writes the files. The model knows nothing of how versions are merged. It
 * only looks at the single values of the files, and remembers which of them the other side has written:
 *
 * - The editor may have another one than that only if the person was asked and said so, if somebody changed it after the
 *   editor had it, or if it is a question now. And so nothing else can be saved over it.
 * - What is taken from the disk replaces nothing that was not on the disk.
 * - Nobody is asked about what was only saved here.
 *
 * Much of it happens while the project waits for the disk: before a file is written, and after that but before the project
 * knows it. Some writes fail. Two prefabs that others use get other names and folders, which the model does not tell apart.
 * So do two pictures that the map names, also as keys.
 *
 * HISTORIES=3000 bun test src/histories.test.ts runs more of them, SEED=n the one with this number, or those from it on.
 */

const ROOM = "scenes/room.scene";
const LAMP = "prefabs/lamp.prefab";
const BULB = "prefabs/bulb.prefab";
const UNIT = "prefabs/unit.prefab";
const DARK = "prefabs/dark.prefab";
const MAP = "assets/cave.map.json";
const STEPS = 35;
/** Somebody else has put a folder in the place of a file. Nobody may look into some of them. */
const FOLDER = "/";
const NO_SPACE = "no space left";

/** The prefabs and pictures that get other names, wherever they are. */
const NAMES = /\bprefabs\/(?:rack\d+\/)?(lamp|bulb)\d*\b/g;
const withoutNames = (text: string) => text.replace(NAMES, "prefabs/$1");
const isRenamed = (file: string) => [LAMP, BULB].includes(withoutNames(file));
const prefabOf = (file: string) => file.slice(0, -".prefab".length);

const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(defineComponent("Health", { max: i32(10), armor: i32(0) }))
  .register(defineComponent("Link", { target: eid(), weight: f32(1) }))
  .register(defineComponent("Way", { count: u8(0), xs: fixedArray(f32(0), 4) }));

/** How the map names the pictures now. */
let pictures: readonly string[] = [];
const PICTURES = ["prefabs/rack3/lamp.png", "prefabs/rack4/bulb.png"];

interface TileMap {
  readonly first: string;
  readonly sign: string;
  readonly uses: Readonly<Record<string, number>>;
  readonly layers: readonly {
    readonly name: string;
    readonly chunks: Readonly<Record<string, readonly string[]>>;
  }[];
}

const mapKind: DataKind = {
  suffix: ".map.json",
  normalize(raw, file) {
    const { first, layers } = raw as Partial<TileMap>;
    const names = Array.isArray(layers) ? layers.map(({ name }) => name) : [];
    if (names.includes(first as string) && new Set(names).size === names.length) {
      return raw as DataRoot;
    }
    throw new DocumentError({
      issues: [{ file, path: "", message: "each layer has a name, `first` too" }],
    });
  },
  serialize: (data) => `${JSON.stringify(data, null, 2)}\n`,
  assets(data) {
    const { sign, uses } = data as unknown as TileMap;
    const keys = Object.keys(uses).map(
      (asset) => ({ path: ["uses", asset], asset, key: true }) as const,
    );
    return [{ path: ["sign"], asset: sign }, ...keys];
  },
};
const authoring = { registry, dataKinds: [mapKind] };

const START: Readonly<Record<string, object>> = {
  "prefabs/rack1/lamp.prefab": {
    root: "post",
    entities: { post: { Health: { max: 3 } }, glass: { parent: "post", Transform2D: { y: 4 } } },
  },
  "prefabs/rack2/bulb.prefab": { root: "bulb", entities: { bulb: { Health: { max: 1 } } } },
  [UNIT]: {
    root: "body",
    entities: {
      body: { Transform2D: { x: 10, y: 20 }, Health: {} },
      arm: { parent: "body", Transform2D: { x: 5 }, Health: { max: 4 } },
      hand: { parent: "arm", Transform2D: { x: 6 } },
      light: { parent: "arm", prefab: "prefabs/rack1/lamp" },
      spare: { parent: "body", prefab: "prefabs/rack2/bulb" },
    },
  },
  [DARK]: { base: "prefabs/unit", overrides: { body: { Health: { armor: 5 } } } },
  [ROOM]: {
    entities: {
      a: { Transform2D: { x: 1, y: 2 }, Health: { max: 5 }, Way: { count: 2 } },
      b: { parent: "a", Transform2D: { x: 3 }, Link: { target: "a" } },
      c: { Health: {} },
      unit: { prefab: "prefabs/unit", overrides: { body: { Transform2D: { x: 100 } } } },
      dark: { prefab: "prefabs/dark" },
      bulb: { prefab: "prefabs/rack2/bulb" },
    },
  },
  [MAP]: {
    first: "floor",
    sign: "prefabs/rack3/lamp.png",
    uses: { "prefabs/rack3/lamp.png": 1, "prefabs/rack4/bulb.png": 2 },
    layers: [
      { name: "floor", chunks: { "0,0": ["1 1", "1 2"], "1,0": ["3 3"] } },
      { name: "walls", chunks: { "0,0": [". 4", "4 ."] } },
    ],
  },
};

const isData = (file: string) => file === MAP;
const parse = (file: string, text: string): SourceDocument | DataRoot =>
  isData(file) ? mapKind.normalize(JSON.parse(text), file) : parseDocument(text, file, registry);
const textOf = (file: string, content: SourceDocument | DataRoot) =>
  isData(file)
    ? mapKind.serialize(content as DataRoot)
    : serializeDocument(content as SourceDocument, file, registry);

/** Every single value of a file, by its keys. How long a list is counts as one. */
type Values = ReadonlyMap<string, unknown>;
const SEPARATOR = " > ";
const keyOf = (path: readonly string[]) => withoutNames(path.join(SEPARATOR));

/** An entity, or a component of one, is something even without values. What only holds changes of a prefab is not. */
const THING = /^entities > [^>]+$|(?:^entities|\badded) > [^>]+ > [A-Z]\w*$|^layers\b/;

function valuesOf(content: unknown, at: readonly string[] = []): Map<string, unknown> {
  if (content === undefined) return new Map();
  const key = keyOf(at);
  if (typeof content === "string") return new Map([[key, withoutNames(content)]]);
  if (typeof content !== "object" || content === null) return new Map([[key, content]]);
  const own: [string, unknown][] = Array.isArray(content)
    ? [[keyOf([...at, "length"]), content.length]]
    : THING.test(key)
      ? [[key, "there"]]
      : [];
  return new Map([
    ...own,
    ...Object.entries(content).flatMap(([name, value]) => [...valuesOf(value, [...at, name])]),
  ]);
}

const differences = (a: Values, b: Values) =>
  [...new Set([...a.keys(), ...b.keys()])].filter((key) => a.get(key) !== b.get(key));

/** What an instance says about one entity of its prefab is in three places, and with a longer id for one in another instance. */
const subject = (key: string) => {
  const parts = key.split(SEPARATOR);
  const isLayer = (part = "") => /^(?:overrides|added|removed)$/.test(part);
  return parts
    .map((part, i) => {
      if (isLayer(part)) return "*";
      return isLayer(parts[i - 1]) ? part.replaceAll("/", `${SEPARATOR}*${SEPARATOR}`) : part;
    })
    .join(SEPARATOR);
};
/** The value is at the place, in it, or what holds it. */
function isAbout(place: readonly string[], key: string): boolean {
  const [a, b] = [`${subject(keyOf(place))}${SEPARATOR}`, `${subject(key)}${SEPARATOR}`];
  return place.length === 0 || a.startsWith(b) || b.startsWith(a);
}
const isAsked = (conflict: DiskConflict | undefined, key: string) =>
  conflict !== undefined &&
  (conflict.places.length === 0 || conflict.places.some(({ path }) => isAbout(path, key)));

function problemsOf(documents: DocumentSet, file: string, content: SourceDocument): string[] {
  const all = new Map(documents).set(file, content);
  return resolveDocument(all, registry, file)
    .diagnostics.filter((d) => d.file === file && d.code !== "shadowed-component")
    .map(({ code, path, message }) => withoutNames(`${code} ${path} ${message}`));
}

class Random {
  constructor(private state: number) {}
  readonly below = (end: number): number => {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % end;
  };
  readonly one = <T>(list: readonly T[]): T => list[this.below(list.length)] as T;
  readonly chance = (percent: number): boolean => this.below(100) < percent;
}

/** Values are mostly different from all others, and sometimes the same on both sides. */
let fresh = 100;
const number = (random: Random) => (random.chance(25) ? 1 + random.below(3) : ++fresh);

function randomCommand(
  session: EditSession,
  file: string,
  random: Random,
): readonly [string, object] {
  const { one, below, chance } = random;
  if (isData(file)) {
    const map = session.data.get(file) as unknown as TileMap;
    const at = below(map.layers.length);
    const layer = map.layers[at] as TileMap["layers"][number];
    const chunk = one(["0,0", "1,0", "2,0"]);
    const rows = layer.chunks[chunk] ?? [];
    const row = `${number(random)} ${one([".", "1", "2"])}`;
    const set = (path: readonly (string | number)[], value?: unknown) =>
      ["data.set", { file, path: path.map(String), value }] as const;
    const picture = one(pictures);
    const isPicture = (name: string) => withoutNames(name) === withoutNames(picture);
    const use = ["uses", Object.keys(map.uses).find(isPicture) ?? picture];
    return one([
      set(use, number(random)),
      set(use, number(random)),
      set(use),
      set(["sign"], picture),
      rows.length > 0
        ? set(["layers", at, "chunks", chunk, below(rows.length)], row)
        : set(["layers", at, "chunks", chunk], [row]),
      set(["layers", at, "chunks", chunk], chance(50) ? [...rows, row] : rows.slice(1)),
      set(["layers", at, "chunks", chunk]),
      set(["layers", at, "name"], `layer${number(random)}`),
      set(["first"], layer.name),
      set(
        ["layers"],
        chance(50)
          ? [...map.layers, { name: `layer${number(random)}`, chunks: {} }]
          : map.layers.slice(0, -1),
      ),
    ]);
  }
  const { entities } = session.resolve(file);
  const lamp = prefabOf(one([...session.documents.keys()].filter(isRenamed)));
  const ids = [...entities.keys()];
  if (ids.length === 0) return ["entity.create", { file, entity: "a", components: {} }];
  const entity = one(ids);
  const own = entity.split("/")[0] as string;
  const components = Object.keys(entities.get(entity)?.components ?? {});
  const component = components.length > 0 && chance(80) ? one(components) : one(["Health", "Link"]);
  const value = number(random);
  const fields = {
    Transform2D: { [one(["x", "y"])]: value },
    Health: { [one(["max", "armor"])]: value },
    Link: chance(60) ? { target: one(ids) } : { weight: value },
    Way: { xs: { [one(["01", "02"])]: value } },
  }[component] as object;
  const at = { file, entity, component };
  const set = ["component.set", { ...at, fields }] as const;
  const name = `n${below(4)}`;
  return one<readonly [string, object]>([
    set,
    set,
    set,
    set,
    set,
    set,
    ["component.add", { ...at, fields }],
    ["component.remove", at],
    ["override.revert", at],
    ["override.apply", at],
    ["entity.delete", { file, entity }],
    ["entity.delete", { file, entity: own }],
    ["entity.reparent", { file, entity, parent: one([...ids, null]) }],
    ["entity.rename", { file, entity: own, to: name }],
    ["entity.create", { file, entity: name, parent: one([...ids, null]), components: {} }],
    ["prefab.instantiate", { file, entity: name, prefab: lamp, parent: one(ids) }],
    ["prefab.makeLocal", { file, entity: own }],
    ["prefab.extract", { file, entity, prefab: `prefabs/${name}` }],
  ]);
}

const isUnreadable = (text: string | undefined) =>
  text === undefined || text === "{" || text === FOLDER;

interface Written {
  readonly value: unknown;
  /** The steps that the answers against it go with: each holds while that is in effect. Null for one that stays. */
  readonly answers: (number | null)[];
}
type Foreign = Map<string, Written>;

/** What others do while the project waits. */
interface Meanwhile {
  /** Something else than failing writes. */
  isDisturbed: boolean;
  readonly failed: Set<string>;
  readonly answers: Promise<unknown>[];
  drag: (() => void) | null;
}

class History {
  readonly trace: string[] = [];
  readonly seen = {
    steps: 0,
    merged: 0,
    places: 0,
    whole: 0,
    answered: 0,
    refused: 0,
    undone: 0,
    meanwhile: 0,
    failed: 0,
    renamed: 0,
    folders: 0,
    unwaited: 0,
    taken: 0,
  };
  /** What is on disk. */
  private readonly disk = new Map<string, string>();
  /** What the session has last read. */
  private readonly read = new Map<string, string>();
  /** The values that somebody else wrote, and nobody since. */
  private readonly foreign = new Map<string, Foreign>();
  /** Those that were last dealt with: the editor has had them, or the person did not want them. */
  private readonly known = new Map<string, Foreign>();
  /** All that the person did not want: each answer holds while its step is in effect, also if there was a later one. */
  private readonly rejected = new Map<string, Map<string, Written[]>>();
  /** What was on disk when the person wanted their own version of a deleted or broken file, until a step after it. */
  private readonly unwanted = new Map<string, { text: string | undefined; until?: number }>();
  /** Every version that was on disk since the last save, with the saved one. */
  private readonly versions = new Map<string, Values[]>();
  /** Those before. */
  private readonly older = new Map<string, Values[]>();
  /** The values that somebody else wrote, and no save since. */
  private readonly others = new Map<string, Set<string>>();
  /** What could not be read before it was last read. */
  private readonly wasUnreadable = new Set<string>();
  /** Files that were not valid on disk after the last step, maybe only together with others. */
  private readonly invalid = new Set<string>();
  /**
   * Files that nobody could read when they were last agreed on: there is nothing to compare place by place. So it is until a
   * step after it, and again without that one.
   */
  private readonly incomparable = new Map<string, { until?: number }>();
  /** What was in the editor before the last change. */
  private last: ReadonlyMap<string, unknown> = new Map();
  private failure: unknown = null;
  /** Per-file old names on disk from outside writes or undo of unrecorded outside refs, cleared on save. */
  private readonly staleByFile = new Map<string, Set<string>>();
  /** Per-file stale names that were on disk at a reopen. The new session has them from there, so its saves keep them. */
  private readonly forgottenByFile = new Map<string, Set<string>>();
  /** History entry id that moved each old name away, for commands queued before rename committed. */
  private readonly movedAwayAt = new Map<string, number>();
  private wasClientOrOutsideDisturbed = false;
  private hub!: SessionHub;
  private me!: Source;
  private agent!: Source;
  private request!: (request: SessionRequest) => Promise<string | null>;
  private sendAs!: (source: Source, request: SessionRequest) => Promise<string | null>;
  private meanwhile: Meanwhile | null = null;
  private isRenaming = false;
  private hasWritten = false;
  /** What the rename has written and could not take back. */
  private readonly stuck = new Set<string>();
  /** What could be written since the project began to: the values of each file, and those on disk that may go. */
  private readonly writable = new Map<string, { texts: Values[]; keys: Set<string> }>();

  private constructor(
    private readonly root: string,
    private readonly random: Random,
    private project: ProjectDocuments,
    private readonly isAboutSteps: boolean,
  ) {}

  static async start(root: string, seed: number): Promise<History> {
    for (const [file, content] of Object.entries(START)) {
      await Bun.write(join(root, file), textOf(file, parse(file, JSON.stringify(content))));
    }
    pictures = PICTURES;
    for (const picture of PICTURES) await Bun.write(join(root, "assets", picture), picture);
    const history = new History(root, new Random(seed), await History.open(root), seed % 5 === 4);
    await history.begin();
    return history;
  }

  private static open(root: string): Promise<ProjectDocuments> {
    return ProjectDocuments.open(
      { root, assetsDir: join(root, "assets") },
      authoring,
      () => undefined,
    );
  }

  private async begin(): Promise<void> {
    for (const files of [
      this.disk,
      this.read,
      this.foreign,
      this.known,
      this.rejected,
      this.unwanted,
      this.versions,
      this.older,
      this.others,
      this.staleByFile,
      this.movedAwayAt,
    ])
      files.clear();
    this.connect();
    for (const file of await this.onDisk()) {
      const text = await Bun.file(join(this.root, file)).text();
      this.disk.set(file, text);
      this.read.set(file, text);
      this.versions.set(file, [this.valuesIn(file, text)]);
    }
  }

  private connect(): void {
    this.hub?.dispose();
    this.hub = new SessionHub(this.project, (error) => {
      throw error;
    });
    const replies = new Map<number, string | null>();
    const client = (kind: "user" | "agent") => {
      let source: Source | undefined;
      const send = (message: ServerMessage) => {
        if (message.type === "hello") source = message.source;
        if (message.type === "reply") replies.set(message.id, message.error && message.error.code);
      };
      return { ...this.hub.connect(send, { kind, id: null }), source: source as unknown as Source };
    };
    const me = client("user");
    const agent = client("agent");
    [this.me, this.agent] = [me.source, agent.source];
    let last = 0;
    this.sendAs = async (source, request) => {
      const id = ++last;
      const target = source === this.me ? me : agent;
      await target.receive(JSON.stringify({ id, request }));
      return replies.get(id) ?? null;
    };
    this.request = (request) => this.sendAs(this.me, request);
    const { session } = this.project;
    const everything = () => new Map([...session.documents, ...session.data]);
    this.last = everything();
    session.subscribe(({ kind, source, moves, entry }) => {
      const after = new Map(moves.map(({ from, to }) => [from, to]));
      pictures = pictures.map((name) => (after.get(`assets/${name}`) ?? `assets/${name}`).slice(7));
      for (const { from, to } of moves) {
        for (const files of [
          this.disk,
          this.read,
          this.foreign,
          this.known,
          this.rejected,
          this.unwanted,
          this.versions,
          this.older,
          this.others,
          this.staleByFile,
          this.forgottenByFile,
        ] as Map<string, unknown>[]) {
          if (files.has(from)) files.set(to, files.get(from));
          files.delete(from);
        }
      }
      if (source === "file:disk") {
        if (kind !== "commit") return;
        try {
          this.checkTaken(new Set(entry?.ops.map((op) => op.file)));
        } catch (error) {
          this.failure ??= error;
        }
      }
      this.last = everything();
    });
  }

  async dispose(): Promise<void> {
    this.hub.dispose();
    for (const [file, text] of this.disk) if (text === FOLDER) await this.removeFolder(file);
    await rm(this.root, { recursive: true, force: true });
  }

  private async removeFolder(file: string): Promise<void> {
    const path = join(this.root, file);
    await chmod(path, 0o755);
    await rm(path, { recursive: true });
  }

  private onDisk(): Promise<string[]> {
    return Array.fromAsync(
      new Bun.Glob("{scenes,prefabs,assets}/**/*.{json,scene,prefab}").scan(this.root),
    );
  }

  private valuesIn(file: string, text: string | undefined): Values {
    if (text === undefined) return new Map();
    try {
      return valuesOf(parse(file, text));
    } catch {
      return new Map([["broken", text]]);
    }
  }

  private content = (file: string) =>
    this.project.session.documents.get(file) ?? this.project.session.data.get(file);
  private conflictIn = (file: string) =>
    this.project.state.conflicts.find((conflict) => conflict.file === file);
  private get files(): string[] {
    const { documents, data } = this.project.session;
    return [...new Set([...documents.keys(), ...data.keys(), ...this.disk.keys()])].sort();
  }

  private log(what: string, details: unknown = ""): void {
    this.trace.push(`${what} ${typeof details === "string" ? details : JSON.stringify(details)}`);
  }

  /** Everything else that is thrown is a failure. */
  private async attempt(action: () => unknown): Promise<unknown> {
    try {
      await action();
      return null;
    } catch (error) {
      const isRefused =
        error instanceof CommandError ||
        error instanceof OutdatedError ||
        error instanceof NotSavedError ||
        (this.meanwhile && String(error).includes(NO_SPACE));
      if (!isRefused) throw error;
      this.log("  refused:", String(error).slice(0, 200));
      return error;
    }
  }

  /** A change of a value that the editor had, e.g. by somebody who typed over it. */
  private isDeliberate(file: string, key: string, value: unknown): boolean {
    return this.project.session.history.some(
      ({ applied, source, ops }) =>
        applied &&
        source !== "file:disk" &&
        ops.some((op) => {
          if (withoutNames(op.file) !== withoutNames(file)) return false;
          const [before, after] = [valuesOf(op.before, op.path), valuesOf(op.after, op.path)];
          const isIn = `${key}${SEPARATOR}`.startsWith(`${keyOf(op.path)}${SEPARATOR}`);
          const holds = op.path.length === 0 || isIn || before.has(key) || after.has(key);
          return holds && before.get(key) === value && after.get(key) !== value;
        }),
    );
  }

  /** A step here has made the thing, so it is not the one that the other side has made with the same name. */
  private isMadeHere(file: string, key: string): boolean {
    return this.project.session.history.some(
      ({ id, source, reverts, ops }) =>
        source !== "file:disk" &&
        reverts === undefined &&
        this.isApplied(id) &&
        ops.some(
          (op) =>
            withoutNames(op.file) === withoutNames(file) &&
            keyOf(op.path) === key &&
            op.before === undefined,
        ),
    );
  }

  private isUnwanted(file: string, text: string | undefined): boolean {
    const answer = this.unwanted.get(file);
    const isOver = answer?.until !== undefined && this.isApplied(answer.until);
    return answer !== undefined && answer.text === text && !isOver;
  }

  private isApplied(step: number): boolean {
    const { history } = this.project.session;
    return (
      history.some(({ id, applied }) => id === step && applied) &&
      !history.some(({ id, reverts }) => reverts === step && this.isApplied(id))
    );
  }

  /** The person does not want the value, and has not taken that back. */
  private isAnswered({ answers }: Written): boolean {
    return answers.some((step) => step === null || this.isApplied(step));
  }

  private overrule(file: string): void {
    const answer = this.unwanted.get(file);
    const until = this.project.session.history.at(-1)?.id;
    if (answer && until !== undefined) answer.until ??= until;
  }

  private noteComparable(file: string, text: string | undefined): void {
    if (isUnreadable(text)) this.incomparable.set(file, {});
    else if (this.isIncomparable(file)) {
      const { history } = this.project.session;
      const step = history.findLast((e) => e.applied && e.ops.some((op) => op.file === file));
      if (step) this.incomparable.set(file, { until: step.id });
      else this.incomparable.delete(file);
    }
  }

  private isIncomparable(file: string): boolean {
    const last = this.incomparable.get(file);
    return last !== undefined && (last.until === undefined || !this.isApplied(last.until));
  }

  /** Nothing of the other side is gone, and what is asked about is in the way of a save. */
  private check(): void {
    this.noteInvalid();
    for (const file of this.files) {
      const text = this.disk.get(file);
      if (this.read.get(file) !== text) continue;
      const editor = valuesOf(this.content(file));
      const conflict = this.conflictIn(file);
      if (!conflict) this.noteComparable(file, text);
      const onDisk = this.valuesIn(file, text);
      const left = differences(editor, onDisk);
      const others = [...(this.others.get(file) ?? [])];
      // A list that got longer is one value, and so is an entity that is an instance on one side only, or that both have added.
      const isOthers = others.some((key) =>
        isAsked(conflict, key.replace(/ > (?:length|prefab)$|(\badded > [^>]+) > parent$/, "$1")),
      );
      if (conflict && !isOthers && !onDisk.has("broken")) {
        throw new Error(`${file}: asks about what was saved here: ${left.join(", ")}`);
      }
      if (!conflict && !this.project.state.unsaved.includes(file) && left.length > 0) {
        throw new Error(`${file}: is not saved, and nobody says so: ${left.join(", ")}`);
      }
      if (this.isUnwanted(file, text)) continue;
      const known: Foreign = this.known.get(file) ?? new Map();
      this.known.set(file, known);
      for (const [key, written] of this.foreign.get(file) ?? []) {
        const { value } = written;
        if (this.isAnswered(written) || (editor.get(key) === value && !isAsked(conflict, key))) {
          known.set(key, written);
          continue;
        }
        if (
          isAsked(conflict, key) ||
          editor.get(key) === value ||
          this.isDeliberate(file, key, value)
        )
          continue;
        throw new Error(
          `${file}: "${key}" is ${String(value)} on disk, and nobody asks about ${String(editor.get(key))}`,
        );
      }
    }
  }

  /** Looks at what the project has just taken from the disk, and changes nothing of it. */
  private checkTaken(files: ReadonlySet<string>): void {
    const { session } = this.project;
    for (const file of files) {
      this.seen.merged++;
      this.overrule(file);
      const [was, is, disk] = [
        valuesOf(this.last.get(file)),
        valuesOf(this.content(file)),
        this.valuesIn(file, this.read.get(file)),
      ];
      const versions = [
        ...(this.versions.get(file) ?? []),
        // While there is nothing to compare with, undoing an edit of something saved leads to no question.
        ...(((this.wasUnreadable.has(file) || this.invalid.has(file)) && this.older.get(file)) ||
          []),
      ];
      // One that is not here can come back, and nothing is lost.
      for (const key of this.last.has(file) ? differences(was, is) : []) {
        const old = was.get(key);
        if (is.get(key) !== disk.get(key)) throw new Error(`${file}: "${key}" is from nowhere`);
        // A file that is new has no version without it.
        if (versions.length === 0 || versions.some((version) => version.get(key) === old)) continue;
        throw new Error(`${file}: "${key}" was ${String(old)} only here, and is gone`);
      }
      const [mine, text] = [this.content(file), this.read.get(file)];
      if (isData(file) || !mine || text === undefined) continue;
      // A prefab that is missing under its old name hides what is wrong below it.
      const now = (name: string, kind: string) =>
        this.prefabs().find((prefab) => withoutNames(prefab) === `prefabs/${kind}`) ?? name;
      const theirs = parse(file, text.replace(NAMES, now));
      const known = [this.last.get(file), theirs].flatMap((side) =>
        side ? problemsOf(session.documents, file, side as SourceDocument) : [],
      );
      const added = problemsOf(session.documents, file, mine as SourceDocument);
      expect(added.filter((problem) => !known.includes(problem))).toEqual([]);
    }
  }

  private edit(
    file = this.random.one([ROOM, ROOM, ROOM, MAP, MAP, UNIT, DARK]),
    source = this.random.chance(85) ? this.me : this.agent,
  ): void {
    const { session } = this.project;
    const { random } = this;
    if (!this.content(file)) return;
    const [name, input] = randomCommand(session, file, random);
    try {
      session.run(name, input, source);
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      return;
    }
    this.log(`${source} ${name}`, input);
  }

  /** Somebody else changes a file. Returns false if that was not possible. */
  private async outside(): Promise<void> {
    const { random } = this;
    const file = random.one([ROOM, ROOM, ROOM, MAP, MAP, UNIT, DARK]);
    await this.changeOutside(file);
    if (!this.meanwhile && random.chance(75)) await this.notice();
  }

  private async changeOutside(file: string): Promise<void> {
    const { random } = this;
    const text = this.disk.get(file);
    const what = random.below(100);
    let next: string | undefined;
    if (what < 4 && (file === ROOM || file === MAP)) next = undefined;
    else if (what < 8) next = "{";
    else if (what < 12) next = FOLDER;
    else if (what < 18 && !isUnreadable(text)) next = `${text?.trimEnd()}\n\n`;
    else {
      const editor = this.content(file);
      // Often what is here already, as if it had come from the same person.
      const valid = this.valuesIn(file, text).has("broken") ? undefined : text;
      const from = valid ?? (editor && textOf(file, editor));
      if (from === undefined) return;
      const content = parse(file, from);
      const { documents } = this.project.session;
      const other = new EditSession({
        registry,
        kinds: [mapKind],
        documents: isData(file)
          ? documents
          : new Map(documents).set(file, content as SourceDocument),
        data: isData(file) ? new Map([[file, content as DataRoot]]) : new Map(),
      });
      for (let left = 1 + random.below(3); left > 0; left--) {
        const [name, input] = randomCommand(other, file, random);
        if (name === "prefab.extract" || name === "override.apply") continue;
        try {
          other.run(name, input, "agent:other");
          this.log(`  outside ${name}`, input);
        } catch (error) {
          if (!(error instanceof CommandError)) throw error;
        }
      }
      const changed = other.documents.get(file) ?? other.data.get(file);
      next = changed && textOf(file, changed);
    }
    if (next === text) return;
    this.log(`outside ${file}`, next === undefined ? "deleted" : next.length < 9 ? next : "");
    const [was, is] = [this.valuesIn(file, text), this.valuesIn(file, next)];
    const foreign: Foreign = this.foreign.get(file) ?? new Map();
    const [saved] = this.versions.get(file) ?? [];
    // Somebody who writes what is here in place of a broken file has changed nothing.
    const isRepaired = isUnreadable(text);
    const editor = valuesOf(isRepaired ? this.content(file) : undefined);
    for (const key of isRepaired ? foreign.keys() : []) {
      if (is.get(key) === editor.get(key)) foreign.delete(key);
    }
    const others = this.others.get(file) ?? new Set();
    this.others.set(file, others);
    for (const key of differences(was, is)) {
      others.add(key);
      const isBack = saved !== undefined && saved.get(key) === is.get(key);
      const value = is.get(key);
      const last = this.known.get(file)?.get(key);
      const before = [
        ...(last ? [last] : []),
        ...(this.rejected.get(file)?.get(key) ?? []).filter((written) => this.isAnswered(written)),
      ];
      if (isBack || (isRepaired && editor.get(key) === value)) foreign.delete(key);
      // Nobody asks again if the disk goes back to it.
      else foreign.set(key, before.find((w) => w.value === value) ?? { value, answers: [] });
    }
    // Also if there was nothing in it.
    if (next === undefined) others.add("");
    // The values are without folders and numbers, but another picture is asked about.
    const sign = (of = "") => /"sign": (".*")/.exec(of)?.[1];
    if (sign(text) !== sign(next)) others.add("sign");
    this.foreign.set(file, foreign);
    this.versions.set(file, [...(this.versions.get(file) ?? []), is]);
    const path = join(this.root, file);
    if (next === undefined) this.disk.delete(file);
    else this.disk.set(file, next);
    if (text === FOLDER) await this.removeFolder(file);
    else if (next === undefined || next === FOLDER) await rm(path, { force: true });
    if (next === FOLDER) {
      this.seen.folders++;
      await mkdir(path);
      if (random.chance(50)) await chmod(path, 0);
    } else if (next !== undefined) await Bun.write(path, next);
  }

  private async notice(): Promise<void> {
    const { random } = this;
    const changed = this.files.filter((file) => this.disk.get(file) !== this.read.get(file));
    const files = random.chance(70) ? changed : changed.filter(() => random.chance(60));
    if (files.length === 0) return;
    this.log("notice", files);
    const isQuiet = (file: string) =>
      !this.project.state.unsaved.includes(file) && !this.conflictIn(file);
    const quiet = this.project.state.unsaved.length === 0 ? files.filter(isQuiet) : [];
    await this.project.filesChanged(files);
    for (const file of quiet) {
      // Without any edits there is nothing to ask, unless it cannot be read.
      expect(this.conflictIn(file)?.reason ?? "invalid").toBe("invalid");
    }
    for (const file of files) {
      const conflict = this.conflictIn(file);
      if (conflict) this.seen[conflict.places.length > 0 ? "places" : "whole"]++;
    }
  }

  /** A drag, with something that changes on disk while it lasts. */
  private async drag(): Promise<void> {
    const { random } = this;
    const { session } = this.project;
    if (!session.documents.has(ROOM)) return;
    const drag = session.begin(this.me, "drag");
    for (let left = 2; left > 0; left--) {
      const [name, input] = randomCommand(session, ROOM, random);
      await this.attempt(() => drag.run(name, input));
      this.log(`  drag ${name}`, input);
    }
    await this.outside();
    const ends = random.chance(70) ? "commit" : "bail";
    this.log("drag", ends);
    drag[ends]();
    await this.project.filesChanged([""]);
  }

  private async answer(): Promise<void> {
    const { random, project } = this;
    const conflict = random.one(project.state.conflicts);
    if (!conflict) return;
    const { file, places, version } = conflict;
    const keep = random.one(["editor", "disk"] as const);
    const seen = random.chance(50) ? places : places.filter(() => random.chance(40));
    const isWhole = seen.length === 0 || random.chance(10);
    const shown = this.content(file);
    // Nobody has told the person about it yet.
    if (!this.meanwhile && random.chance(20)) this.edit(file, this.agent);
    const wasRenaming = this.isRenaming;
    const [editor, steps] = [this.content(file), project.session.history.length];
    const isNew = this.disk.get(file) !== this.read.get(file);
    this.log(`answer ${keep} ${file}`, isWhole ? "whole" : seen.map(({ path }) => keyOf(path)));
    const error = await this.attempt(() =>
      isWhole
        ? project.resolveConflict(file, keep, version, this.me)
        : project.resolvePlaces(file, keep, seen, this.me),
    );
    const [is, disk] = [valuesOf(this.content(file)), this.valuesIn(file, this.read.get(file))];
    if (error) {
      this.seen.refused++;
      const own = project.session.history
        .slice(steps)
        .filter(
          (e) =>
            e.source === this.me &&
            (!wasRenaming ||
              (e.moves.length === 0 &&
                (e.diskMoves?.length ?? 0) === 0 &&
                (e.editorRefEdits?.size ?? 0) === 0 &&
                (e.diskRefEdits?.size ?? 0) === 0)),
        );
      expect(own).toEqual([]);
      if (!isNew) {
        if (wasRenaming) expect(valuesOf(this.content(file))).toEqual(valuesOf(editor));
        else expect(this.content(file)).toBe(editor);
      }
      return;
    }
    this.seen.answered++;
    if (isWhole && keep === "disk" && differences(valuesOf(shown), valuesOf(editor)).length > 0) {
      throw new Error(`${file}: an answer dropped edits that it was not about`);
    }
    const isChosen = (key: string) => isWhole || seen.some(({ path }) => isAbout(path, key));
    const changed = differences(valuesOf(editor), is);
    const other = changed.filter((key) => !isChosen(key) && !isNew);
    expect([keep === "editor" && !isNew ? changed : [], other]).toEqual([[], []]);
    if (keep === "disk") expect(differences(is, disk).filter(isChosen)).toEqual([]);
    const text = this.disk.get(file);
    if (keep === "disk") {
      this.overrule(file);
      if (!isData(file)) this.staleByFile.delete(file);
    } else if (isUnreadable(text)) this.unwanted.set(file, { text });
    const foreign: Foreign = this.foreign.get(file) ?? new Map();
    // A value on disk is also asked about if it was not foreign when it was written: somebody else wrote what was here, and
    // an undo made that an edit. The answer is against that value all the same.
    const own = disk.has("broken") ? [] : differences(is, disk).filter((key) => !foreign.has(key));
    const against = own.map((key): [string, Written] => [
      key,
      { value: disk.get(key), answers: [] },
    ]);
    for (const [key, value] of [...foreign, ...against]) {
      if (keep !== "editor" || !isChosen(key)) continue;
      const place = seen.find(({ path }) => !isWhole && isAbout(path, key))?.path;
      // It depends on the versions how large a place is.
      const thing = key
        .split(SEPARATOR)
        .slice(0, isData(file) ? 1 : 2)
        .join(SEPARATOR);
      const abouts = [key, place ? keyOf(place) : thing];
      for (const about of this.isIncomparable(file) ? [...abouts, null] : abouts) {
        const last = project.session.history.findLast(
          (entry) =>
            entry.applied &&
            entry.authored.some(
              (op) => op.file === file && (about === null || isAbout(op.path, about)),
            ),
        );
        value.answers.push(!last || last.source === "file:disk" ? null : last.id);
      }
      const rejected = this.rejected.get(file) ?? new Map<string, Written[]>();
      this.rejected.set(file, rejected.set(key, [...(rejected.get(key) ?? []), value]));
    }
  }

  private everything(): string {
    const { documents, data } = this.project.session;
    const { unsaved, conflicts } = this.project.state;
    return JSON.stringify([
      [...documents].sort(),
      [...data].sort(),
      unsaved.filter((file) => !this.conflictIn(file)),
      conflicts.map((conflict) => ({ ...conflict, steps: 0 })),
    ]);
  }

  private hasMoved(source: Source): boolean {
    return this.project.session.history.some((e) => e.source === source && e.moves.length > 0);
  }

  private contents(): string {
    const { documents, data } = this.project.session;
    return JSON.stringify([[...documents].sort(), [...data].sort()]);
  }

  private historySnapshot(): string {
    return JSON.stringify(
      this.project.session.history.map(({ id, source, label, applied, moves, ops }) => ({
        id,
        source,
        label,
        applied,
        moves,
        ops: ops.length,
      })),
    );
  }

  private renames(): string {
    const { history } = this.project.session;
    return JSON.stringify(
      history.filter(({ moves }) => moves.length > 0).map(({ id, applied }) => [id, applied]),
    );
  }

  /** Every file that is really there, with its text. */
  private async realFiles(): Promise<ReadonlyMap<string, string>> {
    const files = new Map<string, string>();
    const visit = async (folder: string) => {
      for (const item of readdirSync(join(this.root, folder), { withFileTypes: true })) {
        const path = folder + item.name;
        if (item.isFile()) files.set(path, await this.textThere(path));
        else if (!item.name.startsWith(".") && this.disk.get(path) !== FOLDER) {
          await visit(`${path}/`);
        }
      }
    };
    await visit("");
    return files;
  }

  /** What is on disk is what the model has seen written, taken back or changed by others, also if much went on meanwhile. */
  private async checkDisk(): Promise<void> {
    const known = [...this.disk].filter(([, text]) => text !== FOLDER);
    const assets = pictures.map((name) => `assets/${name}`);
    const real = [...(await this.realFiles())];
    expect(real.filter(([file]) => /\.(?:json|scene|prefab)$/.test(file)).sort()).toEqual(
      known.sort(),
    );
    expect(
      real
        .map(([file]) => file)
        .filter((file) => file.endsWith(".png"))
        .sort(),
    ).toEqual(assets.sort());
  }

  /** Runs a rename or rename undo/redo. One that fails leaves no trace, except for what the error names. */
  private async moving(
    action: () => Promise<unknown>,
    options: { readonly isTravel?: boolean; readonly mustRefuse?: boolean } = {},
  ): Promise<unknown> {
    const beforeNames = this.names();
    const allSynced = this.files.every((f) => this.disk.get(f) === this.read.get(f));
    const beforeSession = this.everything();
    const beforeContents = this.contents();
    const beforeHistory = this.historySnapshot();
    const beforeRenames = this.renames();
    const beforeDisk = await this.realFiles();
    this.stuck.clear();
    this.hasWritten = false;
    this.isRenaming = true;
    const error = await this.disturbed(15, async () => {
      await action();
    });
    this.isRenaming = false;

    if (options.mustRefuse && !this.wasClientOrOutsideDisturbed) {
      expect(error).not.toBeNull();
    }

    await this.checkDisk();
    const { stuck } = this;
    const known = new Set(this.names());
    // Also by an undo that somebody sent meanwhile, after a rename that went well.
    for (const file of stuck) {
      const left = (this.disk.get(file)?.match(NAMES) ?? []).filter((name) => !known.has(name));
      this.staleByFile.set(file, new Set([...(this.staleByFile.get(file) ?? []), ...left]));
    }
    if (error) {
      expect(this.renames()).toBe(beforeRenames);
      for (const file of stuck) {
        expect(error).toMatchObject({ code: "MOVE_FAILED" });
        expect((error as CommandError).issues.map((issue) => issue.file)).toContain(file);
        expect(String(error)).toContain(file);
      }
      if (!this.wasClientOrOutsideDisturbed && allSynced) {
        expect(this.contents()).toBe(beforeContents);
        expect(this.historySnapshot()).toBe(beforeHistory);
        const { unsaved, conflicts } = this.project.state;
        for (const file of stuck) {
          expect([unsaved.includes(file), conflicts.some((c) => c.file === file)]).toEqual([
            true,
            false,
          ]);
        }
        const others = (files: ReadonlyMap<string, string>) =>
          [...files].filter(([file]) => !stuck.has(file)).sort();
        expect(others(await this.realFiles())).toEqual(others(beforeDisk));
        if (stuck.size === 0) expect(this.everything()).toBe(beforeSession);
      }
      this.checkNames();
      return error;
    }

    const currentNames = new Set(this.names());
    const goneNames = beforeNames.filter((n) => !currentNames.has(n));
    const renameId = this.project.session.history.findLast((e) => e.moves.length > 0)?.id ?? 0;
    for (const gone of goneNames) this.movedAwayAt.set(gone, renameId);
    if (goneNames.length > 0 && (this.wasClientOrOutsideDisturbed || options.isTravel)) {
      for (const [file, text] of this.disk) {
        if (isUnreadable(text) || this.valuesIn(file, text).has("broken")) continue;
        const isUnnotifiedOrConflicted =
          this.disk.get(file) !== this.read.get(file) || this.conflictIn(file) !== undefined;
        if (!isUnnotifiedOrConflicted) continue;
        for (const [name] of text.matchAll(NAMES)) {
          if (!goneNames.includes(name)) continue;
          let set = this.staleByFile.get(file);
          if (!set) this.staleByFile.set(file, (set = new Set()));
          set.add(name);
        }
      }
    }
    this.checkNames();
    return null;
  }

  private prefabs(): string[] {
    return [...this.project.session.documents.keys()].filter(isRenamed).map(prefabOf);
  }

  private names(): string[] {
    return [...this.prefabs(), ...pictures.map((name) => name.slice(0, -".png".length))];
  }

  /** The lamp or the bulb gets another name, or its folder with all that is in it, or it goes where the other one is. */
  private async rename(): Promise<void> {
    const { random } = this;
    const [top, end, names] = random.chance(50)
      ? ["", ".prefab", this.prefabs()]
      : ["assets/", ".png", pictures.map((name) => name.slice(0, -".png".length))];
    const name = random.one(names);
    const folder = random.one([`prefabs/rack${++fresh}`, ...names.map((other) => dirname(other))]);
    const kind = withoutNames(name).slice("prefabs/".length);
    const [from, to] = random.chance(50)
      ? [top + dirname(name), top + folder]
      : [`${top}${name}${end}`, `${top}${folder}/${kind}${++fresh}${end}`];
    const source = random.chance(60) ? this.me : this.agent;
    this.log("rename", [from, to, source.split(":")[0]]);
    const allSynced = this.files.every((f) => this.disk.get(f) === this.read.get(f));
    let mustRefuse = false;
    if (allSynced && from !== to) {
      const editorUses = new Set(assetUses(this.project.session, from).map((u) => u.file));
      for (const file of this.files) {
        const text = this.disk.get(file);
        const isBroken =
          text !== undefined && (isUnreadable(text) || this.valuesIn(file, text).has("broken"));
        const hasConflict = this.conflictIn(file) !== undefined;
        if (!isBroken && !hasConflict) continue;
        const isMoving = file === from || file.startsWith(`${from}/`);
        const refsInEditor = editorUses.has(file);
        const refsInDisk =
          text !== undefined &&
          text !== FOLDER &&
          codeUses([{ file, text }], from, {
            assetsDir: "assets",
            isFolder: !from.endsWith(end),
          }).length > 0;
        if (isMoving || refsInEditor || refsInDisk) {
          mustRefuse = true;
          break;
        }
      }
    }
    const run = async () => {
      await this.project.run("asset.rename", { from, to }, source);
      // What a file still names there gets the new folder too.
      for (const byFile of [this.staleByFile, this.forgottenByFile]) {
        for (const set of byFile.values()) {
          const inside = [...set].filter((old) => top + dirname(old) === from);
          for (const old of inside) set.add(`${folder}/${basename(old)}`);
        }
      }
    };
    if (!(await this.moving(run, { mustRefuse }))) this.seen.renamed++;
  }

  private async undo(): Promise<void> {
    const { session } = this.project;
    const source = this.random.chance(85) ? this.me : this.agent;
    const before = this.everything();
    if (!session.canUndo(source)) return;
    this.log("undo", source.split(":")[0]);
    if (this.hasMoved(source)) {
      const error = await this.moving(() => this.project.undo(source), { isTravel: true });
      if (error) session.discardUndo(source);
      return;
    }
    if (await this.attempt(() => session.undo(source))) {
      expect(this.everything()).toBe(before);
      session.discardUndo(source);
      return;
    }
    this.seen.undone++;
    this.check();
    const after = this.everything();
    session.redo(source);
    expect(this.everything()).toBe(before);
    session.undo(source);
    expect(this.everything()).toBe(after);
  }

  private async undoStep(): Promise<void> {
    const { session } = this.project;
    const step = this.random.one(session.history.filter(({ applied }) => applied));
    if (!step) return;
    this.log("undoStep", [step.id, step.label]);
    const before = this.everything();
    if (await this.attempt(() => session.undoStep(step.id, this.me))) {
      expect(this.everything()).toBe(before);
    }
  }

  /** A step is taken back on its own while there is a question about it, and then more around the answer. */
  private async takeBack(): Promise<void> {
    const { random } = this;
    const { session } = this.project;
    const file = random.one([ROOM, MAP, UNIT]);
    const steps = session.history.length;
    this.edit(file, random.one([this.me, this.agent]));
    const [step] = session.history.slice(steps);
    if (!step) return;
    this.seen.taken++;
    await this.changeOutside(file);
    await this.notice();
    for (let last = step.id, left = 1 + random.below(3); left > 0; left--) {
      this.log("undoStep", last);
      const source = random.one([this.me, this.agent]);
      const next = session.history.length;
      await this.attempt(() => session.undoStep(last, source));
      last = session.history[next]?.id ?? last;
      this.check();
      if (this.project.state.conflicts.length > 0) await this.answer();
      this.check();
    }
    for (let left = random.below(5); left > 0; left--) await this.undo();
  }

  /** Notes what may be written now. */
  private noteWritable(): void {
    for (const file of this.files) {
      const now = this.writable.get(file) ?? { texts: [], keys: new Set() };
      this.writable.set(file, now);
      if (!this.conflictIn(file)) now.texts.push(valuesOf(this.content(file)));
      const isUnwanted = this.isUnwanted(file, this.disk.get(file));
      for (const [key, written] of this.foreign.get(file) ?? []) {
        if (isUnwanted || this.isAnswered(written) || this.isDeliberate(file, key, written.value)) {
          now.keys.add(key);
        }
      }
    }
  }

  /** The project is about to write a file. */
  async writes(file: string): Promise<void> {
    this.noteWritable();
    const { meanwhile, random } = this;
    if (!meanwhile) return;
    while (random.chance(50)) await this.disturb(meanwhile);
    // One that fails has to take back what it has written.
    if (!random.chance(this.isRenaming && this.hasWritten ? 60 : 20)) return;
    this.log("  fails", file);
    this.seen.failed++;
    meanwhile.failed.add(file);
    throw new Error(NO_SPACE);
  }

  /** The project has written a file, and does not know it yet. */
  async wrote(file: string, text: string | null): Promise<void> {
    const before = this.disk.get(file);
    const [was, is] = [this.valuesIn(file, before), this.valuesIn(file, text ?? undefined)];
    const changed = differences(was, is);
    // Nothing of it is left.
    if (isUnreadable(before))
      for (const files of [this.foreign, this.known, this.rejected]) files.get(file)?.clear();
    const writable = this.writable.get(file);
    if (this.isRenaming) expect(changed).toEqual([]);
    else if (!writable?.texts.some((values) => differences(values, is).length === 0)) {
      throw new Error(`${file}: that was not to be saved`);
    }
    this.hasWritten = true;
    this.others.get(file)?.delete("");
    for (const key of changed) {
      this.others.get(file)?.delete(key);
      if (this.foreign.get(file)?.has(key) && !writable?.keys.has(key)) {
        throw new Error(`${file}: "${key}" of the other side was overwritten`);
      }
      // All that is in a thing or a list goes with it.
      const holder = key.endsWith(`${SEPARATOR}length`) ? key.slice(0, -"length".length) : null;
      const inside = holder ?? `${key}${SEPARATOR}`;
      for (const values of [
        this.foreign.get(file),
        this.known.get(file),
        this.rejected.get(file),
      ]) {
        for (const other of values?.keys() ?? []) {
          if (other === key || other.startsWith(inside)) values?.delete(other);
        }
      }
    }
    for (const [key, { value }] of this.foreign.get(file) ?? []) {
      if (value !== "there" || !this.isMadeHere(file, key)) continue;
      for (const values of [this.foreign.get(file), this.known.get(file)]) values?.delete(key);
    }
    for (const files of [this.disk, this.read]) {
      if (text === null) files.delete(file);
      else files.set(file, text);
    }
    if (!this.isRenaming) {
      this.older.set(file, [...(this.older.get(file) ?? []), ...(this.versions.get(file) ?? [])]);
      this.versions.set(file, [is]);
      this.unwanted.delete(file);
      this.incomparable.delete(file);
      this.staleByFile.delete(file);
    }
    const { meanwhile, random } = this;
    while (meanwhile && random.chance(30)) await this.disturb(meanwhile);
  }

  /** A later file of the same rename could not be written. Sometimes the disk does not even take this one back. */
  async takesBack(file: string, old: Replaced): Promise<void> {
    try {
      if (this.random.chance(50)) throw new Error(NO_SPACE);
      await old.restore();
      this.read.set(file, await this.textThere(file));
    } catch (error) {
      this.log("  stays", file);
      this.stuck.add(file);
      throw error;
    }
    this.disk.set(file, await this.textThere(file));
  }

  private textThere(file: string): Promise<string> {
    return Bun.file(join(this.root, file)).text();
  }

  /** The project has read a file, or tried to. */
  hasRead(file: string): void {
    const text = this.disk.get(file);
    if (isUnreadable(this.read.get(file))) this.wasUnreadable.add(file);
    else this.wasUnreadable.delete(file);
    if (text === undefined) this.read.delete(file);
    else this.read.set(file, text);
  }

  /** Something that needs nobody to wait for the project. */
  private async disturb(meanwhile: Meanwhile): Promise<void> {
    const { random } = this;
    const { session } = this.project;
    // The answer of a person who sees what is there now.
    if (meanwhile.answers.length > 0) return;
    const source = random.one([this.me, this.agent]);
    const what = random.below(100);
    this.log("  meanwhile");
    this.seen.meanwhile++;
    meanwhile.isDisturbed = true;
    if (this.isRenaming) {
      if (what < 30) {
        const file = random.one([ROOM, ROOM, ROOM, MAP, MAP, UNIT, DARK]);
        const reqSource = random.chance(85) ? this.me : this.agent;
        if (this.content(file)) {
          const [name, input] = randomCommand(session, file, random);
          meanwhile.answers.push(
            this.sendAs(reqSource, { type: "run", name, input: JSON.parse(JSON.stringify(input)) }),
          );
        }
      } else if (what < 60) {
        this.log("undo", source.split(":")[0]);
        if (!this.hasMoved(source)) {
          meanwhile.answers.push(this.sendAs(source, { type: "undo" }));
        }
      } else if (what < 70) {
        const step = random.one(session.history.filter(({ applied }) => applied));
        if (step) {
          meanwhile.answers.push(this.sendAs(this.me, { type: "undoStep", step: step.id }));
        }
      } else if (what < 85) {
        await this.outside();
      } else if (what < 95) {
        meanwhile.answers.push(this.answer());
      } else if (session.documents.has(ROOM) && !session.openTransaction) {
        const [name, input] = randomCommand(session, ROOM, random);
        const ends = random.chance(70) ? "commit" : "bail";
        meanwhile.answers.push(
          (async () => {
            const b = await this.sendAs(this.agent, { type: "begin", label: "drag" });
            if (b !== null) return;
            await this.sendAs(this.agent, {
              type: "update",
              commands: [{ name, input: JSON.parse(JSON.stringify(input)) }],
            });
            await this.sendAs(this.agent, { type: ends });
          })(),
        );
      }
      this.noteWritable();
      this.noteInvalid();
      return;
    }
    if (what < 30) this.edit();
    else if (what < 60) {
      this.log("undo", source.split(":")[0]);
      if (!this.hasMoved(source)) await this.attempt(() => session.undo(source));
    } else if (what < 70) await this.undoStep();
    else if (what < 85) await this.outside();
    else if (what < 95) meanwhile.answers.push(this.answer());
    else if (session.documents.has(ROOM) && !session.openTransaction) {
      const drag = session.begin(this.agent, "drag");
      const [name, input] = randomCommand(session, ROOM, random);
      await this.attempt(() => drag.run(name, input));
      meanwhile.drag = () => drag[random.chance(70) ? "commit" : "bail"]();
    }
    this.noteWritable();
    this.noteInvalid();
  }

  private noteInvalid(): void {
    for (const file of this.files) {
      const isInvalid = this.conflictIn(file)?.reason === "invalid";
      this.invalid[isInvalid ? "add" : "delete"](file);
    }
  }

  /** Runs something that writes, sometimes while others go on. */
  private async disturbed(percent: number, action: () => Promise<void>): Promise<unknown> {
    this.writable.clear();
    const meanwhile: Meanwhile | null = this.random.chance(percent)
      ? { isDisturbed: false, failed: new Set(), answers: [], drag: null }
      : null;
    this.meanwhile = meanwhile;
    const error = await this.attempt(action);
    await Promise.all(meanwhile?.answers ?? []);
    if (meanwhile?.drag) {
      meanwhile.drag();
      await this.project.filesChanged([""]);
    }
    this.meanwhile = null;
    const isDisturbed = meanwhile?.isDisturbed ?? false;
    this.wasClientOrOutsideDisturbed = isDisturbed;
    if (!isDisturbed) {
      const { unsaved } = this.project.state;
      const left = unsaved.filter((file) => !this.conflictIn(file));
      if (!this.isRenaming) expect(left.filter((f) => !meanwhile?.failed.has(f))).toEqual([]);
      const refused = error instanceof NotSavedError ? error.files : [];
      expect(refused.filter((file) => !this.conflictIn(file))).toEqual([]);
      if (!error && !this.isRenaming) this.checkNames();
    }
    return error;
  }

  /** Every readable, parseable file on disk (including unsaved and conflicted ones) names only current or per-file stale assets. */
  private checkNames(): void {
    const current = new Set(this.names());
    for (const [file, text] of this.disk) {
      if (isUnreadable(text) || this.valuesIn(file, text).has("broken")) continue;
      const fileStale = this.staleByFile.get(file);
      const fileForgotten = this.forgottenByFile.get(file);
      for (const [name] of text.matchAll(NAMES)) {
        if (current.has(name)) continue;
        if (fileForgotten?.has(name)) continue;
        if (fileStale?.has(name)) {
          const canHoldStale =
            isData(file) ||
            this.conflictIn(file) !== undefined ||
            this.project.state.unsaved.includes(file) ||
            this.disk.get(file) !== this.read.get(file);
          if (canHoldStale) continue;
        }
        const movedStep = this.movedAwayAt.get(name);
        if (
          movedStep !== undefined &&
          isData(file) &&
          this.project.session.history.some(
            (e) =>
              e.applied &&
              e.id > movedStep &&
              e.source !== "file:disk" &&
              e.label !== "asset.rename" &&
              e.ops.some(
                (op) =>
                  op.file === file &&
                  (JSON.stringify(op.path).includes(name) ||
                    (op.after !== undefined && JSON.stringify(op.after).includes(name))),
              ),
          )
        ) {
          continue;
        }
        throw new Error(`${file}: names ${name} on disk, which is not there`);
      }
    }
  }

  private async save(): Promise<void> {
    this.log("save", this.project.state.unsaved);
    await this.disturbed(50, () => this.project.save());
  }

  /** Requests that nobody waits for happen in their order. */
  private async hurry(): Promise<void> {
    const { random } = this;
    const { session, state } = this.project;
    if (this.files.some((file) => this.disk.get(file) !== this.read.get(file))) return;
    const conflict = random.one(state.conflicts);
    const requests: SessionRequest[] = [];
    if (conflict) {
      const { file, places, version } = conflict;
      const seen = places.length > 0 && random.chance(60) ? places : version;
      requests.push({ type: "resolveConflict", file, keep: "disk", seen });
    }
    for (let left = 1 + random.below(3); left > 0; left--) {
      if (random.chance(20)) requests.push({ type: "save" });
      const file = random.one([conflict?.file ?? ROOM, ROOM, MAP]);
      if (!this.content(file)) continue;
      const [name, input] = randomCommand(session, file, random);
      requests.push({ type: "run", name, input: JSON.parse(JSON.stringify(input)) });
    }
    this.log("hurry", requests);
    this.writable.clear();
    const steps = session.history.length;
    const errors = await Promise.all(requests.map((request) => this.request(request)));
    this.log("  errors", errors);
    expect(errors).not.toContain("INTERNAL");
    this.seen.unwaited++;
    if (conflict && errors[0] === null) this.overrule(conflict.file);
    const sent = requests.map((request) =>
      request.type === "run" ? request.name : request.type === "save" ? "" : "document.write",
    );
    for (const { label } of session.history.slice(steps).filter((e) => e.source === this.me)) {
      const at = sent.indexOf(label);
      if (at < 0) throw new Error(`"${label}" did not happen in its order`);
      sent.splice(0, at + 1);
    }
  }

  /** The editor was closed and opened again: only what is on disk is left, and it can be read. */
  private async reopen(): Promise<void> {
    this.log("reopen");
    for (const [file, text] of this.disk) {
      if (text === FOLDER) await this.removeFolder(file);
    }
    for (const [file, set] of this.staleByFile) {
      let dest = this.forgottenByFile.get(file);
      if (!dest) this.forgottenByFile.set(file, (dest = new Set()));
      for (const name of set) dest.add(name);
    }
    this.staleByFile.clear();
    this.project = await History.open(this.root);
    await this.begin();
    for (const { file } of this.project.state.conflicts) {
      const isBroken = this.valuesIn(file, this.disk.get(file)).has("broken");
      const uses = resolveErrors(this.disk, file);
      if (!isBroken && !uses) throw new Error(`${file} cannot be read`);
    }
    expect(this.project.state.unsaved).toEqual([]);
  }

  async step(): Promise<void> {
    this.seen.steps++;
    const what = this.random.below(100);
    if (this.isAboutSteps && what < 20) await this.takeBack();
    else if (what < 28) this.edit();
    else if (what < 31) await this.rename();
    else if (what < 34) await this.hurry();
    else if (what < 54) await this.outside();
    else if (what < 57) await this.notice();
    else if (what < 60) await this.drag();
    else if (what < 74) await this.answer();
    else if (what < 83) await this.undo();
    else if (what < 87) {
      this.log("redo");
      await (this.hasMoved(this.me)
        ? this.moving(() => this.project.redo(this.me), { isTravel: true })
        : this.attempt(() => this.project.session.redo(this.me)));
    } else if (what < 90) await this.undoStep();
    else if (what < 99) await this.save();
    else await this.reopen();
    this.check();
    if (this.failure) throw this.failure;
  }
}

/** A file that somebody else broke can be one that this one needs. */
function resolveErrors(disk: ReadonlyMap<string, string>, file: string): boolean {
  return [...disk].some(([other, text]) => other !== file && text === "{");
}

test("in any history, nothing of either side is lost without a question or an answer", async () => {
  const { SEED = 1, HISTORIES = "SEED" in process.env ? 1 : 100 } = process.env;
  const seeds = Array.from({ length: +HISTORIES }, (_, i) => +SEED + i);
  const total: Record<string, number> = {};
  const failures: string[] = [];
  let history: History;
  const { read, write, exchange } = ProjectFiles.prototype;
  using _read = spyOn(ProjectFiles.prototype, "read").mockImplementation(function (
    this: ProjectFiles,
    file,
  ) {
    history?.hasRead(file);
    return read.call(this, file);
  });
  using _write = spyOn(ProjectFiles.prototype, "write").mockImplementation(async function (
    this: ProjectFiles,
    file,
    text,
    expected,
  ) {
    await history.writes(file);
    await write.call(this, file, text, expected);
    await history.wrote(file, text);
  });
  using _exchange = spyOn(ProjectFiles.prototype, "exchange").mockImplementation(async function (
    this: ProjectFiles,
    file,
    text,
    expected,
  ) {
    await history.writes(file);
    const old = await exchange.call(this, file, text, expected);
    await history.wrote(file, text);
    return { ...old, restore: () => history.takesBack(file, old) };
  });
  for (const seed of seeds) {
    const root = await mkdtemp(join(tmpdir(), "engine-histories-"));
    history = await History.start(root, seed);
    try {
      for (let left = STEPS; left > 0; left--) await history.step();
    } catch (error) {
      const why = error instanceof Error ? (error.stack ?? error.message) : String(error);
      failures.push(`seed ${seed}: ${why}\n${history.trace.join("\n")}`);
    } finally {
      await history.dispose();
    }
    for (const [what, times] of Object.entries(history.seen)) {
      total[what] = (total[what] ?? 0) + times;
    }
  }
  if (seeds.length !== 100) console.log(total);
  if (failures.length > 0) {
    const kinds = failures.map((failure) => failure.split("\n")[0]).slice(1, 40);
    throw new Error(
      `${failures.length} of ${seeds.length} histories\n${failures[0]}\n${kinds.join("\n")}`,
    );
  }
  // It has to come across everything.
  if (seeds.length >= 100) {
    for (const times of Object.values(total)) expect(times).toBeGreaterThan(seeds.length / 5);
  }
}, 3_600_000);
