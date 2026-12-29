import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import {
  encodeScalarValue,
  fieldWriteError,
  normalizeDocument,
  normalizePlayField,
  own,
  type ComponentRegistry,
  type JsonValue,
  type ResolvedDocument,
  type ResolveAsset,
  type ScalarFieldType,
} from "@takten/scene";

import { Store } from "../store";
import { isSpawned } from "../tree";
import { fieldValue } from "../values";
import { parseEntityRef, resolveEntityByKey, resolveEntityRefOf } from "./entityRef";
import type { InitialEntityOp, PlayEditScope, StepFault, Timeline, Write } from "./timeline";

export type { InitialEntityOp, PlayEditScope } from "./timeline";
export type EditScopeMode = "retroactive-initial" | "step-override";

/** What a person has set while the game ran. It outlives the run, and a reload of the page. */
export interface PlayEdit {
  /** The scene that was running. */
  readonly file: string;
  readonly entity: string;
  readonly component: string;
  readonly field: string;
  readonly value: JsonValue;
  /** What was set in one go. */
  readonly gesture: string;
  /** The step it came before (or step override applies at); -1 for an earlier run. */
  readonly step: number;
  /** The run went back to before it, and then another way. */
  readonly rewound: boolean;
  /** Dual-intent parameter editing scope. Defaults to retroactive-initial for scene config fields. */
  readonly scope?: PlayEditScope;
}

/** In the order in which they were set. */
export type PlayEdits = Store<{
  readonly list: readonly PlayEdit[];
  readonly ops?: readonly InitialEntityOp[];
}>;

/** Clear both kinds of pending edits as part of the caller's handoff. */
export function stageClearEdits(edits: PlayEdits) {
  const { list, ops } = edits.state;
  return list.length || ops?.length ? edits.stage({ list: [], ops: [] }) : undefined;
}

/** The last value of every field. One that was rewound only counts where there is no other. */
export function latestEdits(list: readonly PlayEdit[]): readonly PlayEdit[] {
  const fields = new Map<string, PlayEdit>();
  for (const edit of list) {
    const key = [edit.file, edit.entity, edit.component, edit.field].join(" ");
    const other = fields.get(key);
    if (!other || other.rewound || !edit.rewound) fields.set(key, edit);
  }
  return [...fields.values()];
}

export interface FieldValues {
  readonly entity: string;
  readonly component: string;
  readonly fields: Readonly<Record<string, JsonValue>>;
}

interface Change {
  readonly edit: PlayEdit;
  readonly target: EntityId;
  readonly before: JsonValue;
}

type Gesture = readonly Change[];

const spatialFields = new Set([
  "Transform3D",
  "Collider3D",
  "Joint3D",
  "RigidBody3D",
  "Velocity3D",
  "CharacterController3D",
]);

function validateSpatialEdit(registry: ComponentRegistry, doc: ResolvedDocument, changes: Gesture) {
  const entities = new Map(doc.entities);
  for (const {
    edit: { entity, component, field, value },
  } of changes) {
    const item = entities.get(entity);
    if (!item) continue;
    const components = {
      ...item.components,
      [component]: { ...item.components[component], [field]: value },
    };
    entities.set(entity, { ...item, components });
  }
  registry.validateResolved(entities, (id, component, field, message) => {
    throw new Error(`${doc.file}: ${id} ${component}.${field}: ${message}`);
  });
}

export interface RunEditsOptions {
  readonly world: World;
  readonly registry: ComponentRegistry;
  readonly resolveAsset: ResolveAsset;
  readonly timeline: Timeline;
  readonly edits: PlayEdits;
  /** Initial scene document before play starts, used as baseline for `retroactive-initial` Undo. */
  initialDocument?(): ResolvedDocument;
  /** What is in the World now, as a document. */
  live(): ResolvedDocument;
  isPaused(): boolean;
  /** Open an attempt only after the edit has passed validation, before the first timeline mutation. */
  readonly beforeEdit?: () => void;
  /** After every change. */
  changed(): void;
  /** Called if a retroactive replay write encounters a step fault. */
  onFault?(fault: StepFault): void;
  /** Non-null when simulation edits are intercepted as read-only (e.g. remote authoritative room replay). */
  readOnlyReason?(): string | null;
}

