import type { ResolvedEntity } from "@takten/scene";
import type { TilemapDef } from "@takten/tilemap";
import { layerEntityId } from "@takten/tilemap/editing";
import { Effect, Exit, Schema, Scope } from "effect";

import type { EditorService } from "../../client/editor";
import { t } from "../../client/messages";
import { pendingKeysFor } from "../../client/pending";
import { UserError } from "../../client/userError";
import { MAP_SUFFIX, SET_SUFFIX, type LayerTarget } from "./model";

export { layerEntityId as idOf };

const words = t.tilemap;
const rules = words.validation;

export interface TilesetDraft {
  readonly name: string;
  readonly texture: string;
  readonly width: number;
  readonly height: number;
}

export interface LayerDraft {
  readonly name: string;
  readonly tileset: string;
}

export interface DraftLease<T extends object> {
  /** Replaces this lease's active draft with a fresh identity, or returns `null` if the lease is closed. */
  set(draft: T): T | null;
  /** Completes and clears `draft` only if this lease is still open and `draft` is still the slot's active draft. */
  complete(draft: T): boolean;
  /** Releases this lease's draft from the slot if it still owns the slot; idempotent. */
  release(): void;
}

/** Owns a create action's active draft via `Scope`-bound leases; replaced on open, edit, submit, or unmount. */
export class DraftSlot<T extends object> {
  private draft: T | null = null;

  get current(): T | null {
    return this.draft;
  }

  /** Acquires a `Scope`-bound lease on this slot: closing the scope automatically releases its owned draft. */
  acquire(initial: T): Effect.Effect<DraftLease<T>, never, Scope.Scope> {
    return Effect.acquireRelease(
      Effect.sync(() => {
        let owned: T | null = { ...initial };
        let closed = false;
        this.draft = owned;
        const closeOwned = (candidate: T): boolean => {
          if (this.draft !== candidate) return false;
          this.draft = null;
          return true;
        };
        return {
          set: (next: T): T | null => {
            if (closed) return null;
            owned = { ...next };
            this.draft = owned;
            return owned;
          },
          complete: (submitted: T): boolean => {
            if (closed || owned !== submitted) return false;
            owned = null;
            return closeOwned(submitted);
          },
          release: () => {
            if (closed) return;
            closed = true;
            if (owned !== null) {
              closeOwned(owned);
              owned = null;
            }
          },
        };
      }),
      (lease) => Effect.sync(() => lease.release()),
    );
  }

  /** Synchronously opens a `Scope`-backed lease whose `release()` closes the underlying `Scope`. */
  open(initial: T): DraftLease<T> {
    const scope = Scope.makeUnsafe();
    const lease = Effect.runSync(Scope.provide(this.acquire(initial), scope));
    return {
      set: (next) => lease.set(next),
      complete: (submitted) => lease.complete(submitted),
      release: () => Effect.runSync(Scope.close(scope, Exit.void)),
    };
  }
}

/** Active create-form drafts owned by the tilemap plugin across panel unmounts and remounts. */
export interface TilemapDrafts {
  readonly tileset: DraftSlot<TilesetDraft>;
  readonly map: DraftSlot<LayerDraft>;
  readonly layer: DraftSlot<LayerDraft>;
}

export const createTilemapDrafts = (): TilemapDrafts => ({
  tileset: new DraftSlot<TilesetDraft>(),
  map: new DraftSlot<LayerDraft>(),
  layer: new DraftSlot<LayerDraft>(),
});

/** Finds the display entity in `scene` showing `(mapPath, index)`, preferring a reused `like` entity. */
function findLayerEntity(
  editor: EditorService,
  scene: string,
  mapPath: string,
  index: number,
  preferred?: string | null,
): string | null {
  if (!editor.connection.state.documents.has(scene)) return null;
  const resolved = editor.sourceDocument(scene);
  const matches = (entity: ResolvedEntity) => {
    const layer = entity.components.TileLayer;
    return layer?.map === mapPath && (layer.index ?? 0) === index;
  };
  if (preferred) {
    const reused = resolved.entities.get(preferred);
    if (reused && matches(reused)) return reused.id;
  }
  let found: string | null = null;
  for (const entity of resolved.entities.values()) {
    if (matches(entity)) found = entity.id;
  }
  return found;
}

export async function createTileset(
  editor: EditorService,
  { name, texture, width, height }: TilesetDraft,
  readImageSize: (
    url: string,
  ) => Promise<{ readonly width: number; readonly height: number } | null>,
): Promise<string | null> {
  const path = `${name}${SET_SUFFIX}`;
  const file = editor.assetFileOf(path);
  const size = await readImageSize(editor.assetUrl(texture));
  if (!size) throw new UserError(words.notAnImage, texture);
  const columns = Math.max(1, Math.floor(size.width / width));
  const rows = Math.max(1, Math.floor(size.height / height));
  return (await editor.run("tilemap.createTileset", {
    file,
    texture,
    width,
    height,
    columns,
    rows,
  }))
    ? path
    : null;
}

