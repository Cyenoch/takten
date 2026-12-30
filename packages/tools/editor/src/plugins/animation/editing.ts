import { AnimationPart, AnimationPlayer } from "@takten/animation";
import {
  deleteKeys,
  insertKey,
  moveKeys,
  scaleKeys,
  type ClipDoc,
  type KeyRef,
  type TrackRef,
} from "@takten/animation/documents";
import {
  blendOf,
  clipLength,
  parseTrackPath,
  playedTime,
  showPose,
  trackCurve,
  trackPath,
  type TrackPath,
} from "@takten/animation/editing";
import { locate, type CommandCall } from "@takten/commands";
import {
  isObject,
  own,
  type JsonValue,
  type ResolvedDocument,
  type ScalarFieldType,
} from "@takten/scene";

import { newFile, Store, t, UserError, type EditorService, type Pose } from "../../client/api";
import type { Drag } from "../../ui";
import type { TimelineDrag } from "../../ui/timeline";
import {
  allKeys,
  changesOf,
  clipsOf,
  cloneKeys,
  closeTime,
  copyKeys,
  isImported,
  keyAt,
  newPartName,
  partsOf,
  pasteKeys,
  recordInto,
  rootFor,
  roundTime,
  snapPlayhead,
  timesOf,
  withKeysEase,
  withPictures,
  withRoom,
  type CopiedTrack,
} from "./model";

const words = t.animation;
/** Pictures for each second, until somebody says something else. */
export const USUAL_RATE = 12;

export interface ClipState {
  /** Its panel is on the screen. */
  readonly open: boolean;
  /** The scene or prefab with the entity whose clips are shown, and its id there. */
  readonly file: string | null;
  readonly root: string | null;
  /** Name of the chosen clip. */
  readonly clip: string | null;
  /** Seconds. */
  readonly time: number;
  readonly playing: boolean;
  /** Id of the row that keys without a place go to. */
  readonly row: string | null;
  readonly keys: readonly KeyRef[];
  /** What the clip becomes with the drag that is going on, or until the service has answered. */
  readonly draft: ClipDoc | null;
}

const NO_PARTS: ReadonlyMap<string, string> = new Map();
/** Seconds that scaling leaves between two keys. */
const LEAST_GAP = 0.001;

const CLOSED = { clip: null, time: 0, playing: false, row: null, keys: [], draft: null } as const;

export const rowOf = ({ section, id }: TrackRef): string => `${section}/${id}`;

const clipEditingByEditor = new WeakMap<EditorService, ClipEditing>();

export function openModelInAnimationEditing(editor: EditorService, model: string, part = ""): void {
  const editing = clipEditingByEditor.get(editor);
  if (!editing) throw new UserError("The Animation workspace is unavailable");
  editing.model.set({ source: model, part });
  editor.workspace.look();
  editor.showPanel("animation");
}

/** Opens `clipPath` (asset-relative) in the Animation timeline if an active `ClipEditing` controller exists. */
export function openClipInAnimationEditing(editor: EditorService, clipPath: string): void {
  const editing = clipEditingByEditor.get(editor);
  if (!editing) return;
  editing.openOrSelectClip(clipPath);
}

/** The clip that is open in the time line, its playhead, and everything that changes it. */
export class ClipEditing {
  readonly model = new Store<{ source: string | null; part: string }>({ source: null, part: "" });
  readonly state = new Store<ClipState>({ open: false, file: null, root: null, ...CLOSED });
  private pose: Pose | null = null;
  private posed: { readonly clip: string; readonly root: string; readonly time: number } | null =
    null;
  private known: {
    readonly source: ResolvedDocument | null;
    readonly root: string;
    readonly parts: ReadonlyMap<string, string>;
    /** Part by entity. */
    readonly names: ReadonlyMap<string, string>;
  } = { source: null, root: "", parts: NO_PARTS, names: NO_PARTS };
  private copied: readonly CopiedTrack[] = [];
  private frame = 0;
  private lastPlayerTarget: string | null = null;
  private lastPlayerClip: string | null = null;

