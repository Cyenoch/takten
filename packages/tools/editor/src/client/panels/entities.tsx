import { documentKind, prefabFile } from "@takten/scene";
import * as stylex from "@stylexjs/stylex";
import { useForm } from "@tanstack/react-form";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";

import {
  Button,
  ContextMenu,
  createInlineRename,
  Empty,
  Icon,
  IconButton,
  isComposing,
  issueText,
  MenuAt,
  MenuItems,
  MenuSeparator,
  Picker,
  Popover,
  SearchInput,
  shared,
  TextInput,
  Tooltip,
  useScrollFade,
  type IconSource,
  type InlineRenameController,
  type MenuEntry,
  type PickerItem,
} from "../../ui";
import { color, font, motion, radius, size, space } from "../../ui/tokens.stylex";
import { areFilesOver, takeFiles } from "../assets/drag";
import { canPlace, placeFiles } from "../assets/files";
import { buildCreateEntityEntries, type CreateTargetState } from "../contextMenu";
import { createEntities, presetKeywords, type NewEntity } from "../createEntity";
import type { EditorService } from "../editor";
import { collectEntityOverrides, openPrefab, parseEntityClipboard } from "../entityActions";
import { iconOf } from "../entityIcon";
import { entityRenameSchema } from "../forms";
import { useDocument, useEditor, useExtensions, useUi } from "../hooks";
import { actionTitle, t, titleText } from "../messages";
import { panelsUxText } from "../messages/panelsUx";
import { shortcutLabel } from "../shortcuts";
import { useStore } from "../store";
import {
  clearEntityFlags,
  clearEntityDrag,
  commandTargets,
  editorDragId,
  entityRows,
  entitySearchTarget,
  entityViewFlags,
  flagsForFile,
  isEntityHidden,
  isEntityHiddenDirect,
  isEntityLocked,
  isEntityLockedDirect,
  leaveSolo,
  parseEntitySearch,
  planHierarchyReparent,
  queryErrorSlice,
  rangeBetween,
  readEntityDrag,
  setAllFolds,
  setEntityHidden,
  setEntityLocked,
  soloEntityVisibility,
  startEntityDrag,
  startsFolded,
  stepShiftSelection,
  toggleEntityHidden,
  toggleEntityLocked,
  toggleSubtreeFolds,
  visibilityGroupOf,
  visibleRowIdFor,
  type EntityRow,
} from "../tree";

const EYE_OFF_ICON: IconSource = {
  path: "M2 8c1.7-2.8 3.8-4 6-4s4.3 1.2 6 4M2.5 2.5l11 11",
};
const EXPAND_ALL_ICON: IconSource = {
  path: "M3 5l5 4 5-4M3 10l5 4 5-4",
};
const COLLAPSE_ALL_ICON: IconSource = {
  path: "M3 9l5-4 5 4M3 14l5-4 5 4",
};
const FILTER_ICON: IconSource = {
  path: "M2.5 3.5h11l-4.2 5v4l-2.6 1.2V8.5z",
};

const styles = stylex.create({
  panel: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0 },
  filterPill: {
    flexShrink: 0,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    rowGap: space.xs,
    columnGap: space.s,
    minHeight: 26,
    paddingInline: size.inset,
    paddingBlock: space.xs,
    backgroundColor: color.accentSoft,
    fontSize: size.small,
    color: color.ink,
  },
  filterPillText: {
    display: "inline-flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
  },
  groupPill: { flexWrap: "nowrap" },
  filterPillClear: {
    flexShrink: 0,
    height: 20,
    minHeight: 20,
    marginInlineStart: "auto",
    paddingInline: space.s,
    fontSize: size.small,
  },
  queryError: {
    display: "flex",
    gap: space.m,
    paddingInline: size.inset,
    paddingBottom: space.m,
    color: color.error,
  },
  tree: { flexGrow: 1, position: "relative", overflow: "auto" },
  rows: { position: "relative" },
  row: {
    position: "absolute",
    top: 0,
    insetInline: space.s,
    display: "flex",
    alignItems: "center",
    gap: space.s,
    height: size.row,
    paddingInlineEnd: space.s,
    borderRadius: radius.control,
    cursor: "default",
    userSelect: "none",
    backgroundColor: { default: "transparent", ":hover": color.hover },
  },
  rowHidden: { opacity: 0.48 },
  selected: { backgroundColor: color.accentSoft, color: color.ink },
  dropInside: {
    outline: `2px solid ${color.accent}`,
    outlineOffset: -2,
    backgroundColor: color.accentSoft,
  },
  dropRoot: {
    outline: `2px dashed ${color.accent}`,
    outlineOffset: -2,
  },
  rootDropHint: {
    margin: space.m,
    paddingBlock: space.s,
    paddingInline: space.m,
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: color.accent,
    backgroundColor: color.accentSoft,
    color: color.accent,
    fontSize: size.small,
    textAlign: "center",
    pointerEvents: "none",
  },
  twist: {
    flexShrink: 0,
    display: "grid",
    placeItems: "center",
    width: 14,
    height: "100%",
    color: color.muted,
  },
  leaf: { visibility: "hidden" },
  arrow: { transitionProperty: "transform", transitionDuration: motion.fast, transform: "none" },
  open: { transform: "rotate(90deg)" },
  prefab: { color: color.prefab },
  overrideDot: {
    flexShrink: 0,
    width: 6,
    height: 6,
    borderRadius: "50%",
    backgroundColor: color.prefab,
  },
  rowActions: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: 2,
    marginInlineStart: "auto",
  },
  rowActionsIdleHidden: {
    display: {
      default: "none",
      [stylex.when.ancestor(":hover")]: "flex",
      [stylex.when.ancestor(":focus-within")]: "flex",
    },
  },
  hoverReveal: {
    display: {
      default: "none",
      [stylex.when.ancestor(":hover")]: "inline-flex",
      [stylex.when.ancestor(":focus-within")]: "inline-flex",
    },
  },
  activeToggle: {
    display: "inline-flex",
    color: color.ink,
  },
  rename: { height: 20, flexGrow: 1, minWidth: 0 },
  emptyNotice: { fontWeight: font.strong },
  filterTrigger: {
    height: size.control,
    minWidth: size.control,
    paddingInline: space.m,
    gap: space.xs,
    fontSize: size.small,
  },
  filterTriggerIdle: {
    width: size.control,
    paddingInline: 0,
  },
  filterPopover: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    minWidth: 180,
    maxWidth: 240,
    padding: space.m,
  },
  filterPopoverList: {
    display: "flex",
    flexDirection: "column",
    gap: 2,
    maxHeight: 220,
    overflowY: "auto",
  },
  filterOption: {
    justifyContent: "space-between",
    width: "100%",
    height: size.row,
    paddingInline: space.m,
    fontSize: size.small,
  },
  filterOptionLabel: {
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  filterPopoverFooter: {
    display: "flex",
    justifyContent: "flex-end",
    paddingTop: space.xs,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
  },
});