/** Sets values in a running game, and keeps what was set. */
export class RunEdits {
  private readonly detached: RunEditsOptions;
  private done: readonly Gesture[] = [];
  private undone: readonly Gesture[] = [];
  private _scope: EditScopeMode = "retroactive-initial";
  private preview: { gesture: Gesture; valid: () => boolean } | undefined;

  get physicsPreview(): Gesture {
    if (!this.preview?.valid()) this.preview = undefined;
    return this.preview?.gesture ?? [];
  }

  constructor(private options: RunEditsOptions) {
    this.detached = { ...options, readOnlyReason: () => "The play session is inactive" };
    const { edits, timeline } = options;
    edits.set({
      list: edits.state.list.map((edit) => ({ ...edit, step: -1 })),
      ops: edits.state.ops ?? [],
    });
    timeline.onRewind = (step) => this.rewind(step);
  }

  /** The list and entity operations belong to this run for its entire lifetime. */
  get snapshot(): PlayEdits["state"] {
    return this.options.edits.state;
  }

  /** Late inspector gestures belong to this run. Restore its access only if the handoff fails. */
  detach(): () => void {
    const previous = this.options;
    this.options = this.detached;
    return () => {
      this.options = previous;
    };
  }

  private requireInitialStep(): void {
    const { first } = this.options.timeline;
    if (first > 0)
      throw new Error(`[editor] initial edits require step 0, recording starts at step ${first}`);
  }

  createInitialEntity(op: Omit<Extract<InitialEntityOp, { kind: "create" }>, "kind">): void {
    const lock = this.options.readOnlyReason?.();
    if (lock) throw new Error(lock);
    this.requireInitialStep();
    const { registry } = this.options;
    if (op.preset !== undefined && !registry.preset(op.preset)) {
      throw new Error(`${op.file}: ${op.entity}: unknown preset "${op.preset}"`);
    }
    normalizeDocument({ entities: { [op.entity]: op.components } }, op.file, registry);
    const fault = this.options.timeline.createInitialEntity(op, {
      beforeEdit: this.options.beforeEdit,
      paused: this.options.isPaused(),
    });
    if (fault) this.options.onFault?.(fault);
    this.options.edits.set({ ops: this.options.timeline.initialEntityOps() });
    this.options.changed();
  }

  deleteInitialEntity(op: Omit<Extract<InitialEntityOp, { kind: "delete" }>, "kind">): void {
    const lock = this.options.readOnlyReason?.();
    if (lock) throw new Error(lock);
    this.requireInitialStep();
    const { fault, removed } = this.options.timeline.deleteInitialEntity(op, {
      beforeEdit: this.options.beforeEdit,
      paused: this.options.isPaused(),
    });
    if (fault) this.options.onFault?.(fault);
    const keep = (edit: PlayEdit) => {
      const ref = parseEntityRef(edit.entity);
      return (
        edit.file !== op.file ||
        !removed.has(ref?.kind === "spawned" ? ref.spawnerSceneId : edit.entity)
      );
    };
    const remaining = (gestures: readonly Gesture[]) =>
      gestures
        .map((gesture) => gesture.filter((change) => keep(change.edit)))
        .filter((gesture) => gesture.length);
    this.done = remaining(this.done);
    this.undone = remaining(this.undone);
    this.options.edits.set({
      ops: this.options.timeline.initialEntityOps(),
      list: this.options.edits.state.list.filter(keep),
    });
    this.options.changed();
  }

  get scope(): EditScopeMode {
    return this._scope;
  }

  setScope(mode: EditScopeMode): void {
    this.preview = undefined;
    this._scope = mode;
  }

