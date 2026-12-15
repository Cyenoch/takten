import {
  copyEntities,
  freeName,
  locate,
  type Clipboard,
  type ClipboardEntity,
} from "@takten/commands";
import {
  isObject,
  layerOf,
  own,
  prefabFile,
  textOf,
  type JsonValue,
  type ResolvedDocument,
  type SourceDocument,
} from "@takten/scene";
import type { DuplicateRegistrationError } from "@takten/tools-host/plugins";
import { Effect, type Scope } from "effect";

import { openCodeLocation } from "./codeIntel";
import { locateJsonLineForKey } from "./code/engineLinksModel";
import { createEntities, presetKeywords } from "./createEntity";
import type { EditorRegistrationError, EditorService, OpenDocument } from "./editor";
import { t, titleText } from "./messages";
import { panelsUxText } from "./messages/panelsUx";
import {
  bindDocumentViewFlagsLifecycle,
  commandTargets,
  instanceRoots,
  isEntityHiddenDirect,
  isEntityLockedDirect,
  setEntityHidden,
  setEntityLocked,
} from "./tree";
import { UserError } from "./userError";

/** Selects top-level entities added since `before` was resolved. */
export function selectCreatedTopEntities(editor: EditorService, before: OpenDocument): void {
  const after = editor.document;
  if (before.kind !== "ok" || after.kind !== "ok") return;
  const isNew = (id: string) => !before.resolved.entities.has(id);
  editor.select(
    [...after.resolved.entities.values()]
      .filter(({ id, parent }) => isNew(id) && (parent === null || !isNew(parent)))
      .map(({ id }) => id),
  );
}