interface QueryToken {
  readonly kind: "word" | "text" | "operator" | "symbol" | "end";
  readonly value: string;
  readonly at: number;
  readonly end: number;
}

const QUERY_TOKEN =
  /\s*(?:"([^"]*)"|(==|!=|>=|<=|>|<|=)|([&|!().])|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?![\w-]))|([\p{L}\p{N}_][\p{L}\p{N}_/-]*))/uy;

function tokenizeQuery(text: string): QueryToken[] | null {
  const tokens: QueryToken[] = [];
  const end = text.trimEnd().length;
  QUERY_TOKEN.lastIndex = 0;
  while (QUERY_TOKEN.lastIndex < end) {
    const from = QUERY_TOKEN.lastIndex;
    const match = QUERY_TOKEN.exec(text);
    if (!match) return null;
    const [all, quoted, operator, symbol, number, word] = match;
    const at = from + (all.length - all.trimStart().length);
    const [kind, value]: [QueryToken["kind"], string] =
      quoted !== undefined
        ? ["text", quoted]
        : operator !== undefined
          ? ["operator", operator]
          : symbol !== undefined
            ? ["symbol", symbol]
            : ["word", (number ?? word) as string];
    tokens.push({ kind, value, at, end: QUERY_TOKEN.lastIndex });
  }
  tokens.push({ kind: "end", value: "", at: text.length, end: text.length });
  return tokens;
}

interface TopTerm {
  readonly start: number;
  readonly end: number;
  readonly standaloneWord: string | null;
}

type ParsedFilterAst =
  | { readonly kind: "disjunction" }
  | { readonly kind: "conjunction"; readonly terms: readonly TopTerm[] };

function parseFilterAst(text: string): ParsedFilterAst | null {
  const tokens = tokenizeQuery(text);
  if (!tokens) return null;
  let index = 0;
  const peek = () => tokens[index] as QueryToken;
  const take = () => {
    const token = peek();
    if (token.kind !== "end") index += 1;
    return token;
  };
  const takeSymbol = (sym: string) => {
    const token = peek();
    if (token.kind !== "symbol" || token.value !== sym) return false;
    index += 1;
    return true;
  };

  const parseTerm = (): { readonly standaloneWord: string | null } | null => {
    if (takeSymbol("!")) {
      const inner = parseTerm();
      return inner ? { standaloneWord: null } : null;
    }
    if (takeSymbol("(")) {
      const inner = parseAny();
      if (!inner || !takeSymbol(")")) return null;
      return { standaloneWord: null };
    }
    const token = take();
    if (token.kind === "text") return { standaloneWord: null };
    if (token.kind !== "word") return null;
    if (takeSymbol(".")) {
      const field = take();
      if (field.kind !== "word") return null;
      const op = take();
      if (op.kind !== "operator") return null;
      const val = take();
      if (val.kind !== "word" && val.kind !== "text") return null;
      return { standaloneWord: null };
    }
    return { standaloneWord: token.value };
  };

  const parseAll = (): readonly TopTerm[] | null => {
    const terms: TopTerm[] = [];
    const firstStart = peek().at;
    const first = parseTerm();
    if (!first) return null;
    const firstEnd = (tokens[index - 1] as QueryToken).end;
    terms.push({ start: firstStart, end: firstEnd, standaloneWord: first.standaloneWord });
    while (takeSymbol("&")) {
      const termStart = peek().at;
      const next = parseTerm();
      if (!next) return null;
      const termEnd = (tokens[index - 1] as QueryToken).end;
      terms.push({ start: termStart, end: termEnd, standaloneWord: next.standaloneWord });
    }
    return terms;
  };

  const parseAny = (): ParsedFilterAst | null => {
    const first = parseAll();
    if (!first) return null;
    let branchCount = 1;
    while (takeSymbol("|")) {
      if (!parseAll()) return null;
      branchCount += 1;
    }
    return branchCount > 1 ? { kind: "disjunction" } : { kind: "conjunction", terms: first };
  };

  const ast = parseAny();
  if (!ast || peek().kind !== "end") return null;
  return ast;
}

function unwrapOuterParens(expr: string): string {
  let current = expr.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    const tokens = tokenizeQuery(current);
    if (!tokens || tokens.length < 4) break;
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < tokens.length - 1; i += 1) {
      const token = tokens[i] as QueryToken;
      if (token.kind === "symbol" && token.value === "(") depth += 1;
      else if (token.kind === "symbol" && token.value === ")") depth -= 1;
      if (depth === 0 && i < tokens.length - 2) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole || depth !== 0) break;
    current = current
      .slice((tokens[0] as QueryToken).end, (tokens[tokens.length - 2] as QueryToken).at)
      .trim();
  }
  return current;
}

function joinConjunction(clauses: readonly string[]): string {
  if (clauses.length === 0) return "";
  if (clauses.length === 1) return unwrapOuterParens(clauses[0] as string);
  return clauses.join(" & ");
}

/** Returns component names active in the outermost top-level conjunction of `text`. */
export function activeComponentFilters(text: string, available: ReadonlySet<string>): string[] {
  if (text.trim() === "") return [];
  const ast = parseFilterAst(text);
  if (!ast || ast.kind !== "conjunction") return [];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const term of ast.terms) {
    if (
      term.standaloneWord !== null &&
      available.has(term.standaloneWord) &&
      !seen.has(term.standaloneWord)
    ) {
      seen.add(term.standaloneWord);
      found.push(term.standaloneWord);
    }
  }
  return found;
}