  /** Clears active session edits, entity ops, and undo/redo history (e.g. when importing a `.takten-repro`). */
  reset(): void {
    this.preview = undefined;
    this.done = [];
    this.undone = [];
    this.options.edits.set({ list: [], ops: [] });
  }

  /** Field access for the active sandbox scope. */
  canSet(component: string, field: string): boolean {
    if (this.options.readOnlyReason?.() != null) return false;
    const type = this.options.registry.get(component);
    const operation = this._scope === "step-override" ? "step" : "initial";
    if (operation === "initial" && this.options.timeline.first > 0) return false;
    return type !== undefined && fieldWriteError(type, field, operation) === null;
  }

  /** The fields that have been set in this run, and not been taken back. */
  isSet(entity: string, component: string, field: string): boolean {
    return this.options.edits.state.list.some(
      (edit) =>
        edit.step >= 0 &&
        !edit.rewound &&
        edit.entity === entity &&
        edit.component === component &&
        edit.field === field,
    );
  }

  /** Not while the run is shown as it was before the last change, or in read-only replay. */
  get canUndo(): boolean {
    if (this.options.readOnlyReason?.() != null) return false;
    const last = this.done.at(-1);
    return (
      last !== undefined &&
      last.every(({ edit }) =>
        edit.scope?.kind === "retroactive-initial"
          ? this.options.timeline.first === 0
          : edit.step <= this.options.timeline.step,
      )
    );
  }

  get canRedo(): boolean {
    if (this.options.readOnlyReason?.() != null) return false;
    return (
      this.undone
        .at(-1)
        ?.every(
          ({ edit }) =>
            edit.scope?.kind !== "retroactive-initial" || this.options.timeline.first === 0,
        ) ?? false
    );
  }

  set(values: readonly FieldValues[], scopeOverride?: PlayEditScope): void {
    const edit = this.beginGesture("set", scopeOverride);
    edit.update(values);
    edit.commit();
  }

  /** One step to undo, however many values it goes through. */
  drag(scopeOverride?: PlayEditScope) {
    return this.beginGesture("drag", scopeOverride);
  }

  private beginGesture(kind: "set" | "drag", scopeOverride?: PlayEditScope) {
    const lock = this.options.readOnlyReason?.();
    if (lock) throw new Error(lock);
    const id = crypto.randomUUID();
    const start = this.options.live();
    const { world, timeline, registry, isPaused } = this.options;
    const step = timeline.step;
    const restored = world.restoreCount;
    const scope = this.scope;
    const paused = isPaused();
    let gesture: Gesture = [];
    const valid = () =>
      isPaused() &&
      step === timeline.step &&
      restored === world.restoreCount &&
      scope === this.scope &&
      !this.options.readOnlyReason?.() &&
      gesture.every(({ target }) => world.isAlive(target));
    let staged = false;
    return {
      update: (values: readonly FieldValues[]) => {
        if (this.options === this.detached) return;
        const updateLock = this.options.readOnlyReason?.();
        if (updateLock) throw new Error(updateLock);
        if (staged && this.preview?.gesture !== gesture) return;
        if (staged) this.preview = undefined;
        const next = this.changes(id, start, values, gesture, scopeOverride);
        if (registry.geometry3D && next.some(({ edit }) => spatialFields.has(edit.component))) {
          const initial =
            next[0]?.edit.scope?.kind === "retroactive-initial"
              ? this.options.initialDocument?.()
              : undefined;
          validateSpatialEdit(registry, initial ?? start, next);
          if (paused) {
            if (!valid()) return;
            staged = true;
            gesture = next;
            this.preview = { gesture, valid };
            return;
          }
        }
        gesture = next;
        if (kind === "drag") this.publish(this.apply(gesture));
      },
      commit: () => {
        if (this.options === this.detached) return;
        if (staged) {
          if (this.preview?.gesture !== gesture) return;
          this.preview = undefined;
          if (!valid()) return;
        }
        if (gesture.length === 0) return;
        const list = staged || kind === "set" ? this.apply(gesture) : this.options.edits.state.list;
        this.commit(gesture, list);
      },
      bail: () => {
        if (staged) {
          if (this.preview?.gesture === gesture) this.preview = undefined;
          return;
        }
        if (this.options.readOnlyReason?.() != null) return;
        this.publish(this.takeBack(gesture));
      },
    };
  }