  constructor(
    readonly editor: EditorService,
    private readonly trialActive: () => boolean = () => false,
  ) {}

  /** Follows the selection and the files until the function that it returns is called. */
  follow(): () => void {
    const { editor } = this;
    clipEditingByEditor.set(editor, this);
    const sync = () => this.sync();
    const stops = [editor.ui, editor.connection, editor.running, this.state].map((store) =>
      store.subscribe(sync),
    );
    return () => {
      if (clipEditingByEditor.get(editor) === this) clipEditingByEditor.delete(editor);
      for (const stop of stops) stop();
      this.state.set({ open: false, ...CLOSED });
      this.sync();
    };
  }

  /** The entity whose clips belong to what is selected. */
  get target(): { readonly file: string; readonly root: string } | null {
    const { editor } = this;
    const open = editor.document;
    if (open.kind !== "ok") return null;
    const { file, root, clip } = this.state.state;
    const now = file === open.file && clip !== null ? root : null;
    const found = rootFor(open.resolved.entities, editor.ui.state.selection, now);
    return found === null ? null : { file: open.file, root: found };
  }

  get clips(): readonly string[] {
    const { document } = this.editor;
    const { root } = this.state.state;
    const entity =
      document.kind === "ok" && root !== null ? document.resolved.entities.get(root) : undefined;
    return entity ? clipsOf(entity, (name) => this.data(name) as never) : [];
  }

  private data(name: string) {
    return this.editor.connection.state.data.get(this.editor.assetFileOf(name));
  }

  /** The clip as it is drawn. */
  get doc(): ClipDoc | null {
    const { clip, draft } = this.state.state;
    if (draft) return draft;
    return clip === null ? null : ((this.data(clip) as ClipDoc | undefined) ?? null);
  }

  get clipFile(): string {
    const { clip } = this.state.state;
    if (clip === null) throw new Error("[editor] no clip is open");
    return this.editor.assetFileOf(clip);
  }

  /** Seconds of a step of the game. */
  get stepDt(): number {
    return this.editor.view.state.current?.app.stepDt ?? 1 / 60;
  }

  get length(): number {
    return this.doc ? Math.max(this.stepDt, clipLength(this.doc)) : 0;
  }

  /** The parts of the entity as they are in its document, which a pose does not change. The same map until they differ. */
  get parts(): ReadonlyMap<string, string> {
    const { file, root } = this.state.state;
    const { document } = this.editor;
    if (root === null || document.kind !== "ok" || document.file !== file) return NO_PARTS;
    const source = this.editor.sourceDocument(file);
    if (this.known.source !== source || this.known.root !== root) {
      const parts = partsOf(source.entities, root);
      const isSame = [...parts].join() === [...this.known.parts].join();
      const names = isSame ? this.known.names : new Map([...parts].map(([part, id]) => [id, part]));
      this.known = { source, root, parts: isSame ? this.known.parts : parts, names };
    }
    return this.known.parts;
  }

  /** Name of the part that an entity is; undefined if it is none. */
  partOf(entity: string): string | undefined {
    return this.parts === NO_PARTS ? undefined : this.known.names.get(entity);
  }

  /** The clip shows on the canvas and in the inspector. */
  get isShown(): boolean {
    return (
      this.pose !== null && this.editor.activePose !== null && this.editor.wantedPose === this.pose
    );
  }

  private assignedPlayerClip(file: string | null, root: string | null): string | null {
    const { document } = this.editor;
    if (file === null || root === null || document.kind !== "ok" || document.file !== file) {
      return null;
    }
    const raw = document.resolved.entities.get(root)?.components[AnimationPlayer.name]?.["clip"];
    return typeof raw === "string" && raw !== "" ? raw : null;
  }

