import type { PlatformError } from "@takten/platform";
import type { Effect } from "effect";

import type { Sparse } from "./defaults";
import type { Entry, SaveDetails } from "./directory";
import type { SaveDoc } from "./doc";
import type { SaveError, SaveErrorCode } from "./errors";
import type { MigrationContext, SaveKind } from "./kind";
import type { Input, Output, Schema, SparseInput } from "./parse";
import type { SaveChange } from "./repair";
import type { LoadResult, SaveStore } from "./store";
import type { SaveBody } from "./text";

export type KindMeta = Pick<SaveKind<Schema>, "name" | "version" | "history" | "historySpacing">;

export interface VersionStep {
  readonly version: number;
  readonly schema: Schema;
  readonly migrate?: (old: unknown, context: MigrationContext<unknown>) => unknown;
}

export type ReadData<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly sparse: Sparse;
      readonly changes: readonly SaveChange[];
    }
  | {
      readonly ok: false;
      readonly code: SaveErrorCode;
      readonly message: string;
      readonly cause?: unknown;
    };

export interface KindInternal<S extends Schema> {
  readonly versions: readonly [VersionStep, ...VersionStep[]];
  encode(input: Input<S> | SparseInput<Input<S>>, where: string): Sparse;
  check(sparse: Sparse, where: string): { readonly value: Output<S>; readonly sparse: Sparse };
  pin(sparse: Sparse): Sparse;
  start(sparse?: Sparse): Sparse | undefined;
  read(version: number, sparse: Sparse, repair: boolean): ReadData<Output<S>>;
}

export interface Change {
  readonly kind: KindMeta;
  readonly slot: string;
  readonly expect: number | "any";
  readonly damaged?: boolean;
  readonly rewinds?: boolean;
  readonly anew?: boolean | undefined;
  readonly forget?: boolean;
  readonly from?: number;
  readonly start?: Sparse | undefined;
  readonly content?: Omit<SaveBody, "save" | "rev">;
  readonly restore?: Entry;
  readonly done?: (rev: number) => void;
  readonly rebase?: (mine: Sparse) => Sparse | undefined;
}

export interface Found<T> {
  readonly result: LoadResult<T>;
  readonly sparse: Sparse | undefined;
  readonly rev: number;
  readonly rewound: number | undefined;
  readonly begun: number | undefined;
  readonly damaged: boolean;
  readonly rewinds: boolean;
}

export type ReadSlot = <S extends Schema>(
  kind: SaveKind<S>,
  slot: string,
) => Effect.Effect<Found<Output<S>>, SaveError | PlatformError>;

export interface Pending {
  readonly dirty: boolean;
  readonly kind: Pick<KindMeta, "name">;
  readonly slot: string;
  readonly edits: number;
  follow(
    before: number,
    rev: number,
    stored: Sparse | undefined,
    rebase: (mine: Sparse) => Sparse | undefined,
  ): boolean;
  deleted(edits: number): void;
  details(value: unknown): SaveDetails | undefined;
  take(time: number): Change | undefined;
  rescue(rev: number, time: number): Change | undefined;
  adoptRestored(opened: {
    readonly result: LoadResult<unknown>;
    readonly sparse: Sparse | undefined;
    readonly rev: number;
    readonly rewinds: boolean;
  }): void;
  discard(): void;
}

export interface StoreInternal {
  attach(doc: Pending): () => void;
  schedule(): void;
  flushSlot(
    kind: Pick<KindMeta, "name">,
    slot: string,
  ): Effect.Effect<void, SaveError | PlatformError>;
  slots(kind: Pick<KindMeta, "name">): Effect.Effect<string[], SaveError | PlatformError>;
  isOpen(kind: Pick<KindMeta, "name">, slot: string): boolean;
  rescue(
    kind: Pick<KindMeta, "name">,
    slot: string,
    seen: { readonly damaged: boolean; readonly rev: number },
    time: number,
  ): Change | undefined;
  details(kind: Pick<KindMeta, "name">, slot: string, value: unknown): SaveDetails | undefined;
  report(error: unknown): void;
  now(): Effect.Effect<number>;
  open<S extends Schema>(
    kind: SaveKind<S>,
    slot: string,
  ): Effect.Effect<
    {
      readonly result: LoadResult<Output<S>>;
      readonly sparse: Sparse | undefined;
      readonly rev: number;
      readonly rewinds: boolean;
    },
    SaveError | PlatformError
  >;
  quietly<T>(
    build: (
      read: ReadSlot,
    ) => Effect.Effect<
      { readonly result: T; readonly changes: readonly Change[] },
      SaveError | PlatformError
    >,
  ): Effect.Effect<T, SaveError | PlatformError>;
  where(kind: Pick<KindMeta, "name">, slot: string): string;
  flushForSandbox(): void;
  restoreFromStorage(): void;
}

export const CLOUD_STATE = { name: "@cloud", version: 1, history: 0, historySpacing: 0 } as const;
export const TAKEN = { name: "@taken", version: 1, history: 0, historySpacing: 0 } as const;
export const cloudSlot = (kind: Pick<KindMeta, "name">, slot: string) =>
  `${encodeURIComponent(kind.name)}/${encodeURIComponent(slot)}`;

const kinds = new WeakMap<object, KindInternal<Schema>>();
const docs = new WeakMap<object, Pending>();
const stores = new WeakMap<object, StoreInternal>();

export function registerKind<S extends Schema>(kind: SaveKind<S>, internal: KindInternal<S>): void {
  kinds.set(kind, internal as unknown as KindInternal<Schema>);
}

export function kindInternal<S extends Schema>(kind: SaveKind<S>): KindInternal<S> {
  const found = kinds.get(kind);
  if (!found) throw new Error(`[save] "${kind.name}" was not created by defineSave`);
  return found as unknown as KindInternal<S>;
}

export function registerDoc<S extends Schema>(doc: SaveDoc<S>, internal: Pending): void {
  docs.set(doc, internal);
}

export function docInternal<S extends Schema>(doc: SaveDoc<S>): Pending {
  const found = docs.get(doc);
  if (!found) throw new Error("[save] the document was not created by openDoc");
  return found;
}

export function registerStore(store: SaveStore, internal: StoreInternal): void {
  stores.set(store, internal);
}

export function storeInternal(store: SaveStore): StoreInternal {
  const found = stores.get(store);
  if (!found) throw new Error(`[save] "${store.profile}" was not created by openSaves`);
  return found;
}