/** Runs a command that makes entities, and selects those it put at the top of what it made. */
async function runAndSelect(
  editor: EditorService,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Promise<void> {
  const before = editor.document;
  if (!(await editor.run(name, input))) return;
  selectCreatedTopEntities(editor, before);
}

function isClipboardEntity(entry: unknown): entry is ClipboardEntity {
  if (!isObject(entry)) return false;
  if (typeof entry["id"] !== "string" || !isObject(entry["source"])) return false;
  return entry["parent"] === undefined || typeof entry["parent"] === "string";
}

/** Parses and validates clipboard text into an entity clipboard payload, or throws `UserError`. */
export function parseEntityClipboard(text: string): Clipboard {
  try {
    const value = JSON.parse(text) as unknown;
    if (
      isObject(value) &&
      typeof value["file"] === "string" &&
      Array.isArray(value["entities"]) &&
      value["entities"].every(isClipboardEntity)
    ) {
      return value as unknown as Clipboard;
    }
  } catch {
    // Any other text the user has copied.
  }
  throw new UserError(t.entities.emptyClipboard);
}

/** Opens the prefab that an entity comes from, with the same part of it selected. */
export function openPrefab(editor: EditorService, source: SourceDocument, id: string): void {
  const at = locate(source, id);
  if (at?.kind === "inherited") editor.goTo(prefabFile(at.prefab), [at.key]);
}

/** Project file path of the prefab that `id` comes from, or null if `id` is not inherited. */
export function prefabFileOf(source: SourceDocument, id: string): string | null {
  const at = locate(source, id);
  return at?.kind === "inherited" ? prefabFile(at.prefab) : null;
}

export type EntityOverrideChange =
  | {
      readonly kind: "field";
      readonly entity: string;
      readonly component: string;
      readonly field: string;
      readonly value: JsonValue;
    }
  | {
      readonly kind: "addedComponent";
      readonly entity: string;
      readonly component: string;
    }
  | {
      readonly kind: "addedEntity";
      readonly entity: string;
      readonly key: string;
    }
  | {
      readonly kind: "removed";
      readonly entity: string;
      readonly component?: string;
    };

export interface EntityOverrideSummary {
  readonly prefab: string | null;
  readonly changes: readonly EntityOverrideChange[];
  readonly totalCount: number;
  readonly fieldCount: number;
}

const EMPTY_OVERRIDE_SUMMARY: EntityOverrideSummary = {
  prefab: null,
  changes: [],
  totalCount: 0,
  fieldCount: 0,
};

/** Collects all overridden fields, added components, added child entities, and removed entries from one canonical change list. */
export function collectEntityOverrides(
  source: SourceDocument,
  resolved: ResolvedDocument,
  id: string,
): EntityOverrideSummary {
  const at = locate(source, id);
  if (at?.kind !== "inherited") return EMPTY_OVERRIDE_SUMMARY;
  let layerNode: JsonValue | undefined = source;
  for (const key of at.layer) layerNode = isObject(layerNode) ? own(layerNode, key) : undefined;
  if (!isObject(layerNode)) {
    return {
      prefab: at.prefab,
      changes: [],
      totalCount: 0,
      fieldCount: 0,
    };
  }
  const layer = layerOf(layerNode);
  const isInstanceRoot = instanceRoots(resolved).has(id);
  const prefix = id.slice(0, id.length - at.key.length);
  const keys = isInstanceRoot
    ? [
        ...new Set([
          ...Object.keys(layer.overrides),
          ...Object.keys(layer.added),
          ...Object.keys(layer.removed),
        ]),
      ]
    : [at.key];

  const changes: EntityOverrideChange[] = [];
  let fieldCount = 0;

  for (const key of keys) {
    const entity = prefix + key;
    const entityOverrides = own(layer.overrides, key);
    if (isObject(entityOverrides)) {
      for (const [component, fields] of Object.entries(entityOverrides)) {
        if (!isObject(fields)) continue;
        for (const [field, value] of Object.entries(fields)) {
          fieldCount += 1;
          changes.push({ kind: "field", entity, component, field, value });
        }
      }
    }
    const entityAdded = own(layer.added, key);
    if (isObject(entityAdded)) {
      if (textOf(entityAdded, "parent") !== undefined) {
        changes.push({ kind: "addedEntity", entity, key });
      } else {
        for (const component of Object.keys(entityAdded)) {
          changes.push({ kind: "addedComponent", entity, component });
        }
      }
    }
    const entityRemoved = own(layer.removed, key);
    if (entityRemoved === true) {
      changes.push({ kind: "removed", entity });
    } else if (isObject(entityRemoved)) {
      for (const component of Object.keys(entityRemoved)) {
        changes.push({ kind: "removed", entity, component });
      }
    }
  }

  return {
    prefab: at.prefab,
    changes,
    totalCount: changes.length,
    fieldCount,
  };
}

/** Applies all overridden field values of `id` (or the whole prefab instance) into its prefab. */
export async function applyAllOverrides(
  editor: EditorService,
  file: string,
  source: SourceDocument,
  resolved: ResolvedDocument,
  id: string,
): Promise<boolean> {
  const summary = collectEntityOverrides(source, resolved, id);
  const seen = new Set<string>();
  const commands: { readonly name: string; readonly input: Record<string, unknown> }[] = [];
  for (const change of summary.changes) {
    if (change.kind !== "field") continue;
    const key = `${change.entity}\0${change.component}`;
    if (seen.has(key)) continue;
    seen.add(key);
    commands.push({
      name: "override.apply",
      input: { file, entity: change.entity, component: change.component },
    });
  }
  if (commands.length === 0) return false;
  return editor.runAll("override.apply", commands);
}

/** Reverts all changes (overrides, added components, added child entities, removed entries) of `id` or the whole instance. */
export async function revertAllOverrides(
  editor: EditorService,
  file: string,
  source: SourceDocument,
  resolved: ResolvedDocument,
  id: string,
): Promise<boolean> {
  const summary = collectEntityOverrides(source, resolved, id);
  if (summary.changes.length === 0) return false;

  const addedEntityIds = summary.changes
    .filter(
      (c): c is Extract<EntityOverrideChange, { kind: "addedEntity" }> => c.kind === "addedEntity",
    )
    .map((c) => c.entity);
  const topAddedEntities = commandTargets(resolved, addedEntityIds).filter(
    (entity) => locate(source, entity)?.kind === "own",
  );
  const removedSubtree = new Set(addedEntityIds);
  const revertTargets = [
    ...new Set(
      summary.changes
        .filter((c) => c.kind !== "addedEntity")
        .map((c) => c.entity)
        .filter((entity) => !removedSubtree.has(entity)),
    ),
  ].filter((entity) => locate(source, entity)?.kind === "inherited");

  const commands: { readonly name: string; readonly input: Record<string, unknown> }[] = [
    ...topAddedEntities.map((entity) => ({ name: "entity.delete", input: { file, entity } })),
    ...revertTargets.map((entity) => ({ name: "override.revert", input: { file, entity } })),
  ];
  if (commands.length === 0) return false;
  return editor.runAll("override.revert", commands);
}

/** What can be done with entities, from the palette, by shortcut and in their context menu. */
export function entityActions(
  editor: EditorService,
  owner = "editor-documents",
): Effect.Effect<void, DuplicateRegistrationError | EditorRegistrationError, Scope.Scope> {
  return Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => bindDocumentViewFlagsLifecycle(editor)),
      (dispose) => Effect.sync(dispose),
    );
    const { connection } = editor;
    /** The open document and the selected entities in it, while they can be edited. */
    const editable = () => {
      const open = editor.document;
      return open.kind === "ok" && !open.live
        ? { ...open, ids: editor.ui.state.selection.filter((id) => open.resolved.entities.has(id)) }
        : null;
    };
    const isRunning = () => editor.running.state.resolved !== null;
    const needDocument = () =>
      editable() ? null : isRunning() ? t.blocked.stop : t.blocked.document;
    const needSelection = () =>
      needDocument() ?? ((editable()?.ids.length ?? 0) > 0 ? null : t.blocked.selection);
    /** The id commands take for the one selected entity, if it belongs to the document itself. */
    const single = () => {
      const open = editable();
      const [id, ...others] = open?.ids ?? [];
      if (!open || id === undefined || others.length > 0) return null;
      const instance = instanceRoots(open.resolved).get(id);
      const entity = instance ?? id;
      return entity.includes("/") ? null : { ...open, entity, isInstance: instance !== undefined };
    };

    const remove = async () => {
      const open = editable();
      if (!open) return;
      const { file } = open;
      const commands = commandTargets(open.resolved, open.ids).map((entity) => ({
        name: "entity.delete",
        input: { file, entity },
      }));
      if (await editor.runAll("entity.delete", commands)) editor.select([]);
    };
    const copy = async () => {
      const open = editable();
      if (!open) return;
      const { documents } = connection.state;
      const ids = commandTargets(open.resolved, open.ids);
      const clipboard = copyEntities(documents, editor.registry, open.file, ids);
      await navigator.clipboard.writeText(JSON.stringify(clipboard));
    };

    yield* editor.action(
      {
        id: "rename",
        icon: "edit",
        title: t.action.rename,
        shortcut: "F2",
        menu: "entity",
        blocked: () => needDocument() ?? (editable()?.ids.length === 1 ? null : t.blocked.one),
        run: () => editor.ui.set({ renaming: editor.ui.state.selection[0] ?? null }),
      },
      owner,
    );
    yield* editor.action(
      {
        id: "duplicate",
        icon: "duplicate",
        title: t.action.duplicate,
        shortcut: "Mod+D",
        menu: "entity",
        blocked: needSelection,
        async run() {
          const open = editable();
          if (!open) return;
          const entities = commandTargets(open.resolved, open.ids);
          await runAndSelect(editor, "entity.duplicate", { file: open.file, entities });
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "cut",
        icon: "cut",
        deletes: true,
        title: t.action.cut,
        shortcut: "Mod+X",
        menu: "entity",
        blocked: needSelection,
        async run() {
          await copy();
          await remove();
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "copy",
        icon: "copy",
        title: t.action.copy,
        shortcut: "Mod+C",
        menu: "entity",
        // Text that is selected somewhere on the page is what the user wants to copy then.
        blocked: () => needSelection() ?? (getSelection()?.isCollapsed === false ? "" : null),
        run: copy,
      },
      owner,
    );
    yield* editor.action(
      {
        id: "paste",
        icon: "paste",
        title: t.action.paste,
        shortcut: "Mod+V",
        menu: "entity",
        // Nobody knows what is in the clipboard before they ask for it.
        onlyFound: true,
        blocked: needDocument,
        async run() {
          const clipboard = parseEntityClipboard(await navigator.clipboard.readText());
          const open = editable();
          if (!open) return;
          // Next to the first selected entity. A prefab has one entity that everything else is below.
          const [id = ""] = open.ids;
          const parent = open.resolved.entities.get(id)?.parent ?? open.resolved.root;
          const { file } = open;
          const input = { file, clipboard, ...(parent !== null && { parent }) };
          await runAndSelect(editor, "entity.paste", input);
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "openPrefab",
        icon: "open",
        title: t.action.openPrefab,
        menu: "entity",
        blocked() {
          const open = editor.document;
          const [id, ...others] = editor.ui.state.selection;
          const isInstance =
            open.kind === "ok" &&
            id !== undefined &&
            others.length === 0 &&
            locate(open.source, id)?.kind === "inherited";
          return isInstance ? null : t.blocked.instance;
        },
        run() {
          const open = editor.document;
          const [id] = editor.ui.state.selection;
          if (open.kind === "ok" && id !== undefined) openPrefab(editor, open.source, id);
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "prefab.revealAsset",
        icon: "search",
        title: panelsUxText.hierarchy.revealPrefabAsset,
        menu: "entity",
        blocked() {
          const open = editor.document;
          const [id, ...others] = editor.ui.state.selection;
          const path =
            open.kind === "ok" && id !== undefined && others.length === 0
              ? prefabFileOf(open.source, id)
              : null;
          return path !== null ? null : t.blocked.instance;
        },
        run() {
          const open = editor.document;
          const [id] = editor.ui.state.selection;
          const path =
            open.kind === "ok" && id !== undefined ? prefabFileOf(open.source, id) : null;
          if (path !== null) editor.focusAsset(path);
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "prefab.applyAll",
        icon: "apply",
        title: panelsUxText.hierarchy.applyAllOverrides,
        menu: "entity",
        blocked() {
          const open = editable();
          const [id, ...others] = open?.ids ?? [];
          if (!open || id === undefined || others.length > 0) return t.blocked.instance;
          const summary = collectEntityOverrides(open.source, open.resolved, id);
          if (summary.prefab === null) return t.blocked.instance;
          return summary.fieldCount > 0 ? null : t.blocked.tool;
        },
        async run() {
          const open = editable();
          const [id] = open?.ids ?? [];
          if (open && id !== undefined) {
            await applyAllOverrides(editor, open.file, open.source, open.resolved, id);
          }
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "prefab.revertAll",
        icon: "reset",
        title: panelsUxText.hierarchy.revertAllOverrides,
        menu: "entity",
        blocked() {
          const open = editable();
          const [id, ...others] = open?.ids ?? [];
          if (!open || id === undefined || others.length > 0) return t.blocked.instance;
          const summary = collectEntityOverrides(open.source, open.resolved, id);
          if (summary.prefab === null) return t.blocked.instance;
          return summary.totalCount > 0 ? null : t.blocked.tool;
        },
        async run() {
          const open = editable();
          const [id] = open?.ids ?? [];
          if (open && id !== undefined) {
            await revertAllOverrides(editor, open.file, open.source, open.resolved, id);
          }
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "entity.toggleHidden",
        icon: "visibility",
        title: () => {
          const open = editor.document;
          const ids = editor.ui.state.selection;
          if (open.kind !== "ok" || ids.length === 0) return panelsUxText.hierarchy.hideEntity;
          const allHidden = ids.every((id) => isEntityHiddenDirect(open.file, id));
          return allHidden ? panelsUxText.hierarchy.showEntity : "Hide Entity";
        },
        menu: "entity",
        blocked: () => {
          const open = editor.document;
          if (open.kind !== "ok") return t.blocked.document;
          return editor.ui.state.selection.some((id) => open.resolved.entities.has(id))
            ? null
            : t.blocked.selection;
        },
        run() {
          const open = editor.document;
          if (open.kind !== "ok") return;
          const ids = editor.ui.state.selection.filter((id) => open.resolved.entities.has(id));
          if (ids.length === 0) return;
          const allHidden = ids.every((id) => isEntityHiddenDirect(open.file, id));
          setEntityHidden(open.file, ids, !allHidden);
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "entity.toggleLocked",
        icon: "lock",
        title: () => {
          const open = editor.document;
          const ids = editor.ui.state.selection;
          if (open.kind !== "ok" || ids.length === 0) return panelsUxText.hierarchy.lockEntity;
          const allLocked = ids.every((id) => isEntityLockedDirect(open.file, id));
          return allLocked ? panelsUxText.hierarchy.unlockEntity : "Lock Entity";
        },
        menu: "entity",
        blocked: () => {
          const open = editor.document;
          if (open.kind !== "ok") return t.blocked.document;
          return editor.ui.state.selection.some((id) => open.resolved.entities.has(id))
            ? null
            : t.blocked.selection;
        },
        run() {
          const open = editor.document;
          if (open.kind !== "ok") return;
          const ids = editor.ui.state.selection.filter((id) => open.resolved.entities.has(id));
          if (ids.length === 0) return;
          const allLocked = ids.every((id) => isEntityLockedDirect(open.file, id));
          setEntityLocked(open.file, ids, !allLocked);
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "extract",
        icon: "prefab",
        title: t.action.extract,
        menu: "entity",
        blocked: () =>
          needDocument() ?? (single()?.isInstance === false ? null : t.blocked.noInstance),
        async run() {
          const at = single();
          if (!at) return;
          const { file, entity } = at;
          const { documents } = connection.state;
          const prefab = freeName(`prefabs/${entity}`, (path) => documents.has(`${path}.prefab`));
          if (!(await editor.run("prefab.extract", { file, entity, prefab }))) return;
          const now = editor.document;
          if (now.kind === "ok") editor.select([now.resolved.instances.get(entity) ?? entity]);
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "makeLocal",
        icon: "unlink",
        title: t.action.makeLocal,
        menu: "entity",
        blocked: () =>
          needDocument() ?? (single()?.isInstance === true ? null : t.blocked.instance),
        async run() {
          const at = single();
          if (!at) return;
          const { file, entity } = at;
          // The root keeps the id of the instance.
          if (await editor.run("prefab.makeLocal", { file, entity })) editor.select([entity]);
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "entity.viewSource",
        icon: "code",
        title: "View Source",
        menu: "entity",
        blocked: needDocument,
        async run() {
          const open = editor.document;
          if (open.kind !== "ok") return;
          const entityId = editor.ui.state.selection[0];
          let line: number | undefined;
          let column: number | undefined;
          if (entityId) {
            try {
              const res = (await editor.service.post("/_editor/code/read", {
                file: open.file,
              })) as { readonly text?: string };
              if (typeof res.text === "string") {
                const pos = locateJsonLineForKey(res.text, entityId);
                if (pos) {
                  line = pos.line;
                  column = pos.column;
                }
              }
            } catch {
              // Fall back to opening the document at top.
            }
          }
          openCodeLocation(editor, {
            file: open.file,
            ...(line !== undefined ? { line } : {}),
            ...(column !== undefined ? { column } : {}),
          });
        },
      },
      owner,
    );
    yield* editor.action(
      {
        id: "delete",
        icon: "trash",
        deletes: true,
        title: t.action.delete,
        shortcut: "Delete",
        menu: "entity",
        blocked: needSelection,
        run: remove,
      },
      owner,
    );
    yield* editor.action(
      {
        id: "delete.backspace",
        title: t.action.delete,
        shortcut: "Backspace",
        hidden: true,
        blocked: needSelection,
        run: remove,
      },
      owner,
    );
    for (const preset of editor.registry.presets()) {
      yield* editor.action(
        {
          id: `create.${preset.id}`,
          title: t.action.createPreset(titleText(preset.title, preset.id)),
          keywords: presetKeywords(editor, preset),
          icon: () => editor.iconOf(preset.components),
          onlyFound: true,
          blocked: needDocument,
          run: () => createEntities(editor, [{ preset: preset.id }]),
        },
        owner,
      );
    }
  });
}