/** Toggles a component filter in the outermost conjunction while preserving OR/negation/field semantics. */
export function toggleComponentFilter(text: string, component: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return component;
  const ast = parseFilterAst(text);
  if (!ast) return text;
  if (ast.kind === "disjunction") {
    return `(${trimmed}) & ${component}`;
  }
  const hasComponent = ast.terms.some((term) => term.standaloneWord === component);
  if (hasComponent) {
    const remaining = ast.terms
      .filter((term) => term.standaloneWord !== component)
      .map((term) => text.slice(term.start, term.end).trim());
    return joinConjunction(remaining);
  }
  const existing = ast.terms.map((term) => text.slice(term.start, term.end).trim());
  return joinConjunction([...existing, component]);
}

/** Removes outermost standalone component filter terms in `available` without altering OR/field/negation clauses. */
export function clearComponentFilters(text: string, available: ReadonlySet<string>): string {
  if (text.trim() === "") return "";
  const ast = parseFilterAst(text);
  if (!ast || ast.kind !== "conjunction") return text;
  const remaining = ast.terms
    .filter((term) => term.standaloneWord === null || !available.has(term.standaloneWord))
    .map((term) => text.slice(term.start, term.end).trim());
  return joinConjunction(remaining);
}

const lastPart = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const prefabOf = (file: string) => file.slice(0, -prefabFile("").length);

const CREATE_CATEGORY_PRIORITY: Readonly<Record<string, number>> = {
  basic: 0,
  sprites: 1,
  cameras: 2,
};

/** Orders `+ New Entity` presets so Basic (`Empty`, `Sprite`, `Camera`) stay pinned above Animation/Audio. */
export function orderCreateMenuItems(
  presets: readonly { readonly category: string; readonly item: PickerItem }[],
  prefabs: readonly PickerItem[],
  blank: PickerItem,
): readonly PickerItem[] {
  const orderedPresets = [...presets]
    .sort((a, b) => {
      const pa = CREATE_CATEGORY_PRIORITY[a.category.toLowerCase()] ?? Number.MAX_SAFE_INTEGER;
      const pb = CREATE_CATEGORY_PRIORITY[b.category.toLowerCase()] ?? Number.MAX_SAFE_INTEGER;
      return pa - pb;
    })
    .map((entry) => entry.item);
  return [blank, ...orderedPresets, ...prefabs];
}

function CreateMenu() {
  const editor = useEditor();
  const open = useDocument();
  if (open.kind !== "ok") return null;
  const { file, live } = open;
  const presets = editor.registry.presets().map((preset) => ({
    category: preset.category,
    item: {
      id: preset.id,
      title: titleText(preset.title, lastPart(preset.id)),
      keywords: presetKeywords(editor, preset),
      icon: editor.iconOf(preset.components),
      group: titleText(editor.registry.groupTitle(preset.category), preset.category),
    } satisfies PickerItem,
  }));
  const prefabs = [...editor.connection.state.documents.keys()]
    .filter((path) => documentKind(path) === "prefab" && path !== file)
    .map((path): PickerItem => {
      return { id: path, title: prefabOf(path), icon: "prefab", group: t.app.prefabs };
    });
  const blank: PickerItem = {
    id: "",
    title: t.entities.blank,
    icon: "entity",
    group: titleText(editor.registry.groupTitle("basic"), "basic"),
  };
  const createItems = orderCreateMenuItems(presets, prefabs, blank);
  const entityOf = (id: string): NewEntity => {
    if (id === "") return {};
    return documentKind(id) === "prefab" ? { prefab: prefabOf(id) } : { preset: id };
  };
  return (
    <Popover
      label={t.action.create}
      disabled={live}
      ownScroll
      trigger={<IconButton icon="plus" label={t.action.create} />}
    >
      {(close) => (
        <Picker
          scrollMemoryKey="entities:create"
          items={createItems}
          placeholder={t.action.create}
          empty={t.entities.noMatch}
          onPick={(id) => {
            close();
            void createEntities(editor, [entityOf(id)]);
          }}
        />
      )}
    </Popover>
  );
}

function CreateSubmenu({
  target,
  onClose,
}: {
  readonly target: CreateTargetState | null;
  onClose(): void;
}) {
  const editor = useEditor();
  if (!target) return null;
  const { blank, presets, prefabs } = buildCreateEntityEntries(editor, target.place);
  return (
    <MenuAt at={target.screen} onClose={onClose}>
      <MenuItems items={[blank]} />
      {presets.length > 0 && (
        <>
          <MenuSeparator />
          <MenuItems items={presets} />
        </>
      )}
      {prefabs.length > 0 && (
        <>
          <MenuSeparator />
          <MenuItems items={prefabs} />
        </>
      )}
    </MenuAt>
  );
}

/** Renames one or moves several; every refusal has been shown to the user by the time this resolves. */
async function rename(editor: EditorService, file: string, row: EntityRow, to: string) {
  if (to === row.name || to === "") return;
  if (!(await editor.run("entity.rename", { file, entity: row.ownId, to }))) return;
  const prefix = row.ownId.slice(0, row.ownId.lastIndexOf("/") + 1);
  // The root of an instance keeps its last part: `slime-a/body` becomes `slime-b/body`.
  editor.select([prefix + to + row.id.slice(row.ownId.length)]);
}

function RenameBox({ row, onDone }: { readonly row: EntityRow; onDone(to: string): void }) {
  const open = useDocument();
  const controller = useRef<InlineRenameController | null>(null);
  const prefix = row.ownId.slice(0, row.ownId.lastIndexOf("/") + 1);
  // Said at the field while typing, before the session would refuse it: another entity of this scene has the name.
  const isTaken = (name: string) =>
    name !== row.name && open.kind === "ok" && open.resolved.entities.has(prefix + name);
  const form = useForm({
    defaultValues: { name: row.name },
    validators: { onChange: entityRenameSchema },
    onSubmit: ({ value }) => {
      controller.current?.onSubmitValue(value.name);
    },
  });
  controller.current ??= createInlineRename({
    initial: row.name,
    onDone,
    submit: () => form.handleSubmit(),
  });
  const renameCtrl = controller.current;
  return (
    <form.Field
      name="name"
      validators={{ onChange: ({ value }) => (isTaken(value) ? t.error.ID_TAKEN : undefined) }}
    >
      {(field) => {
        const error = issueText(field.state.meta.errors);
        return (
          <Tooltip text={error ?? ""} open={error !== null} error>
            <TextInput
              autoFocus
              style={styles.rename}
              label={t.action.rename}
              value={field.state.value}
              invalid={error !== null}
              onFocus={(event) => event.currentTarget.select()}
              onChange={field.handleChange}
              onBlur={() => {
                field.handleBlur();
                renameCtrl.onBlur(error !== null);
              }}
              onKeyDown={(event) => renameCtrl.onKeyDown(event)}
            />
          </Tooltip>
        );
      }}
    </form.Field>
  );
}