  undo(): void {
    if (this.options.readOnlyReason?.() != null) return;
    const gesture = this.done.at(-1);
    if (!gesture || !this.canUndo) return;
    const list = this.takeBack(gesture);
    this.done = this.done.slice(0, -1);
    this.undone = [...this.undone, gesture];
    this.publish(list);
  }

  redo(): void {
    if (this.options.readOnlyReason?.() != null) return;
    const gesture = this.undone.at(-1);
    if (!gesture || !this.canRedo) return;
    const list = this.apply(gesture);
    this.commit(gesture, list, this.undone.slice(0, -1));
  }

  /** Subscribers can immediately undo the published change or make another one. */
  private commit(
    gesture: Gesture,
    list: readonly PlayEdit[],
    undone: readonly Gesture[] = [],
  ): void {
    this.done = [...this.done, gesture];
    this.undone = undone;
    this.publish(list);
  }

  private resolveScope(entity: string, scopeOverride?: PlayEditScope): PlayEditScope {
    if (scopeOverride) return scopeOverride;
    // Runtime-spawned entities do not exist in the initial scene, so default them to step-override.
    if (isSpawned(entity) || this._scope === "step-override") {
      return { kind: "step-override", step: this.options.timeline.step };
    }
    return { kind: "retroactive-initial" };
  }

  private changes(
    gesture: string,
    liveDoc: ResolvedDocument,
    values: readonly FieldValues[],
    known: Gesture,
    scopeOverride?: PlayEditScope,
  ): Gesture {
    const initialDoc = this.options.initialDocument?.();
    return values.flatMap(({ entity, component, fields }) =>
      Object.entries(fields).flatMap(([field, raw]): Change[] => {
        const first = known.find(
          ({ edit: of }) =>
            of.entity === entity && of.component === component && of.field === field,
        );
        const scope = first?.edit.scope ?? this.resolveScope(entity, scopeOverride);
        const type = this.options.registry.get(component);
        const where = `${liveDoc.file}: entity "${entity}"`;
        if (!type) throw new Error(`${where}: unknown component "${component}"`);
        const operation = scope.kind === "step-override" ? "step" : "initial";
        if (operation === "initial") this.requireInitialStep();
        const value = normalizePlayField(type, field, raw, operation, where);
        if (operation === "initial" && isSpawned(entity)) {
          throw new Error(`${where}: ${component}.${field} requires an initial entity`);
        }
        const step =
          scope.kind === "retroactive-initial" ? this.options.timeline.first : scope.step;
        const edit: PlayEdit = {
          file: liveDoc.file,
          entity,
          component,
          field,
          value,
          gesture,
          step,
          rewound: false,
          scope,
        };
        if (first) return [{ ...first, edit }];
        const target = this.entityOf(entity);
        if (target === null) return [];
        const docForBefore =
          scope.kind === "retroactive-initial" && initialDoc && initialDoc.entities.has(entity)
            ? initialDoc
            : liveDoc;
        const latestRetro =
          scope.kind === "retroactive-initial"
            ? latestEdits(
                this.options.edits.state.list.filter(
                  (e) =>
                    e.step >= 0 &&
                    !e.rewound &&
                    e.scope?.kind === "retroactive-initial" &&
                    e.entity === entity &&
                    e.component === component &&
                    e.field === field,
                ),
              )[0]?.value
            : undefined;
        const componentValues = own(docForBefore.entities.get(entity)?.components, component);
        const rawBefore =
          latestRetro ??
          (componentValues !== undefined ? fieldValue(type, componentValues, field) : undefined);
        // The game goes on while somebody types: it can be gone by now.
        if (rawBefore == null) return [];
        // The live document shortens numbers for display. Undo needs the exact stored value.
        const before =
          scope.kind === "step-override" && typeof rawBefore === "number"
            ? this.options.world.getField(target, type.def as Write["component"], field as never)
            : rawBefore;
        return [{ edit, target, before }];
      }),
    );
  }