/** Validation schema for the new tileset form. */
export function createTilesetSchema(hasFile: (path: string) => boolean) {
  return Schema.toStandardSchemaV1(
    Schema.Struct({
      name: Schema.String.check(
        Schema.makeFilter((value) => {
          const trimmed = value.trim();
          if (trimmed === "") return rules.enterFile;
          if (hasFile(`${trimmed}${SET_SUFFIX}`)) return words.fileExists;
          return true;
        }),
      ),
      texture: Schema.String.check(
        Schema.makeFilter((value) => value.trim().length > 0 || rules.chooseImage),
      ),
      width: Schema.Number.check(
        Schema.isInt({ message: rules.integer }),
        Schema.isBetween({ minimum: 1, maximum: 4096 }, { message: rules.range(1, 4096) }),
      ),
      height: Schema.Number.check(
        Schema.isInt({ message: rules.integer }),
        Schema.isBetween({ minimum: 1, maximum: 4096 }, { message: rules.range(1, 4096) }),
      ),
    }),
  );
}

/** Submits a new map via the atomic `tilemap.createMap` command targeting the scene captured at submit. */
export async function submitMapCreate(
  editor: EditorService,
  lease: DraftLease<LayerDraft> | null,
  likeId: string | null,
  values: LayerDraft,
  onClose?: () => void,
): Promise<void> {
  const path = `${values.name}${MAP_SUFFIX}`;
  const file = editor.assetFileOf(path);
  const pending = pendingKeysFor(editor);
  if (pending.has(file)) return;
  const open = editor.document;
  const scene = open.kind === "ok" && !open.live ? open.file : null;
  const draft = lease?.set(values) ?? null;
  if (!draft) return;
  await pending.run(file, async () => {
    try {
      if (scene === null) throw new UserError(words.noScene);
      const ok = await editor.run("tilemap.createMap", {
        file,
        tileset: values.tileset,
        scene,
        ...(likeId !== null && { like: likeId }),
      });
      if (!ok) return;
      const entity = findLayerEntity(editor, scene, path, 0, likeId);
      if (lease?.complete(draft)) {
        onClose?.();
        if (editor.ui.state.file === scene && entity !== null) {
          editor.select([entity]);
        }
      }
    } catch (error: unknown) {
      editor.report(error);
    }
  });
}

/** Submits a new layer via the atomic `tilemap.addLayer` command targeting the scene captured at submit. */
export async function submitLayerCreate(
  editor: EditorService,
  lease: DraftLease<LayerDraft> | null,
  target: Pick<LayerTarget, "file" | "path" | "entity">,
  values: LayerDraft,
  onClose?: () => void,
): Promise<void> {
  const key = `${target.file}#${values.name}`;
  const pending = pendingKeysFor(editor);
  if (pending.has(key)) return;
  const open = editor.document;
  const scene = open.kind === "ok" && !open.live ? open.file : null;
  const draft = lease?.set(values) ?? null;
  if (!draft) return;
  await pending.run(key, async () => {
    try {
      if (scene === null) throw new UserError(words.noScene);
      const ok = await editor.run("tilemap.addLayer", {
        file: target.file,
        name: values.name,
        tileset: values.tileset,
        scene,
        like: target.entity,
      });
      if (!ok) return;
      const map = editor.connection.state.data.get(target.file) as unknown as
        TilemapDef | undefined;
      const index = map?.layers.findIndex((layer) => layer.name === values.name) ?? -1;
      const entity = index >= 0 ? findLayerEntity(editor, scene, target.path, index) : null;
      if (lease?.complete(draft)) {
        onClose?.();
        if (editor.ui.state.file === scene && entity !== null) {
          editor.select([entity]);
        }
      }
    } catch (error: unknown) {
      editor.report(error);
    }
  });
}

/** Submits a new tileset via the atomic `tilemap.createTileset` command and opens/closes only for the submitting lease. */
export async function submitTilesetCreate(
  editor: EditorService,
  lease: DraftLease<TilesetDraft> | null,
  values: TilesetDraft,
  readImageSize: (
    url: string,
  ) => Promise<{ readonly width: number; readonly height: number } | null>,
  onClose?: () => void,
): Promise<void> {
  const key = editor.assetFileOf(`${values.name}${SET_SUFFIX}`);
  const pending = pendingKeysFor(editor);
  if (pending.has(key)) return;
  const draft = lease?.set(values) ?? null;
  if (!draft) return;
  await pending.run(key, async () => {
    try {
      const path = await createTileset(editor, values, readImageSize);
      if (path !== null && lease?.complete(draft)) {
        editor.open(editor.assetFileOf(path));
        onClose?.();
      }
    } catch (error: unknown) {
      editor.report(error);
    }
  });
}

/** Validation schema for the new map or new layer form. */
export function createLayerSchema({
  hasLayer,
  hasFile,
}: {
  readonly hasLayer: ((name: string) => boolean) | null;
  readonly hasFile: (path: string) => boolean;
}) {
  return Schema.toStandardSchemaV1(
    Schema.Struct({
      name: Schema.String.check(
        Schema.makeFilter((value) => {
          const trimmed = value.trim();
          if (trimmed === "") return rules.enterName;
          if (hasLayer) {
            if (hasLayer(trimmed)) return words.nameTaken;
          } else if (hasFile(`${trimmed}${MAP_SUFFIX}`)) {
            return words.fileExists;
          }
          return true;
        }),
      ),
      tileset: Schema.String.check(
        Schema.makeFilter((value) => value.trim().length > 0 || rules.chooseTileset),
      ),
    }),
  );
}
