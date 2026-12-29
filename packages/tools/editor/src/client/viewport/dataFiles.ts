import { Animations, type AnimationData } from "@takten/animation";
import type { DataSet } from "@takten/commands";
import type { App } from "@takten/core";
import type { I18n } from "@takten/i18n";
import { Tables } from "@takten/tables";
import { Context } from "effect";

import { compileLiveLocaleCatalogResult, type EditorContentSnapshot } from "../contentSnapshot";
import type { EditorService } from "../editor";

/** Service key matching every `defineI18n(...)` definition on an `App` (`"@takten/i18n/I18n"`). */
const AnyI18n = Context.Service<I18n>("@takten/i18n/I18n");

export interface AppDataFilesOptions {
  readonly animations?: Readonly<Record<string, string>>;
  /** Maps an asset-relative path (e.g. `"enemies/slime/slime.skinset.json"`) to its declaring subpackage. */
  readonly subpackageOf?: (assetPath: string) => string | undefined;
  /** Returns whether `subpackage` is currently loaded in the target `App`. */
  readonly isSubpackageLoaded?: (subpackage: string) => boolean;
}

/** Keeps the data files that an app has loaded from disk up to date with the edit session. */
export class AppDataFiles {
  private known: DataSet | null = null;
  private knownSnapshot: EditorContentSnapshot | null = null;
  private readonly i18nErrors = new Map<string, string>();
  /** Translation/source files explicitly deleted from the live session; never re-poured from stale snapshots. */
  private readonly deletedI18nFiles = new Set<string>();
  /** Data files deferred until their owning subpackage loads, preserving lazy subpackage gates on Play boot. */
  private readonly deferredBySubpackage = new Map<string, Set<string>>();

  constructor(
    private readonly editor: EditorService,
    private readonly app: App,
    private readonly forEdit = false,
    private readonly options?: AppDataFilesOptions,
  ) {}

  /** Latest live i18n preview errors keyed by catalog file path (cleared once the file recovers). */
  get i18nPreviewErrors(): ReadonlyMap<string, string> {
    return this.i18nErrors;
  }

  sync(
    input: Pick<EditorService["connection"]["state"], "data" | "status"> = this.editor.connection
      .state,
  ): void {
    const { data, status } = input;
    const snapshot = this.editor.contentSnapshot?.state ?? null;
    const { known, knownSnapshot } = this;
    const dataChanged = data !== known;
    const snapshotChanged = this.forEdit && snapshot !== null && snapshot !== knownSnapshot;
    if (!dataChanged && !snapshotChanged) return;
    this.known = data;
    this.knownSnapshot = snapshot;

    if (dataChanged) {
      if (known !== null) {
        for (const file of known.keys()) {
          if (data.has(file)) continue;
          const wasDeferred = this.removeFromDeferred(file);
          const path = this.editor.assetPathOf(file);
          const def = this.editor.extensions.state.dataFiles.find((d) => file.endsWith(d.suffix));
          if (wasDeferred || path === null || !def?.remove) continue;
          try {
            def.remove(this.app, path, { forEdit: this.forEdit });
          } catch (error) {
            this.editor.report(error);
          }
        }
      }
      const notOnDisk = new Set([...status.unsaved, ...status.conflicts.map(({ file }) => file)]);
      for (const [file, content] of data) {
        const path = this.editor.assetPathOf(file);
        const def = this.editor.extensions.state.dataFiles.find((d) => file.endsWith(d.suffix));
        if (path === null || !def) continue;
        if (known ? known.get(file) === content : !def.compiled && !notOnDisk.has(file)) continue;
        const subpackage = this.options?.subpackageOf?.(path);
        if (subpackage !== undefined && !this.options?.isSubpackageLoaded?.(subpackage)) {
          let pending = this.deferredBySubpackage.get(subpackage);
          if (!pending) {
            pending = new Set();
            this.deferredBySubpackage.set(subpackage, pending);
          }
          pending.add(file);
          continue;
        }
        this.removeFromDeferred(file);
        this.applyFile(def, path, content);
      }
    }

    if (this.forEdit && snapshot !== null) {
      if (snapshotChanged && knownSnapshot !== null) {
        this.syncSubpackageTables(knownSnapshot, snapshot);
      }
      this.syncEditI18n(known, data, snapshot, snapshotChanged);
    }
  }

  /** Flushes any data files that were deferred until `subpackage` finished loading. */
  syncSubpackage(subpackage: string): void {
    const files = this.deferredBySubpackage.get(subpackage);
    if (!files || files.size === 0 || !this.known) return;
    this.deferredBySubpackage.delete(subpackage);
    for (const file of files) {
      const content = this.known.get(file);
      const path = this.editor.assetPathOf(file);
      const def = this.editor.extensions.state.dataFiles.find((d) => file.endsWith(d.suffix));
      if (content === undefined || path === null || !def) continue;
      this.applyFile(def, path, content);
    }
  }

  private removeFromDeferred(file: string): boolean {
    let removed = false;
    for (const [pkg, files] of this.deferredBySubpackage) {
      if (files.delete(file)) {
        removed = true;
        if (files.size === 0) this.deferredBySubpackage.delete(pkg);
      }
    }
    return removed;
  }