function HierarchyMenuItems({
  contextRowId,
  screenAt,
  anyFolded,
  onToggleAllFolds,
  onOpenCreate,
}: {
  readonly contextRowId: string | null;
  readonly screenAt: { readonly x: number; readonly y: number };
  readonly anyFolded: boolean;
  onToggleAllFolds(): void;
  onOpenCreate(target: CreateTargetState): void;
}) {
  const editor = useEditor();
  const open = useDocument();
  const selection = useUi((state) => state.selection);
  const actions = useExtensions((state) => state.actions);
  useStore(entityViewFlags, (s) => s.byFile);

  if (open.kind !== "ok") return null;
  const { file, resolved, live } = open;

  const actionEntry = (
    id: string,
    options?: string | { readonly title?: string; readonly allowBlocked?: string },
  ): MenuEntry | null => {
    const action = actions.find((a) => a.id === id);
    if (!action) return null;
    const blockedReason = editor.blocked(action);
    const titleOverride = typeof options === "string" ? options : options?.title;
    const allowBlocked = typeof options === "string" ? undefined : options?.allowBlocked;
    const showDisabled =
      blockedReason !== null && allowBlocked !== undefined && blockedReason === allowBlocked;
    if (blockedReason !== null && !showDisabled) return null;
    const icon = typeof action.icon === "string" ? action.icon : undefined;
    return {
      id: action.id,
      title: titleOverride ?? actionTitle(action),
      ...(icon !== undefined ? { icon } : {}),
      ...(action.shortcut !== undefined ? { hint: shortcutLabel(action.shortcut) } : {}),
      ...(showDisabled ? { disabled: true } : {}),
      run: () => editor.perform(action),
    };
  };

  if (contextRowId === null) {
    const createGroup: MenuEntry[] = [
      {
        id: "hierarchy.create",
        title: panelsUxText.hierarchy.createEntity,
        icon: "plus",
        disabled: live,
        run: () => onOpenCreate({ screen: screenAt, place: {} }),
      },
      ...(!live
        ? [
            {
              id: "hierarchy.paste",
              title: t.action.paste,
              icon: "paste" as const,
              hint: shortcutLabel("Mod+V"),
              run: () => {
                void editor.attempt(
                  (async () => {
                    const clipboard = parseEntityClipboard(await navigator.clipboard.readText());
                    const parent = resolved.root;
                    await editor.run("entity.paste", {
                      file,
                      clipboard,
                      ...(parent !== null && { parent }),
                    });
                  })(),
                );
              },
            },
          ]
        : []),
    ];
    const viewGroup: MenuEntry[] = [
      ...(actionEntry("selectAll") ? [actionEntry("selectAll")!] : []),
      {
        id: "hierarchy.toggleFolds",
        title: anyFolded ? panelsUxText.hierarchy.expandAll : panelsUxText.hierarchy.collapseAll,
        icon: anyFolded ? EXPAND_ALL_ICON : COLLAPSE_ALL_ICON,
        run: onToggleAllFolds,
      },
    ];
    return (
      <>
        <MenuItems items={createGroup} />
        <MenuSeparator />
        <MenuItems items={viewGroup} />
      </>
    );
  }

  const activeIds = selection.length > 0 ? selection : [contextRowId];
  const singleId = activeIds.length === 1 ? activeIds[0] : undefined;
  const singleOwnId =
    singleId !== undefined ? (resolved.entities.has(singleId) ? singleId : null) : null;
  const createParent =
    singleOwnId !== null && !live
      ? resolved.entities.get(singleOwnId)
        ? singleOwnId
        : null
      : null;

  const createGroup: MenuEntry[] =
    createParent !== null
      ? [
          {
            id: "hierarchy.createChild",
            title: panelsUxText.hierarchy.createChild,
            icon: "plus",
            run: () => onOpenCreate({ screen: screenAt, place: { parent: createParent } }),
          },
        ]
      : [];

  const editGroup = [
    actionEntry("rename"),
    actionEntry("duplicate"),
    actionEntry("cut"),
    actionEntry("copy"),
    actionEntry("paste"),
    actionEntry("delete"),
  ].filter((entry): entry is MenuEntry => entry !== null);

  const prefabActions = [
    actionEntry("openPrefab"),
    actionEntry("prefab.revealAsset"),
    actionEntry("prefab.applyAll", { allowBlocked: t.blocked.tool }),
    actionEntry("prefab.revertAll", { allowBlocked: t.blocked.tool }),
    actionEntry("makeLocal"),
  ].filter((entry): entry is MenuEntry => entry !== null);
  const extract = prefabActions.length === 0 ? actionEntry("extract") : null;
  const prefabGroup = extract ? [extract] : prefabActions;

  const allHidden = activeIds.every((id) => isEntityHiddenDirect(file, id));
  const allLocked = activeIds.every((id) => isEntityLockedDirect(file, id));
  const group = !live && singleId ? visibilityGroupOf(resolved, singleId) : undefined;
  const solo = flagsForFile(file).solo;
  const viewGroup: MenuEntry[] = [
    ...(actionEntry("viewport.frame", t.viewport.frame)
      ? [actionEntry("viewport.frame", t.viewport.frame)!]
      : []),
    ...(group && singleId
      ? [
          {
            id: "hierarchy.soloGroup",
            title:
              solo?.kind === "group" && solo.target === group
                ? panelsUxText.hierarchy.exitSolo
                : panelsUxText.hierarchy.soloGroup,
            icon: "visibility" as const,
            run: () => soloEntityVisibility(file, resolved, singleId, "group"),
          },
        ]
      : []),
    {
      id: "hierarchy.toggleHidden",
      title: allHidden ? panelsUxText.hierarchy.showEntity : "Hide Entity",
      icon: allHidden ? "visibility" : EYE_OFF_ICON,
      run: () => setEntityHidden(file, activeIds, !allHidden),
    },
    {
      id: "hierarchy.toggleLocked",
      title: allLocked ? panelsUxText.hierarchy.unlockEntity : "Lock Entity",
      icon: "lock",
      run: () => setEntityLocked(file, activeIds, !allLocked),
    },
    ...(actionEntry("entity.viewSource") ? [actionEntry("entity.viewSource")!] : []),
  ];

  return (
    <>
      {createGroup.length > 0 && (
        <>
          <MenuItems items={createGroup} />
          <MenuSeparator />
        </>
      )}
      {editGroup.length > 0 && <MenuItems items={editGroup} />}
      {prefabGroup.length > 0 && (
        <>
          <MenuSeparator />
          <MenuItems items={prefabGroup} />
        </>
      )}
      {viewGroup.length > 0 && (
        <>
          <MenuSeparator />
          <MenuItems items={viewGroup} />
        </>
      )}
    </>
  );
}