  private sync(): void {
    if (this.trialActive()) return;
    const { file, root } = this.target ?? { file: null, root: null };
    const { state } = this.state;
    const targetKey = file !== null && root !== null ? `${file}\0${root}` : null;
    const playerClip = this.assignedPlayerClip(file, root);
    const availablePlayerClip =
      playerClip !== null && this.data(playerClip) !== undefined ? playerClip : null;

    if (root !== state.root || file !== state.file) {
      this.lastPlayerTarget = targetKey;
      this.lastPlayerClip = playerClip;
      this.state.set({ file, root, ...CLOSED, clip: availablePlayerClip });
      return;
    }
    if (
      targetKey !== null &&
      (targetKey !== this.lastPlayerTarget || playerClip !== this.lastPlayerClip)
    ) {
      this.lastPlayerTarget = targetKey;
      this.lastPlayerClip = playerClip;
      if (availablePlayerClip !== null && availablePlayerClip !== state.clip) {
        this.state.set({ ...CLOSED, clip: availablePlayerClip });
        return;
      }
    }
    if (state.clip !== null && !this.data(state.clip)) {
      this.state.set(CLOSED);
      return;
    }
    const kept = state.draft ? state.keys : this.kept(state.keys);
    if (kept !== state.keys) {
      this.state.set({ keys: kept });
      return;
    }
    this.animate();
    this.show();
  }

  /** Without those that are gone, e.g. because their step was undone. */
  private kept(keys: readonly KeyRef[]): readonly KeyRef[] {
    const { doc } = this;
    const there = doc ? keys.filter((ref) => keyAt(doc, ref) !== undefined) : [];
    return there.length === keys.length ? keys : there;
  }

  private show(): void {
    const { editor } = this;
    const { open, file, root, clip, time } = this.state.state;
    if (!open || file === null || root === null || clip === null) {
      if (this.pose && editor.pose.state.wanted === this.pose) editor.showPose(null);
      this.pose = null;
      this.posed = null;
      return;
    }
    const { posed } = this;
    if (this.pose && posed?.clip === clip && posed.root === root && posed.time === time) return;
    let isTold = false;
    const pose: Pose = {
      file,
      of: `${root} ${clip}`,
      apply: (app, entity) => {
        const animated = entity(root);
        if (animated !== undefined) showPose(app, animated, clip, time);
      },
      rewrite: (commands) => {
        const doc = this.data(clip) as ClipDoc | undefined;
        if (!doc) return commands;
        return recordInto(commands, {
          file,
          clipFile: editor.assetFileOf(clip),
          doc,
          time,
          partOf: (entity) => this.partOf(entity),
          refused: () => {
            // A drag asks again for every move.
            if (!isTold) editor.report(new UserError(words.importedField));
            isTold = true;
          },
        });
      },
    };
    this.pose = pose;
    this.posed = { clip, root, time };
    editor.showPose(pose);
  }

  choose(clip: string | null): void {
    if (clip !== this.state.state.clip) this.state.set({ ...CLOSED, clip });
  }

  /** `exact` is not brought to a step. */
  seek(seconds: number, exact = false): void {
    const { doc, length, stepDt } = this;
    if (!doc) return;
    const time = exact
      ? Math.min(length, Math.max(0, roundTime(seconds)))
      : snapPlayhead(
          seconds,
          stepDt,
          length,
          allKeys(doc).map((key) => key.time),
        );
    this.state.set({ time, playing: false });
  }

  /** Steps from where the playhead is. */
  seekSteps(count: number): void {
    const { stepDt } = this;
    const at = this.state.state.time / stepDt;
    // From between two steps, the first goes to the one beside it.
    const from = count > 0 ? Math.floor(at + 0.1) : Math.ceil(at - 0.1);
    this.seek((from + count) * stepDt);
  }

  /** To the closest key before or after the playhead, which is then selected. */
  seekKey(direction: 1 | -1, add = false): void {
    const { doc } = this;
    if (!doc) return;
    const { row, time, keys } = this.state.state;
    const inRow = allKeys(doc).filter((key) => rowOf(key) === row);
    const among = inRow.length > 0 ? inRow : allKeys(doc);
    const ahead = among.filter((key) => (key.time - time) * direction > 1e-6);
    if (ahead.length === 0) return;
    const next = Math.min(...ahead.map((key) => key.time * direction)) * direction;
    const there = among.filter((key) => key.time === next);
    this.state.set({ time: next, playing: false, keys: add ? [...keys, ...there] : there });
  }