  private applyFile(
    def: EditorService["extensions"]["state"]["dataFiles"][number],
    path: string,
    content: NonNullable<ReturnType<DataSet["get"]>>,
  ): void {
    try {
      const payload = this.options?.animations?.[path];
      if (payload !== undefined) {
        const player = this.app.tryGet(Animations);
        if (!player) return;
        const animation = JSON.parse(payload) as AnimationData;
        switch (animation.kind) {
          case "timeline":
            player.replaceTimeline(path, animation);
            break;
          case "clip":
            player.replaceClip(path, animation);
            break;
          case "machine":
            player.replaceMachine(path, animation);
            break;
          case "skin":
            player.replaceSkin(path, animation);
            break;
          case "skinSet":
            player.replaceSkinSet(path, animation);
            break;
        }
        return;
      }
      def.apply(this.app, path, content, { forEdit: this.forEdit });
    } catch (error) {
      this.editor.report(error);
    }
  }

  /**
   * Reuses `@takten/tables`'s built-in `Tables.invalidateSubpackage` loader hook so changed
   * subpackage tables hot-swap in place and removed subpackage tables evict cleanly.
   */
  private syncSubpackageTables(previous: EditorContentSnapshot, next: EditorContentSnapshot): void {
    const tables = this.app.tryGet(Tables);
    if (!tables) return;
    for (const [path, payload] of Object.entries(next.subpackageTables)) {
      if (previous.subpackageTables[path] === payload) continue;
      try {
        tables.invalidateSubpackage(path, payload);
      } catch (error) {
        this.editor.report(error);
      }
    }
    for (const path of Object.keys(previous.subpackageTables)) {
      if (Object.hasOwn(next.subpackageTables, path)) continue;
      try {
        tables.invalidateSubpackage(path);
      } catch (error) {
        this.editor.report(error);
      }
    }
  }

  private recordI18nError(file: string, detail: string): void {
    if (this.i18nErrors.get(file) === detail) return;
    this.i18nErrors.set(file, detail);
    this.editor.report(new Error(`[i18n preview] ${file}: ${detail}`));
  }

  /**
   * Live-compiles managed `.messages` files from the edit session into this `EditView` `App`'s
   * `I18n` service without touching any other `App` instance (e.g. an active `PlayRun`).
   * Distinguishes initial load, deletion (persists in `deletedI18nFiles` so subsequent snapshots
   * never pour deleted translations back in), source contract updates (re-applies remaining live
   * translations against the updated source contract), and invalid drafts (reports explicitly).
   */
  private syncEditI18n(
    previous: DataSet | null,
    data: DataSet,
    snapshot: EditorContentSnapshot,
    snapshotChanged: boolean,
  ): void {
    const i18n = this.app.tryGet(AnyI18n);
    const meta = this.editor.contentMeta?.state.i18n;
    if (!i18n || !meta) return;

    const applyLocale = (
      locale: string,
      file: string,
      isSource: boolean,
      forceReapply: boolean,
    ): boolean => {
      const live = data.get(file);
      const hadLive = previous?.has(file) ?? false;

      if (live !== undefined) {
        this.deletedI18nFiles.delete(file);
        if (!forceReapply && previous !== null && previous.get(file) === live && !snapshotChanged) {
          return false;
        }
        const compiled = compileLiveLocaleCatalogResult(live, isSource);
        if (!compiled.ok) {
          this.recordI18nError(file, compiled.error);
          return false;
        }
        try {
          if (isSource) {
            i18n.replaceCatalog(locale, compiled.catalog, { allowContractChange: true });
          } else {
            i18n.replaceCatalog(locale, compiled.catalog);
          }
          this.i18nErrors.delete(file);
          return true;
        } catch (cause) {
          this.recordI18nError(file, cause instanceof Error ? cause.message : String(cause));
          return false;
        }
      }

      // File disappeared from the live session `data`: record deletion and never re-pour stale snapshots.
      if (hadLive) {
        this.deletedI18nFiles.add(file);
        if (!isSource) {
          try {
            i18n.replaceCatalog(locale, {});
            this.i18nErrors.delete(file);
            return true;
          } catch (cause) {
            this.recordI18nError(file, cause instanceof Error ? cause.message : String(cause));
          }
        } else {
          this.recordI18nError(file, "source message catalog was removed from the session");
        }
        return false;
      }

      if (this.deletedI18nFiles.has(file)) {
        return false;
      }

      // Initial sync or host snapshot update for a locale not present in `data`.
      if (previous === null || snapshotChanged || forceReapply) {
        const fallback = isSource
          ? snapshot.sourceCatalog
          : (snapshot.localeCatalogs[locale] ?? {});
        if (!fallback) return false;
        try {
          if (isSource) {
            i18n.replaceCatalog(locale, fallback, { allowContractChange: true });
          } else {
            i18n.replaceCatalog(locale, fallback);
          }
          this.i18nErrors.delete(file);
          return true;
        } catch (cause) {
          this.recordI18nError(file, cause instanceof Error ? cause.message : String(cause));
        }
      }
      return false;
    };

    const sourceUpdated = applyLocale(meta.source, meta.sourceFile, true, false);
    for (const locale of meta.locales) {
      const file = meta.files[locale];
      if (file) applyLocale(locale, file, false, sourceUpdated);
    }
  }
}