  private apply(gesture: Gesture): readonly PlayEdit[] {
    this.write(gesture.map(({ edit, target }) => ({ edit, target, value: edit.value })));
    return [...this.without(gesture), ...gesture.map(({ edit }) => edit)];
  }

  private takeBack(gesture: Gesture): readonly PlayEdit[] {
    this.write(gesture.map(({ edit, target, before }) => ({ edit, target, value: before })));
    return this.without(gesture);
  }

  private without(gesture: Gesture): readonly PlayEdit[] {
    const id = gesture[0]?.edit.gesture;
    return this.options.edits.state.list.filter((edit) => edit.gesture !== id);
  }

  private publish(list: readonly PlayEdit[]): void {
    this.options.edits.set({ list });
    this.options.changed();
  }

  /** Marks active play edits as rewound and clears undo/redo history without firing edit callbacks. */
  clearActiveEdits(): void {
    this.preview = undefined;
    const { edits } = this.options;
    edits.set({
      list: edits.state.list.map((edit) => (edit.step >= 0 ? { ...edit, rewound: true } : edit)),
      ops: [],
    });
    this.done = [];
    this.undone = [];
  }

  /** What was set after `step` is not in the game any more, but the person may still want it. */
  private rewind(step: number): void {
    this.preview = undefined;
    const { edits } = this.options;
    edits.set({
      list: edits.state.list.map((edit) =>
        edit.scope?.kind !== "retroactive-initial" && edit.step > step
          ? { ...edit, rewound: true }
          : edit,
      ),
    });
    this.done = this.done.filter((gesture) =>
      gesture.every(({ edit }) => edit.scope?.kind === "retroactive-initial" || edit.step <= step),
    );
    this.undone = [];
  }

  private write(
    values: readonly {
      readonly edit: PlayEdit;
      readonly target: EntityId;
      readonly value: JsonValue;
    }[],
  ): void {
    const { world, registry, timeline, isPaused } = this.options;
    const writes = values.flatMap(({ edit, target, value }): Write[] => {
      const type = registry.get(edit.component);
      const of = type?.fields.get(edit.field);
      if (!type || !of || of.kind === "list") {
        throw new Error(`[editor] ${edit.component}.${edit.field} cannot be set while playing`);
      }
      // The type is that of a component with fields, because the field is one of them.
      const component = type.def as Write["component"];
      // A historical target may no longer exist at the cursor. Resolve it during replay.
      const historical = edit.scope?.kind === "step-override" && edit.step !== timeline.step;
      if (!historical && !world.has(target, component)) return [];
      const ref = parseEntityRef(edit.entity) ?? resolveEntityRefOf(world, target);
      return [
        {
          entity: target,
          ...(ref ? { entityRef: ref } : {}),
          component,
          field: edit.field,
          value: this.encode(of, value),
          documentValue: value,
          file: edit.file,
          ...(edit.scope ? { scope: edit.scope } : {}),
        },
      ];
    });
    if (writes.length > 0) {
      this.options.beforeEdit?.();
      const fault = timeline.write(writes, { paused: isPaused() });
      if (fault) this.options.onFault?.(fault);
    }
  }

  private encode(type: ScalarFieldType, value: JsonValue): Write["value"] {
    if (type.kind !== "entity") return encodeScalarValue(type, value, this.options.resolveAsset);
    return (value === null ? null : this.entityOf(value as string)) ?? NULL_ENTITY;
  }

  /** By the name or stable EntityRef in the live document. */
  private entityOf(name: string): EntityId | null {
    const entity = resolveEntityByKey(this.options.world, name);
    return entity ?? null;
  }
}