  toggle(): void {
    if (this.doc) this.state.set({ playing: !this.state.state.playing });
  }

  /** Plays the steps that the game shows, again and again. */
  private animate(): void {
    const { playing, open } = this.state.state;
    if (!playing || !open) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      return;
    }
    if (this.frame !== 0) return;
    let from = this.state.state.time >= this.length - 1e-6 ? 0 : this.state.state.time;
    let begun = performance.now();
    const tick = (now: number) => {
      this.frame = requestAnimationFrame(tick);
      const { doc, length, stepDt } = this;
      const loop = doc?.loop;
      let steps = Math.max(0, Math.floor((now - begun) / 1000 / stepDt));
      // The game would stay at the end.
      if ((loop ?? "none") === "none" && (steps - 1) * stepDt >= length - from - 1e-6) {
        [from, begun, steps] = [0, now, 0];
      }
      this.state.set({ time: roundTime(playedTime({ length, loop }, from, steps, stepDt)) });
    };
    this.frame = requestAnimationFrame(tick);
  }

  // ---- Changes ----

  /** One undo step. `keys` are selected after it. */
  async send(
    label: string,
    commands: readonly CommandCall[],
    draft: ClipDoc | null = null,
    keys: readonly KeyRef[] = this.state.state.keys,
  ): Promise<void> {
    this.state.set({ draft, keys });
    const { editor } = this;
    await editor.sendAll(label, commands);
    // Another one may have begun meanwhile.
    if (this.state.state.draft === draft) this.state.set({ draft: null });
  }

  private change(label: string, next: ClipDoc, keys?: readonly KeyRef[]): void {
    const { doc } = this;
    if (doc) void this.send(label, changesOf(this.clipFile, doc, next), next, keys);
  }

  /** A change that goes through many values: `at` says what the clip is with each. */
  drag<T>(label: string, at: (doc: ClipDoc, value: T) => ClipDoc): Drag<T> {
    const { doc, clipFile, editor } = this;
    if (!doc) throw new Error("[editor] no clip is open");
    const drag = editor.connection.drag(label);
    return {
      update: (value) => drag.update(changesOf(clipFile, doc, at(doc, value))),
      commit: () => void editor.commit(drag),
      bail: () => void editor.attempt(drag.bail()),
    };
  }

  set(label: string, at: (doc: ClipDoc) => ClipDoc): void {
    if (this.doc) this.change(label, at(this.doc));
  }

  setEase(keys: readonly KeyRef[], ease: string): void {
    this.set("clip.ease", (now) => withKeysEase(now, keys, ease));
  }

  /** The selected keys that can be changed. */
  get editable(): readonly KeyRef[] {
    const { doc } = this;
    return doc ? this.state.state.keys.filter((ref) => !isImported(doc, ref)) : [];
  }

  /**
   * Moves, clones, or scales the selected keys. Until the end it is only drawn; then it is one
   * atomic undoable step. Returns null if none of the selected keys can be changed.
   */
  dragKeys(options?: { readonly clone?: boolean }): TimelineDrag | null {
    const { doc, editable: refs, clipFile: file } = this;
    if (!doc || refs.length === 0) return null;
    const before = this.state.state.keys;
    // The next import sets the length again, so there must not be keys behind it.
    const last = doc.imported ? this.length : Infinity;
    const [first, end] = rangeOf(refs);
    const closest = LEAST_GAP / smallestGap(refs);
    const isClone = options?.clone === true;
    let commands: CommandCall[] = [];
    const show = (name: string, input: object, next: ClipDoc, timeOf: (at: number) => number) => {
      commands = [{ name, input: { file, keys: refs, ...input } as never }];
      const keys = refs.map((ref) => ({ ...ref, time: roundTime(timeOf(ref.time)) }));
      this.state.set({ draft: next, keys });
    };
    return {
      move: (wanted) => {
        const seconds = Math.max(-first, Math.min(last - end, wanted));
        if (isClone) {
          const cloned = cloneKeys(doc, refs, seconds);
          if (cloned.entries.length === 0) {
            commands = [];
            this.state.set({ draft: null, keys: before });
            return;
          }
          commands = cloned.entries.map(({ key, value }) => ({
            name: "clip.insertKey",
            input: { file, key, value } as never,
          }));
          this.state.set({ draft: cloned.doc, keys: cloned.keys });
          return;
        }
        const next = moveKeys(doc, refs, seconds);
        show("clip.moveKeys", { seconds }, next, (at) => at + seconds);
      },
      scale: (pivot, wanted) => {
        if (isClone) return;
        const grows = end > pivot ? (last - pivot) / (end - pivot) : Infinity;
        const factor = Math.min(grows, Math.max(closest, wanted));
        const timeOf = (at: number) => pivot + (at - pivot) * factor;
        if (timeOf(first) < 0) return;
        show("clip.scaleKeys", { pivot, factor }, scaleKeys(doc, refs, pivot, factor), timeOf);
      },
      commit: () => {
        const { draft, keys } = this.state.state;
        const label = isClone ? "clip.insertKey" : commands[0]?.name;
        if (commands.length > 0 && label) void this.send(label, commands, draft, keys);
        else this.state.set({ draft: null, keys: before });
      },
      bail: () => this.state.set({ draft: null, keys: before }),
    };
  }

  /** Null while only the next import can change it. */
  dragLength(): Drag<number> | null {
    const { doc, stepDt } = this;
    if (!doc || doc.imported) return null;
    const least = Math.max(stepDt, ...allKeys(doc).map(({ time }) => time));
    return {
      update: (seconds) =>
        this.state.set({ draft: { ...doc, length: roundTime(Math.max(least, seconds)) } }),
      commit: () => {
        const { draft } = this.state.state;
        if (draft) void this.send("clip.length", changesOf(this.clipFile, doc, draft), draft);
      },
      bail: () => this.state.set({ draft: null }),
    };
  }

  select(keys: readonly KeyRef[], how: "replace" | "add" | "toggle" = "replace"): void {
    const name = (ref: KeyRef) => `${rowOf(ref)}@${ref.time}`;
    const now = how === "replace" ? [] : this.state.state.keys;
    const all = new Map([...now, ...keys].map((ref) => [name(ref), ref]));
    if (how === "toggle") {
      const before = new Set(now.map(name));
      if (keys.every((ref) => before.has(name(ref)))) {
        for (const ref of keys) all.delete(name(ref));
      }
    }
    this.state.set({ keys: [...all.values()] });
  }

  selectAll(): void {
    if (this.doc) this.select(allKeys(this.doc));
  }

  remove(): void {
    const { doc, editable } = this;
    if (doc && editable.length > 0) this.removeKeys(doc, editable);
  }

  private removeKeys(doc: ClipDoc, keys: readonly KeyRef[]): void {
    const command = { name: "clip.deleteKeys", input: { file: this.clipFile, keys } };
    void this.send(command.name, [command as unknown as CommandCall], deleteKeys(doc, keys), []);
  }

  copy(): void {
    const { doc } = this;
    const { keys } = this.state.state;
    if (doc && keys.length > 0) this.copied = copyKeys(doc, keys);
  }

  cut(): void {
    this.copy();
    this.remove();
  }

  get canPaste(): boolean {
    return this.copied.length > 0;
  }

  paste(): void {
    const { doc } = this;
    if (!doc || this.copied.length === 0) return;
    const pasted = pasteKeys(doc, this.copied, this.state.state.time);
    if (pasted.keys.length > 0) this.change("clip.paste", pasted.doc, pasted.keys);
    else this.editor.report(new UserError(words.imported));
  }

  /** A key on each track with what it has at that time, as one step. */
  insert(tracks: readonly TrackRef[], seconds: number): void {
    const { doc, clipFile: file } = this;
    if (!doc) return;
    const time = roundTime(seconds);
    let next = doc;
    const keys: KeyRef[] = [];
    const commands: CommandCall[] = [];
    for (const track of tracks) {
      const key = { ...track, time };
      const value = this.valueAt(doc, track, seconds);
      if (isImported(doc, track) || value === undefined || keyAt(doc, key) !== undefined) continue;
      keys.push(key);
      commands.push({ name: "clip.insertKey", input: { file, key, value } as never });
      next = insertKey(next, key, value);
    }
    if (keys.length > 0) void this.send("clip.insertKey", commands, next, keys);
  }

  /** At the playhead: a key if there is none, or else without it. */
  toggleKey(track: TrackRef): void {
    const { doc, stepDt } = this;
    if (!doc || isImported(doc, track)) return;
    const { time } = this.state.state;
    const at = closeTime(timesOf(doc, track), time, stepDt);
    if (at === undefined) return this.insert([track], time);
    this.removeKeys(doc, [{ ...track, time: at }]);
  }

  private valueAt(doc: ClipDoc, track: TrackRef, time: number): JsonValue | undefined {
    const { registry, project } = this.editor;
    const path = track.section === "tracks" ? parseTrackPath(track.id) : undefined;
    const type = path && this.typeOf(path);
    if (path && type && blendOf(type) !== "discrete") {
      const schema = { registry, events: project.animationEvents };
      const value = trackCurve(doc, track.id, schema, this.stepDt)?.(time);
      if (value !== undefined) {
        return type.kind === "integer" ? Math.round(value) : Number(value.toFixed(4));
      }
      // A colour between two keys is only known where the playhead is.
      const isShown = this.isShown && time === this.state.state.time;
      const shown = isShown ? this.shownValue(this.parts.get(path.part), path) : undefined;
      if (shown !== undefined) return shown;
    }
    const times = timesOf(doc, track);
    const before = times.findLast((at) => at <= time) ?? times[0];
    const key = before === undefined ? undefined : keyAt(doc, { ...track, time: before });
    // The ease of a key says how it goes on to the next one, which the new one does too.
    return track.section === "tracks" && isObject(key) ? own(key, "value") : key;
  }

  typeOf({ component, field }: TrackPath): ScalarFieldType | undefined {
    return this.editor.registry.get(component)?.fields.get(field) as ScalarFieldType | undefined;
  }

  /** What the field has on the screen. */
  private shownValue(entity: string | undefined, path: TrackPath): JsonValue | undefined {
    const open = this.editor.document;
    if (open.kind !== "ok" || entity === undefined) return undefined;
    const components = open.resolved.entities.get(entity)?.components ?? {};
    return own(own(components, path.component), path.field) ?? this.typeOf(path)?.default;
  }

  // ---- Fields of the inspector ----

  /** Where the prefab with the entity is, if a part can only be named there. */
  private prefabOf(entity: string) {
    const open = this.editor.document;
    const at = open.kind === "ok" ? locate(open.source, entity) : null;
    return at?.kind === "inherited" ? at : null;
  }

  /** What the clip has for fields of an entity; null if it is not one of the entities it can animate. */
  fieldKeys(entity: string, component: string, fields: readonly string[]) {
    const { doc, stepDt } = this;
    if (!doc) return null;
    const part = this.partOf(entity);
    const tracks = fields.map((field): TrackRef => {
      const id = trackPath({ part: part ?? "", component, field });
      return { section: "tracks", id };
    });
    const { time } = this.state.state;
    const hasTrack = ({ id }: TrackRef) => part !== undefined && own(doc.tracks, id) !== undefined;
    const has = tracks.every(hasTrack);
    return {
      hasTracks: has,
      /** Of the fields, e.g. one of two axes. */
      hasSome: tracks.some(hasTrack),
      hasKey:
        has && tracks.every((ref) => closeTime(timesOf(doc, ref), time, stepDt) !== undefined),
      needsPrefab: part === undefined && this.prefabOf(entity) !== null,
    };
  }

  /** Whether an import wrote the track of the field, which a pose can't change then. */
  isImported(entity: string, component: string, field: string): boolean {
    const { doc } = this;
    // Most clips have no import; this is asked for every field that is drawn.
    if (!doc?.imported || !this.isShown) return false;
    const part = this.partOf(entity);
    const id = part === undefined ? null : trackPath({ part, component, field });
    return id !== null && isImported(doc, { section: "tracks", id });
  }

  /** Opens the prefab at the same moment of the same clip. */
  openPrefab(entity: string): void {
    const at = this.prefabOf(entity);
    if (!at) return;
    const { clip, time } = this.state.state;
    this.editor.goTo(`${at.prefab}.prefab`, [at.key]);
    if (this.clips.includes(clip ?? "")) this.state.set({ ...CLOSED, clip, time });
  }

  /** Whether the clip can have a track for a component of the entity. */
  canHold(entity: string, component: string): boolean {
    const open = this.editor.document;
    const { root } = this.state.state;
    if (open.kind !== "ok" || root === null || component === AnimationPart.name) return false;
    return rootFor(open.resolved.entities, [entity], root) === root;
  }

  /** Name of the part that an entity is, and the commands that make it one if it is none yet. */
  private asPart(
    entity: string,
    names: ReadonlyMap<string, string>,
  ): { readonly part: string; readonly commands: readonly CommandCall[] } {
    const known = [...names].find(([, id]) => id === entity)?.[0];
    if (known !== undefined) return { part: known, commands: [] };
    const open = this.editor.document;
    if (open.kind !== "ok") throw new Error("[editor] no document is open");
    const part = newPartName(names, entity);
    const component = AnimationPart.name;
    const has = component in (open.resolved.entities.get(entity)?.components ?? {});
    const input = { file: open.file, entity, component, fields: { id: part } };
    return { part, commands: [{ name: has ? "component.set" : "component.add", input }] };
  }

  /** A key at the playhead for what the fields show, or without it if all of them have one. */
  toggleFields(entities: readonly string[], component: string, fields: readonly string[]): void {
    const open = this.editor.document;
    const { doc, stepDt } = this;
    const { time } = this.state.state;
    if (open.kind !== "ok" || !doc) return;
    if (entities.every((entity) => this.fieldKeys(entity, component, fields)?.hasKey)) {
      const keys = entities.flatMap((entity) =>
        fields.map((field): KeyRef => {
          const id = trackPath({ part: this.partOf(entity) as string, component, field });
          const track = { section: "tracks", id } as const;
          return { ...track, time: closeTime(timesOf(doc, track), time, stepDt) as number };
        }),
      );
      return this.removeKeys(doc, keys);
    }
    const names = new Map(this.parts);
    const values: Record<string, JsonValue> = {};
    const commands: CommandCall[] = [];
    for (const entity of entities) {
      const { part, commands: first } = this.asPart(entity, names);
      names.set(part, entity);
      commands.push(...first);
      for (const field of fields) {
        const path = { part, component, field };
        const value = this.shownValue(entity, path);
        if (value !== undefined) values[trackPath(path)] = value;
      }
    }
    commands.push({ name: "clip.record", input: { file: this.clipFile, time, values } });
    void this.send("clip.record", commands);
  }

  // ---- Pictures ----

  /** Makes a track of pictures for the selected part, or the only one that has a picture. */
  addPictures(files: readonly string[], seconds: number): void {
    const { doc, editor, parts } = this;
    const open = editor.document;
    if (!doc || open.kind !== "ok" || open.live) return;
    const hasPicture = (id: string) =>
      "Sprite" in (open.resolved.entities.get(id)?.components ?? {});
    const selected = editor.ui.state.selection.filter(hasPicture);
    const [only, ...others] =
      selected.length > 0 ? selected : [...parts.values()].filter(hasPicture);
    const refuse = (why: string) => editor.report(new UserError(why));
    if (only === undefined || others.length > 0) return refuse(words.noPicturePart);
    if (this.fieldKeys(only, "Sprite", ["texture"])?.needsPrefab) return refuse(words.partInPrefab);
    const { part, commands } = this.asPart(only, parts);
    const track: TrackRef = {
      section: "tracks",
      id: trackPath({ part, component: "Sprite", field: "texture" }),
    };
    if (isImported(doc, track)) return refuse(words.imported);
    const pictures = files.flatMap((file) => editor.assetPathOf(file) ?? []);
    const start = snapPlayhead(Math.max(0, seconds), this.stepDt, Infinity, []);
    const next = withPictures(doc, track.id, start, pictures, USUAL_RATE);
    const keys = timesOf(next, track).map((time) => ({ ...track, time }));
    this.state.set({ row: rowOf(track) });
    const changes = changesOf(this.clipFile, doc, next);
    void this.send("clip.pictures", [...commands, ...changes], next, keys);
  }

  /** Opens an existing clip in the timeline, attaching it to `AnimationPlayer.clip` when empty. */
  async openOrSelectClip(clip: string): Promise<void> {
    if (!this.data(clip)) return;
    const open = this.editor.document;
    const { file, root } = this.state.state;
    if (open.kind === "ok" && !open.live && file !== null && root !== null) {
      const player = open.resolved.entities.get(root)?.components[AnimationPlayer.name];
      if (player !== undefined && !player["clip"]) {
        const input = { file, entity: root, component: AnimationPlayer.name, fields: { clip } };
        if (await this.editor.run("component.set", input)) {
          this.choose(clip);
          return;
        }
      }
    }
    this.choose(clip);
  }

  /** A clip that nothing plays yet only has a place in an `AnimationPlayer`. */
  get canCreate(): boolean {
    const open = this.editor.document;
    const { root } = this.state.state;
    if (open.kind !== "ok" || open.live || root === null) return false;
    const player = open.resolved.entities.get(root)?.components[AnimationPlayer.name];
    return player !== undefined && !player["clip"];
  }

  async create(): Promise<void> {
    const { file, root } = this.state.state;
    const kind = this.editor.kindOf(".clip.json");
    if (!this.canCreate || file === null || root === null || !kind) return;
    const path = this.editor.assetFileOf(root.slice(root.lastIndexOf("/") + 1));
    const template = { title: t.files.empty, document: { length: 0.5 } };
    const { file: clipFile, command } = newFile(
      this.editor,
      { ...kind, create: { path } },
      template,
    );
    const clip = this.editor.assetPathOf(clipFile) as string;
    const input = { file, entity: root, component: AnimationPlayer.name, fields: { clip } };
    const commands = [command, { name: "component.set", input }];
    if (await this.editor.sendAll("clip.create", commands)) this.choose(clip);
  }

  /** New tracks of the other kinds begin with one key at the playhead. */
  addTrack(
    section: "events" | "markers" | "sounds" | "effects" | "clips",
    settings: object,
    value: JsonValue,
  ) {
    const { doc } = this;
    if (!doc) return;
    const name = {
      events: "event",
      markers: "marker",
      sounds: "sound",
      effects: "effect",
      clips: "clip",
    }[section];
    let n = 1;
    while (own(doc[section] as never, `${name}-${n}`) !== undefined) n++;
    const key = { section, id: `${name}-${n}`, time: this.state.state.time };
    const track = { ...settings, keys: { [String(key.time)]: value } };
    const next = { ...doc, [section]: { ...doc[section], [key.id]: track } };
    this.change("clip.addTrack", withRoom(next, [key]), [key]);
    this.state.set({ row: rowOf(key) });
  }
}

/** Seconds between two of the keys that are on the same track. */
function smallestGap(keys: readonly KeyRef[]): number {
  const before = new Map<string, number>();
  let gap = Infinity;
  for (const ref of keys.toSorted((a, b) => a.time - b.time)) {
    gap = Math.min(gap, ref.time - (before.get(rowOf(ref)) ?? -Infinity));
    before.set(rowOf(ref), ref.time);
  }
  return gap;
}

export const rangeOf = (keys: readonly KeyRef[]): readonly [number, number] => {
  const times = keys.map(({ time }) => time);
  return [Math.min(...times), Math.max(...times)];
};