export function EntitiesPanel() {
  const editor = useEditor();
  const open = useDocument();
  const selection = useUi((state) => state.selection);
  const [text, setText] = useState("");
  const [debouncedText, debouncer] = useDebouncedValue(text, { wait: 100 });
  const instantTextRef = useRef<string | null>(null);
  const filterText = text === "" || text === instantTextRef.current ? text : debouncedText;
  const applyFilterText = (next: string) => {
    instantTextRef.current = next;
    debouncer.cancel();
    setText(next);
  };
  /** What the user folded, or unfolded. */
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
  const renaming = useUi((state) => state.renaming);
  const setRenaming = (id: string | null) => editor.ui.set({ renaming: id });
  const [dropState, setDropState] = useState<{
    readonly rowId: string | null;
  } | null>(null);
  const [isDraggingEntities, setDraggingEntities] = useState(false);
  const [rowHeight, setRowHeight] = useState(26);
  const [screenAt, setScreenAt] = useState({ x: 0, y: 0 });
  const [contextRowId, setContextRowId] = useState<string | null>(null);
  const [createTarget, setCreateTarget] = useState<CreateTargetState | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const listRef = useScrollFade(list, "y");
  const firstRow = useRef<HTMLDivElement>(null);
  /** Where a Shift selection starts. */
  const anchor = useRef<string | null>(null);
  /** Active focus row id during keyboard / Shift-arrow navigation. */
  const cursor = useRef<string | null>(null);
  const prevFileRef = useRef<string | null>(null);
  const treeSelectionRef = useRef<readonly string[]>(selection);

  const dragOriginId = editorDragId(editor);
  const activeFile = open.kind === "ok" ? open.file : null;
  const flagsByFile = useStore(entityViewFlags, (s) => s.byFile);
  const fileFlags = activeFile ? flagsByFile[activeFile] : undefined;
  const solo = open.kind === "ok" && !open.live ? fileFlags?.solo : null;
  const hiddenCount = fileFlags?.hidden.size ?? 0;
  const lockedCount = fileFlags?.locked.size ?? 0;

  // Clear local tree fold state and keyboard cursor/anchor when leaving or switching scenes.
  useEffect(() => {
    const prev = prevFileRef.current;
    if (prev !== activeFile) {
      prevFileRef.current = activeFile;
      setFolds(new Map());
      anchor.current = selection[0] ?? selection.at(-1) ?? null;
      cursor.current = selection.at(-1) ?? null;
    }
  }, [activeFile]);

  const sameSelection = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((id, index) => id === b[index]);

  // Keep cursor/anchor synchronized when selection changes outside the Hierarchy tree (e.g. viewport click).
  const syncExternalSelection = (currentSelection: readonly string[]) => {
    if (sameSelection(currentSelection, treeSelectionRef.current)) return;
    treeSelectionRef.current = [...currentSelection];
    const head = currentSelection.at(-1) ?? null;
    cursor.current = head;
    anchor.current = currentSelection[0] ?? head;
  };
  syncExternalSelection(selection);

  const selectFromTree = (next: readonly string[]) => {
    treeSelectionRef.current = [...next];
    editor.select(next);
  };

  const parsed = useMemo(
    () => parseEntitySearch(filterText, editor.registry),
    [filterText, editor.registry],
  );
  const { query, error } = parsed;
  const errorText = queryErrorSlice(parsed);

  const isSearch = filterText.trim() !== "";
  const isFolded = (id: string) =>
    folds.get(id) ?? (!isSearch && open.kind === "ok" && startsFolded(open.resolved, id));
  const rows = useMemo(() => {
    if (open.kind !== "ok") return [];
    const { entities } = open.resolved;
    const matches = (id: string) => {
      const entity = entities.get(id);
      return entity !== undefined && query(entity);
    };
    return entityRows(open.source, open.resolved, matches, isFolded);
  }, [open, query, isSearch, folds]);

  const anyFolded = useMemo(() => {
    if (open.kind !== "ok") return false;
    const parents = new Set<string>();
    for (const entity of open.resolved.entities.values()) {
      if (entity.parent !== null) parents.add(entity.parent);
    }
    return [...parents].some((id) => isFolded(id));
  }, [open, folds, isSearch]);

  const registeredTypes = useMemo(() => [...editor.registry.list()], [editor.registry]);
  const availableComponentNames = useMemo(
    () => new Set(registeredTypes.map((type) => type.name)),
    [registeredTypes],
  );
  const activeFilters = useMemo(
    () => activeComponentFilters(text, availableComponentNames),
    [text, availableComponentNames],
  );
  const activeFilterSet = useMemo(() => new Set(activeFilters), [activeFilters]);
  const chipTypes = useMemo(() => {
    if (open.kind !== "ok") return [];
    const used = new Set<string>();
    for (const entity of open.resolved.entities.values()) {
      for (const name of Object.keys(entity.components)) used.add(name);
    }
    return registeredTypes
      .filter((type) => used.has(type.name) || activeFilterSet.has(type.name))
      .sort((a, b) => Number(b.name === "Transform2D") - Number(a.name === "Transform2D"));
  }, [open, registeredTypes, activeFilterSet]);

  const icons = useExtensions((state) => state.icons);
  const iconFor = ({ id, hasChildren, isInstance }: EntityRow): IconSource => {
    const components = (open.kind === "ok" && open.resolved.entities.get(id)?.components) || {};
    const icon = iconOf(icons, components, hasChildren);
    return isInstance && (icon === "group" || icon === "place") ? "prefab" : icon;
  };

  const last = selection.at(-1);
  const only = selection.length === 1 ? last : undefined;
  // What was selected elsewhere, e.g. a part on the canvas, is not left inside of something folded.
  useEffect(() => {
    if (only === undefined || open.kind !== "ok") return;
    const above: string[] = [];
    let at = open.resolved.entities.get(only)?.parent ?? null;
    while (at !== null) {
      if (isFolded(at)) above.push(at);
      at = open.resolved.entities.get(at)?.parent ?? null;
    }
    if (above.length > 0) setFolds(new Map([...folds, ...above.map((id) => [id, false] as const)]));
  }, [only]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => list.current,
    estimateSize: () => rowHeight,
    getItemKey: (index) => rows[index]?.id ?? index,
    overscan: 8,
  });
  useLayoutEffect(() => {
    virtualizer.measure();
  }, [virtualizer, rowHeight]);

  const focusId = cursor.current ?? last;
  const lastAt = rows.findIndex((row) => row.id === focusId);
  const isListed = lastAt >= 0;
  useEffect(() => {
    if (!isListed) return;
    virtualizer.scrollToIndex(lastAt, { align: "auto" });
    // Not for every change of the rows: a running game makes new ones all the time, while somebody scrolls.
  }, [focusId, isListed, rowHeight, virtualizer]);
  const isOpen = open.kind === "ok";
  useEffect(() => {
    const row = firstRow.current;
    if (!row) return;
    const sync = () => {
      const next = row.offsetHeight || 26;
      setRowHeight((prev) => (prev === next ? prev : next));
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(row);
    return () => observer.disconnect();
  }, [isOpen]);

  if (open.kind !== "ok") return <Empty>{t.app.chooseDocument}</Empty>;
  const { file, live } = open;

  const click = (event: MouseEvent, id: string) => {
    if (event.shiftKey) {
      cursor.current = id;
      return selectFromTree(rangeBetween(rows, anchor.current ?? last ?? null, id));
    }
    anchor.current = id;
    cursor.current = id;
    if (!event.metaKey && !event.ctrlKey) return selectFromTree([id]);
    return selectFromTree(
      selection.includes(id) ? selection.filter((other) => other !== id) : [...selection, id],
    );
  };
  const toggle = (id: string, recursive = false) => {
    const nextCollapsed = !isFolded(id);
    setFolds(
      recursive
        ? toggleSubtreeFolds(open.resolved, folds, id, nextCollapsed)
        : new Map(folds).set(id, nextCollapsed),
    );
  };
  const toggleAllFolds = () => {
    setFolds(setAllFolds(open.resolved, !anyFolded));
  };
  const keyDown = (event: KeyboardEvent) => {
    if (isComposing(event) || event.metaKey || event.ctrlKey || event.altKey) return;
    const liveSelection = editor.ui.state.selection;
    syncExternalSelection(liveSelection);
    const liveLast = liveSelection.at(-1);
    const rawCursor = cursor.current ?? liveLast ?? null;
    const activeId = visibleRowIdFor(rows, open.resolved, rawCursor);
    const activeAnchor = visibleRowIdFor(rows, open.resolved, anchor.current);
    const at = rows.findIndex((row) => row.id === activeId);
    const row = rows[at];
    const go = (to: EntityRow | undefined) => {
      if (!to) return;
      anchor.current = to.id;
      cursor.current = to.id;
      selectFromTree([to.id]);
    };
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const dir = event.key === "ArrowDown" ? "down" : "up";
      if (event.shiftKey) {
        const next = stepShiftSelection(
          rows,
          { selection: liveSelection, anchor: activeAnchor, cursor: activeId },
          dir,
        );
        if (next) {
          anchor.current = next.anchor;
          cursor.current = next.cursor;
          selectFromTree(next.selection);
        }
      } else {
        go(
          dir === "down" ? (rows[at + 1] ?? row ?? rows[0]) : (rows[at - 1] ?? row ?? rows.at(-1)),
        );
      }
    } else if (event.key === "ArrowLeft" && row) {
      if (row.hasChildren && !isFolded(row.id)) toggle(row.id);
      else go(rows.slice(0, at).findLast((other) => other.depth < row.depth));
    } else if (event.key === "ArrowRight" && row?.hasChildren) {
      if (isFolded(row.id)) toggle(row.id);
      else go(rows[at + 1]);
    } else if (event.key === "Enter" && row && !row.inherited && !live) {
      setRenaming(row.id);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  /** From the search into what it has found. */
  const searchKey = (event: KeyboardEvent) => {
    if (isComposing(event)) return;
    if (event.key === "Escape") {
      applyFilterText("");
      return;
    }
    if (event.key !== "Enter" && event.key !== "ArrowDown") return;
    debouncer.flush();
    const to = entitySearchTarget(open.source, open.resolved, editor.registry, text, folds, last);
    if (!to) return;
    event.preventDefault();
    event.stopPropagation();
    anchor.current = to.id;
    cursor.current = to.id;
    treeSelectionRef.current = [to.id];
    editor.goTo(editor.ui.state.file ?? file, [to.id]);
    if (event.key === "ArrowDown") list.current?.focus();
    else if (!live) editor.view.state.current?.frameSelection();
  };

  const accepts = (files: readonly string[]) => canPlace(editor, files);
  const dragOrigin = { editorId: dragOriginId, file };

  const dropOn = (event: DragEvent, targetParent: string | null) => {
    const place = targetParent === null ? {} : { parent: targetParent };
    const isFiles = takeFiles(event, accepts, (files) => void placeFiles(editor, files, place));
    if (isFiles) {
      setDropState(null);
      return;
    }
    const ids = readEntityDrag(event, dragOrigin);
    if (!ids) {
      setDropState(null);
      setDraggingEntities(false);
      clearEntityDrag();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setDropState(null);
    setDraggingEntities(false);
    clearEntityDrag();
    const plan = planHierarchyReparent(open.source, open.resolved, ids, targetParent);
    if (!plan) return;
    // It stays where it is in the world. With Alt it keeps its local transform and may jump.
    const keepGlobal = !event.altKey;
    const commands = plan.entityIds.map((entity) => ({
      name: "entity.reparent",
      input: { file, entity, parent: plan.parent, keepGlobal },
    }));
    if (commands.length > 0) void editor.runAll("entity.reparent", commands);
  };

  const dragOverRow = (event: DragEvent, row: EntityRow) => {
    if (areFilesOver(event, accepts)) {
      setDropState({ rowId: row.id });
      return;
    }
    const ids = readEntityDrag(event, dragOrigin);
    if (!ids) return;
    const plan = planHierarchyReparent(open.source, open.resolved, ids, row.ownId);
    if (!plan) {
      event.stopPropagation();
      event.dataTransfer.dropEffect = "none";
      if (dropState !== null) setDropState(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    setDropState({ rowId: row.id });
  };

  const dragOverRoot = (event: DragEvent) => {
    if (areFilesOver(event, accepts)) {
      setDropState({ rowId: null });
      return;
    }
    const ids = readEntityDrag(event, dragOrigin);
    if (!ids) return;
    const plan = planHierarchyReparent(open.source, open.resolved, ids, open.resolved.root);
    if (!plan) {
      event.stopPropagation();
      event.dataTransfer.dropEffect = "none";
      if (dropState !== null) setDropState(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    setDropState({ rowId: null });
  };

  const tree = (
    <div
      role="presentation"
      {...stylex.props(styles.rows)}
      style={{ height: virtualizer.getTotalSize() }}
    >
      {virtualizer.getVirtualItems().map((virtualRow) => {
        const row = rows[virtualRow.index];
        if (!row) return null;
        const hiddenDirect = isEntityHiddenDirect(file, row.id);
        const hidden = isEntityHidden(file, open.resolved, row.id, open.live);
        const lockedDirect = isEntityLockedDirect(file, row.id);
        const locked = isEntityLocked(file, open.resolved, row.id);
        const isRowDrop = dropState?.rowId === row.id;
        const hasInstanceOverrides =
          row.isInstance &&
          collectEntityOverrides(open.source, open.resolved, row.id).totalCount > 0;
        return (
          <div
            key={virtualRow.key}
            role="treeitem"
            aria-level={row.depth + 1}
            aria-selected={selection.includes(row.id)}
            aria-expanded={row.hasChildren ? !isFolded(row.id) : undefined}
            data-entity-id={row.id}
            data-hidden={hidden || undefined}
            data-locked={locked || undefined}
            data-drop-inside={isRowDrop || undefined}
            {...stylex.props(
              stylex.defaultMarker(),
              styles.row,
              (row.isContext || row.inherited) && shared.muted,
              hidden && styles.rowHidden,
              selection.includes(row.id) && styles.selected,
              isRowDrop && styles.dropInside,
            )}
            style={{
              transform: `translateY(${virtualRow.start}px)`,
              paddingLeft: row.depth * 14,
            }}
            draggable={!row.inherited && !live && renaming === null}
            onDragStart={(event) => {
              const rawMoved = selection.includes(row.id)
                ? rows.filter((r) => selection.includes(r.id) && !r.inherited).map((r) => r.ownId)
                : [row.ownId];
              const ids = commandTargets(open.resolved, rawMoved);
              setDraggingEntities(true);
              startEntityDrag(event, { editorId: dragOriginId, file, entityIds: ids });
            }}
            onDragEnd={() => {
              clearEntityDrag();
              setDraggingEntities(false);
              setDropState(null);
            }}
            onDragOver={(event) => dragOverRow(event, row)}
            onDrop={(event) => dropOn(event, row.ownId)}
            onClick={(event) => click(event, row.id)}
            onContextMenu={(event) => {
              setScreenAt({ x: event.clientX, y: event.clientY });
              setContextRowId(row.id);
              if (!selection.includes(row.id)) {
                anchor.current = row.id;
                cursor.current = row.id;
                selectFromTree([row.id]);
              }
            }}
            onDoubleClick={() => {
              if (renaming === row.id) return;
              anchor.current = row.id;
              cursor.current = row.id;
              selectFromTree([row.id]);
              editor.view.state.current?.frameSelection();
            }}
          >
            <span
              {...stylex.props(styles.twist, !row.hasChildren && styles.leaf)}
              onClick={(event) => {
                event.stopPropagation();
                if (row.hasChildren) toggle(row.id, event.altKey);
              }}
            >
              <Icon
                name="chevron"
                size={12}
                style={[styles.arrow, !isFolded(row.id) && styles.open]}
              />
            </span>
            <Icon
              name={iconFor(row)}
              size={14}
              style={row.isInstance ? styles.prefab : shared.muted}
            />
            {renaming === row.id ? (
              <RenameBox
                row={row}
                onDone={(to) => {
                  setRenaming(null);
                  list.current?.focus();
                  void rename(editor, file, row, to);
                }}
              />
            ) : (
              <span {...stylex.props(shared.grow, shared.ellipsis)}>{row.name}</span>
            )}
            {hasInstanceOverrides && (
              <span
                data-prefab-override-dot=""
                aria-label={panelsUxText.hierarchy.hasOverrides}
                title={panelsUxText.hierarchy.hasOverrides}
                {...stylex.props(styles.overrideDot)}
              />
            )}
            <span
              {...stylex.props(
                styles.rowActions,
                !hidden && !locked && styles.rowActionsIdleHidden,
              )}
              onClick={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              {row.isInstance && (
                <IconButton
                  small
                  icon="open"
                  label={t.action.openPrefab}
                  style={styles.hoverReveal}
                  onClick={() => openPrefab(editor, open.source, row.id)}
                />
              )}
              <IconButton
                small
                icon={hiddenDirect ? EYE_OFF_ICON : "visibility"}
                label={
                  hiddenDirect
                    ? panelsUxText.hierarchy.showEntity
                    : panelsUxText.hierarchy.hideEntity
                }
                pressed={hiddenDirect}
                style={hiddenDirect ? styles.activeToggle : styles.hoverReveal}
                onClick={(event) => {
                  event.stopPropagation();
                  if (event.altKey) soloEntityVisibility(file, open.resolved, row.id);
                  else toggleEntityHidden(file, row.id);
                }}
              />
              <IconButton
                small
                icon="lock"
                label={
                  lockedDirect
                    ? panelsUxText.hierarchy.unlockEntity
                    : panelsUxText.hierarchy.lockEntity
                }
                pressed={lockedDirect}
                style={locked ? styles.activeToggle : styles.hoverReveal}
                onClick={(event) => {
                  event.stopPropagation();
                  toggleEntityLocked(file, row.id);
                }}
              />
            </span>
          </div>
        );
      })}
    </div>
  );

  return (
    <div {...stylex.props(styles.panel)}>
      <div {...stylex.props(shared.panelBar)}>
        <SearchInput
          id="entity-search"
          label={t.action.find}
          placeholder={t.entities.search}
          clearLabel={t.app.clearSearch}
          invalid={error !== null}
          value={text}
          onChange={(next) => {
            instantTextRef.current = null;
            setText(next);
          }}
          onKeyDown={searchKey}
        />
        <Popover
          label="Filter by component"
          disabled={chipTypes.length === 0}
          trigger={
            <Button
              look="quiet"
              icon={FILTER_ICON}
              pressed={activeFilters.length > 0}
              aria-label={
                activeFilters.length > 0
                  ? `Filter by component (${activeFilters.length})`
                  : "Filter by component"
              }
              title="Filter by component"
              data-component-filter-trigger=""
              style={[styles.filterTrigger, activeFilters.length === 0 && styles.filterTriggerIdle]}
            >
              {activeFilters.length > 0 ? (
                <span data-component-filter-count="">{activeFilters.length}</span>
              ) : null}
            </Button>
          }
        >
          {(close) => (
            <div data-component-filter-popover="" {...stylex.props(styles.filterPopover)}>
              <div {...stylex.props(styles.filterPopoverList)}>
                {chipTypes.map((type) => {
                  const active = activeFilterSet.has(type.name);
                  return (
                    <Button
                      key={type.name}
                      look="quiet"
                      pressed={active}
                      data-component-chip={type.name}
                      title={type.title.en || type.name}
                      style={styles.filterOption}
                      onClick={() => applyFilterText(toggleComponentFilter(text, type.name))}
                    >
                      <span {...stylex.props(styles.filterOptionLabel)}>{type.name}</span>
                      {active && <Icon name="check" size={12} />}
                    </Button>
                  );
                })}
              </div>
              {activeFilters.length > 0 && (
                <div {...stylex.props(styles.filterPopoverFooter)}>
                  <Button
                    look="quiet"
                    data-component-chip-clear=""
                    aria-label="Clear component filters"
                    style={styles.filterPillClear}
                    onClick={() => {
                      applyFilterText(clearComponentFilters(text, availableComponentNames));
                      close();
                    }}
                  >
                    Clear
                  </Button>
                </div>
              )}
            </div>
          )}
        </Popover>
        <IconButton
          small
          icon={anyFolded ? EXPAND_ALL_ICON : COLLAPSE_ALL_ICON}
          label={anyFolded ? panelsUxText.hierarchy.expandAll : panelsUxText.hierarchy.collapseAll}
          onClick={toggleAllFolds}
        />
        <CreateMenu />
      </div>
      {activeFilters.length > 0 && (
        <div data-entity-component-filter-summary="" {...stylex.props(styles.filterPill)}>
          <span {...stylex.props(styles.filterPillText, shared.ellipsis)}>
            {activeFilters.join(", ")}
          </span>
          <Button
            look="quiet"
            data-component-chip-clear=""
            aria-label="Clear component filters"
            style={styles.filterPillClear}
            onClick={() => applyFilterText(clearComponentFilters(text, availableComponentNames))}
          >
            Clear
          </Button>
        </div>
      )}
      {solo?.kind === "group" ? (
        <div data-entity-filter-pill="" {...stylex.props(styles.filterPill, styles.groupPill)}>
          <span title={solo.target} {...stylex.props(styles.filterOptionLabel)}>
            {panelsUxText.hierarchy.groupSolo} · {solo.target}
          </span>
          <Button look="quiet" style={styles.filterPillClear} onClick={() => leaveSolo(file)}>
            {panelsUxText.hierarchy.exitSolo}
          </Button>
        </div>
      ) : (
        (hiddenCount > 0 || lockedCount > 0) && (
          <div data-entity-filter-pill="" {...stylex.props(styles.filterPill)}>
            <span {...stylex.props(styles.filterPillText)}>
              {hiddenCount > 0 && <span>{panelsUxText.hierarchy.hiddenCount(hiddenCount)}</span>}
              {hiddenCount > 0 && lockedCount > 0 && <span aria-hidden>·</span>}
              {lockedCount > 0 && <span>{panelsUxText.hierarchy.lockedCount(lockedCount)}</span>}
            </span>
            <Button
              look="quiet"
              style={styles.filterPillClear}
              onClick={() => clearEntityFlags(file, "all")}
            >
              {panelsUxText.hierarchy.clearAllFilters}
            </Button>
          </div>
        )
      )}
      {error && (
        <p {...stylex.props(styles.queryError)} role="status">
          {t.query[error.code]}
          {errorText !== null && <code {...stylex.props(shared.code)}>{errorText}</code>}
        </p>
      )}
      <div
        ref={listRef}
        {...stylex.props(
          styles.tree,
          shared.focus,
          dropState !== null && dropState.rowId === null && styles.dropRoot,
        )}
        role="tree"
        aria-label={t.entities.title}
        aria-multiselectable
        tabIndex={0}
        onKeyDown={keyDown}
        onClick={(event) => event.target === event.currentTarget && selectFromTree([])}
        onDragOver={dragOverRoot}
        onDragLeave={({ currentTarget, relatedTarget }) => {
          if (!currentTarget.contains(relatedTarget as Node | null)) setDropState(null);
        }}
        onDrop={(event) => dropOn(event, open.resolved.root)}
      >
        {rows.length === 0 && (
          <Empty>{text.trim() === "" ? t.entities.empty : t.entities.noMatch}</Empty>
        )}
        <ContextMenu
          trigger={
            <div
              style={{ minHeight: "100%" }}
              // The menu's trigger stops the event, so the empty space is told apart from rows here.
              onContextMenu={(event) => {
                setScreenAt({ x: event.clientX, y: event.clientY });
                const hitRow = (event.target as Element | null)?.closest('[role="treeitem"]');
                if (!hitRow) setContextRowId(null);
              }}
            >
              {tree}
              {isDraggingEntities && (
                <div {...stylex.props(styles.rootDropHint)}>{t.entities.dropAtRoot}</div>
              )}
            </div>
          }
        >
          <HierarchyMenuItems
            contextRowId={contextRowId}
            screenAt={screenAt}
            anyFolded={anyFolded}
            onToggleAllFolds={toggleAllFolds}
            onOpenCreate={setCreateTarget}
          />
        </ContextMenu>
        {/* Says how high a row is now. */}
        <div ref={firstRow} {...stylex.props(styles.row, styles.leaf)} />
      </div>
      <CreateSubmenu target={createTarget} onClose={() => setCreateTarget(null)} />
    </div>
  );
}
