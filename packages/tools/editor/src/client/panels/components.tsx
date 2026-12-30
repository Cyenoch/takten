import { utf8ByteLength } from "@takten/ecs";
import {
  appendColliderVertex,
  colliderShapeFields,
  colliderVertices,
} from "@takten/physics2d/authoring";
import {
  fieldApplies,
  fieldWriteError,
  jsonEqual,
  own,
  type ComponentMap,
  type ComponentType,
  type FieldType,
  type JsonValue,
  type ResolvedEntity,
} from "@takten/scene";
import { assetIssueFor, isFileKind, locate, type CommandCall } from "@takten/commands";
import * as stylex from "@stylexjs/stylex";
import { useForm } from "@tanstack/react-form";
import { useDebouncedValue } from "@tanstack/react-pacer";
import {
  Fragment,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  Button,
  ContextMenu,
  createInlineRename,
  FieldDot,
  FieldLabel,
  FieldList,
  FieldNote,
  FieldRow,
  Icon,
  IconButton,
  issueText,
  Menu,
  MenuItems,
  MenuSeparator,
  PanelToolbar,
  Picker,
  Popover,
  RowButton,
  SearchInput,
  Section,
  shared,
  Subsection,
  TextInput,
  type InlineRenameController,
  type MenuEntry,
} from "../../ui";
import { color, font, size, space } from "../../ui/tokens.stylex";
import { assetNames, isPictureFieldType } from "../assets/kinds";
import { formatFieldHover, openCodeLocation, useComponentCodeInfo } from "../codeIntel";
import { showComponentUsages } from "../codeUsages";
import { countedLength } from "../componentFields";
import { groupedComponents } from "../componentGroups";
import type { OpenDocument, Problem } from "../editor";
import { PluginErrorBoundary } from "../errorBoundary";
import {
  applyAllOverrides,
  collectEntityOverrides,
  openPrefab,
  revertAllOverrides,
  type EntityOverrideChange,
} from "../entityActions";
import { fieldLines, partOf, type FieldLine } from "../fieldLines";
import { fieldNote } from "../fieldNotes";
import { ChoiceField, Field, FieldPair, type FieldBinding } from "../fields";
import { entityRenameSchema } from "../forms";
import { useEditor, useExtensions, useSession, useUi } from "../hooks";
import { issueReason, problemPlace } from "../issues";
import { t, titleText } from "../messages";
import { panelsUxText } from "../messages/panelsUx";
import { changedFields } from "../play/live";
import { useStore } from "../store";
import { modelChoices } from "../viewport/modelChoices";
import type { SpatialView } from "../viewport/spatialView";
import { entityName, instanceRoots, ownChanges } from "../tree";
import { UserError } from "../userError";
import { fieldValue, valueText } from "../values";
import { problemsIn } from "./problems";

type ModelSelectorProps = { target: Target; name: string; field: FieldBinding; type: FieldType };
function ModelSelector(props: ModelSelectorProps) {
  const editor = useEditor();
  const spatial = useStore(editor.view, (state) => state.current?.spatial);
  return spatial ? (
    <ModelChoices {...props} spatial={spatial} />
  ) : (
    <Field field={props.field} type={props.type} />
  );
}

function ModelChoices({
  target,
  name,
  field,
  type,
  spatial,
}: ModelSelectorProps & { spatial: SpatialView }) {
  const { descriptor, id } = useStore(spatial.model, (s) => s);
  const scene = String(target.components.Model3D?.scene ?? "");
  const blend = target.components.Surface3D?.alphaMode === "blend";
  const choices = useMemo(
    () => descriptor && modelChoices(descriptor, scene, blend),
    [descriptor, scene, blend],
  );
  if (!descriptor || !choices || id !== target.id) return <Field field={field} type={type} />;
  const items =
    name === "scene"
      ? descriptor.scenes
      : name === "slot"
        ? choices.materials
        : choices.clips.map((clip) => clip.name);
  const none = name === "scene" ? "Default (" + descriptor.defaultScene + ")" : "None";
  return (
    <>
      <FieldLabel hint={field.hint} changed={field.changed}>
        {field.label}
      </FieldLabel>
      <ChoiceField
        items={items}
        field={field}
        {...(name !== "slot" && { none: { title: none, value: "" } })}
      />
    </>
  );
}

interface Target {
  readonly id: string;
  readonly components: ComponentMap;
  readonly inherited: ComponentMap | null;
  readonly changes: ReturnType<typeof ownChanges>;
  /** Path of the prefab it comes from, without its ending. */
  readonly prefab: string | null;
}

interface FieldClipboardPayload {
  readonly kind: "takten.field";
  readonly values: readonly JsonValue[];
}

interface ComponentClipboardPayload {
  readonly kind: "takten.component";
  readonly component: string;
  readonly fields: Readonly<Record<string, JsonValue>>;
}

async function writeSystemClipboard(
  payload: FieldClipboardPayload | ComponentClipboardPayload,
): Promise<void> {
  const write = globalThis.navigator?.clipboard?.writeText;
  if (typeof write !== "function") {
    throw new UserError(panelsUxText.inspector.clipboardUnavailable, "");
  }
  await write.call(globalThis.navigator.clipboard, JSON.stringify(payload));
}

async function readSystemClipboard(): Promise<unknown> {
  const read = globalThis.navigator?.clipboard?.readText;
  if (typeof read !== "function") {
    throw new UserError(panelsUxText.inspector.clipboardUnavailable, "");
  }
  const text = await read.call(globalThis.navigator.clipboard);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UserError(panelsUxText.inspector.invalidClipboard, "");
  }
}

function coerceFieldValue(type: FieldType, raw: unknown): JsonValue | undefined {
  switch (type.kind) {
    case "number":
      return typeof raw === "number" && Number.isFinite(raw) && raw >= type.min && raw <= type.max
        ? raw
        : undefined;
    case "integer":
      return typeof raw === "number" && Number.isInteger(raw) && raw >= type.min && raw <= type.max
        ? raw
        : undefined;
    case "boolean":
      return typeof raw === "boolean" ? raw : undefined;
    case "color":
      return typeof raw === "string" &&
        (type.alpha ? /^#[\da-fA-F]{6}(?:[\da-fA-F]{2})?$/ : /^#[\da-fA-F]{6}$/).test(raw)
        ? raw
        : undefined;
    case "enum":
      return typeof raw === "string" && Object.hasOwn(type.values, raw) ? raw : undefined;
    case "flags":
      return typeof raw === "string" ? raw : undefined;
    case "asset":
      if (typeof raw !== "string") return undefined;
      if (type.maxBytes !== undefined && utf8ByteLength(raw) > type.maxBytes) return undefined;
      return raw;
    case "entity":
      return raw === null || typeof raw === "string" ? raw : undefined;
    case "list": {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
      const out: Record<string, JsonValue> = {};
      for (const [key, item] of Object.entries(raw)) {
        const coerced = coerceFieldValue(type.item, item);
        if (coerced === undefined) return undefined;
        out[key] = coerced;
      }
      return out;
    }
  }
}

const styles = stylex.create({
  panel: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0 },
  entityBar: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.m,
    height: 34,
    paddingInline: size.inset,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  entityBarLocked: {
    backgroundColor: color.accentSoft,
  },
  prefabBar: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minHeight: 28,
    paddingInline: size.inset,
    paddingBlock: 2,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: color.rail,
    fontSize: size.small,
  },
  prefabLabel: {
    color: color.prefab,
    fontWeight: font.strong,
    minWidth: 0,
  },
  prefabBtn: {
    height: 20,
    minHeight: 20,
    paddingInline: space.s,
    fontSize: size.small,
  },
  overridesPopover: {
    display: "flex",
    flexDirection: "column",
    gap: space.s,
    width: "min(272px, calc(100vw - 16px))",
    maxHeight: 320,
    padding: space.m,
  },
  overridesList: {
    display: "flex",
    flexDirection: "column",
    gap: 2,
    overflow: "auto",
    minHeight: 0,
  },
  overrideRow: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    minWidth: 0,
  },
  overrideActions: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    gap: 2,
    opacity: {
      default: 0.72,
      [stylex.when.ancestor(":hover")]: 1,
      [stylex.when.ancestor(":focus-within")]: 1,
    },
  },
  overridesFooter: {
    display: "flex",
    justifyContent: "flex-end",
    gap: space.s,
    paddingTop: space.xs,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
  },
  emptyState: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s,
    height: "100%",
    padding: space.xl,
    textAlign: "center",
    color: color.muted,
  },
  emptyIcon: { opacity: 0.45 },
  emptyTitle: { fontWeight: font.strong, color: color.ink },
  emptyHint: { maxWidth: "24ch", fontSize: size.small, color: color.muted, lineHeight: 1.45 },
  body: {
    flex: "1 1 0",
    minHeight: 0,
    overflow: "auto",
    paddingBottom: 24,
  },
  name: {
    flexGrow: 1,
    minWidth: 0,
    fontWeight: font.strong,
    userSelect: "none",
  },
  rename: {
    flexGrow: 1,
    minWidth: 0,
    height: 22,
  },
  add: { padding: size.inset },
  wide: { width: "100%" },
  noMatch: { display: "grid", justifyItems: "start", gap: space.m, padding: size.inset },
  prefab: {
    color: { default: color.prefab, ":hover": color.prefab, "[aria-expanded=true]": color.prefab },
  },
  actionSlot: { flexShrink: 0, width: 20, height: 20 },
  fieldContextWrap: { display: "grid", minWidth: 0 },
  unsharedNotice: {
    margin: 0,
    paddingInline: size.inset,
    paddingBlock: space.s,
    fontSize: size.small,
    color: color.muted,
  },
});

/** The mark of what differs from the prefab, with the two ways to end that. */
function OverrideMenu({
  label,
  prefabs,
  canApply,
  onRevert,
  onApply,
}: {
  readonly label: string;
  /** Paths without their ending. */
  readonly prefabs: readonly string[];
  readonly canApply: boolean;
  onRevert(): void;
  onApply(): void;
}) {
  return (
    <Menu
      trigger={
        <IconButton
          small
          icon="prefab"
          label={t.components.overridden(label)}
          style={styles.prefab}
        />
      }
    >
      <MenuItems
        items={[
          { id: "revert", title: t.components.revert, icon: "reset", run: onRevert },
          ...(canApply
            ? [
                {
                  id: "apply",
                  title: t.components.apply(prefabs.join(", ")),
                  icon: "apply" as const,
                  run: onApply,
                },
              ]
            : []),
        ]}
      />
    </Menu>
  );
}

function EntityRenameInput({
  initial,
  onDone,
}: {
  readonly initial: string;
  onDone(to: string): void;
}) {
  const controller = useRef<InlineRenameController | null>(null);
  const form = useForm({
    defaultValues: { name: initial },
    validators: { onChange: entityRenameSchema },
    onSubmit: ({ value }) => {
      controller.current?.onSubmitValue(value.name);
    },
  });
  controller.current ??= createInlineRename({
    initial,
    onDone,
    submit: () => form.handleSubmit(),
  });
  const renameCtrl = controller.current;
  return (
    <form.Field name="name">
      {(field) => {
        const error = issueText(field.state.meta.errors);
        return (
          <TextInput
            autoFocus
            style={styles.rename}
            label={t.action.rename}
            value={field.state.value}
            invalid={error !== null}
            title={error ?? undefined}
            onFocus={(event) => event.currentTarget.select()}
            onChange={field.handleChange}
            onBlur={() => {
              field.handleBlur();
              renameCtrl.onBlur(error !== null);
            }}
            onKeyDown={(event) => renameCtrl.onKeyDown(event)}
          />
        );
      }}
    </form.Field>
  );
}

/** What a game computes has more digits than anybody can read, or than fit. */
const shortened = (value: JsonValue) =>
  typeof value === "number" ? Number(value.toPrecision(6)) : value;

const NO_PROBLEMS: ReadonlyMap<string, Problem> = new Map();
const NO_BY_GAME: Readonly<Record<string, JsonValue>> = {};

interface CardProps {
  readonly visual?: boolean;
  readonly type: ComponentType;
  readonly targets: readonly Target[];
  readonly file: string;
  readonly live: boolean;
  /** In lower case. Only lines with it are shown; empty shows all. */
  readonly search: string;
  /** Changes when a clip opens or closes, which adds or hides keyframe buttons. */
  readonly poseKey: string;
  /** By field. */
  readonly problems: ReadonlyMap<string, Problem>;
  /** The fields that the running game has changed, with their values at its start. */
  readonly byGame: Readonly<Record<string, JsonValue>>;
  /** Project asset paths known to exist on disk or in unsaved data. */
  readonly known: ReadonlySet<string>;
  /** Pairs whose link was switched by hand, keyed by document, sorted selection, and field. */
  readonly links: Readonly<Record<string, boolean>>;
  readonly onLinksChange: (next: Readonly<Record<string, boolean>>) => void;
  /** Remembered non-zero y/x ratios scoped by the same linkKey (`file + sortedIds + field`) -> per-target ratio. */
  readonly rememberedRatios: Map<string, Map<string, number>>;
}

function sameCard(a: CardProps, b: CardProps): boolean {
  if (
    a.type !== b.type ||
    a.file !== b.file ||
    a.live !== b.live ||
    a.search !== b.search ||
    a.poseKey !== b.poseKey ||
    a.problems !== b.problems ||
    a.byGame !== b.byGame ||
    a.known !== b.known ||
    a.links !== b.links ||
    a.targets.length !== b.targets.length
  ) {
    return false;
  }
  const { name } = a.type;
  return a.targets.every((target, i) => {
    const other = b.targets[i] as Target;
    return (
      target.id === other.id &&
      target.prefab === other.prefab &&
      target.changes === other.changes &&
      own(target.components, name) === own(other.components, name) &&
      own(target.inherited ?? undefined, name) === own(other.inherited ?? undefined, name) &&
      (!a.live || target.components === other.components)
    );
  });
}

const Card = memo(function Card({
  visual,
  type,
  targets,
  file,
  live,
  search,
  problems,
  byGame,
  known,
  links,
  onLinksChange,
  rememberedRatios,
}: CardProps) {
  const editor = useEditor();
  const codeInfo = useComponentCodeInfo(editor, type.name);
  const custom = useExtensions((state) => state.cards.get(type.name));
  const controls = useExtensions((state) => state.fieldControls);
  const fileKinds = useExtensions((state) => state.fileKinds);
  const focus = useUi((state) => state.focus);
  const folds = useUi((state) => state.folds);
  const setFold = (key: string, open: boolean) =>
    editor.ui.set({ folds: { ...editor.ui.state.folds, [key]: open } });
  const open = folds[type.name] ?? true;
  const box = useRef<HTMLElement>(null);
  const focused = focus?.component === type.name;
  /** Where it has led already. Whoever clicks there must not see it move any more. */
  const led = useRef<typeof focus>(null);
  useLayoutEffect(() => {
    if (!focused || led.current === focus) return;
    if (!open) {
      editor.ui.set({ folds: { ...editor.ui.state.folds, [type.name]: true } });
      return;
    }
    led.current = focus;
    const field = box.current?.querySelector("[data-found]");
    if (field) field.scrollIntoView({ block: "center" });
    else box.current?.scrollIntoView({ block: "nearest" });
  }, [editor, type, focused, focus, open]);

  const domain = visual ? { domain: "presentation" as const } : {};
  const on = (name: string, input: (entity: string) => object, of: readonly Target[] = targets) =>
    of.map((target) => ({ name, input: { file, ...domain, ...input(target.id) } }));
  const dispatch = (name: string, commands: readonly CommandCall[]) => {
    if (name === "override.apply") editor.fieldReview.set({ request: { commands } });
    else void editor.runAll(name, commands);
  };
  const all = (name: string, input: (entity: string) => object, of: readonly Target[] = targets) =>
    dispatch(name, on(name, input, of));
  const setAll = (values: Readonly<Record<string, JsonValue>>) =>
    on("component.set", (entity) => ({
      entity,
      component: type.name,
      fields: values,
    }));
  const collectPerTarget = <T,>(
    build: (target: Target, fields: Readonly<Record<string, JsonValue>>) => T,
    valuesFor: (target: Target) => Readonly<Record<string, JsonValue>> | null,
  ): T[] => {
    const out: T[] = [];
    for (const target of targets) {
      const fields = valuesFor(target);
      if (fields === null) return [];
      out.push(build(target, fields));
    }
    return out;
  };
  const setAllFor = (
    valuesFor: (target: Target) => Readonly<Record<string, JsonValue>> | null,
  ): CommandCall[] =>
    collectPerTarget(
      (target, fields) =>
        ({
          name: "component.set",
          input: {
            file,
            ...domain,
            entity: target.id,
            component: type.name,
            fields,
          },
        }) as CommandCall,
      valuesFor,
    );
  const edits = live ? editor.running.state.edits : null;
  const inGame = (fields: Readonly<Record<string, JsonValue>>) =>
    targets.map(({ id }) => ({ entity: id, component: type.name, fields }));
  const inGameFor = (valuesFor: (target: Target) => Readonly<Record<string, JsonValue>> | null) =>
    collectPerTarget(
      (target, fields) => ({ entity: target.id, component: type.name, fields }),
      valuesFor,
    );
  const set = (values: Readonly<Record<string, JsonValue>>) => {
    if (edits) edits.set(inGame(values));
    else void editor.runAll("component.set", setAll(values));
  };
  const typeOf = (field: string) => type.fields.get(field) as FieldType;
  const valueOf = (target: Target, field: string) =>
    fieldValue(type, own(target.components, type.name), field);
  const fieldLock = (target: Target, field: string) =>
    live
      ? fieldWriteError(type, field, edits?.scope === "step-override" ? "step" : "initial")
      : (fieldWriteError(type, field, "source") ?? editor.lockOf(target.id, type.name, field));
  /** Why the field can't be changed now, for one of the entities. */
  const lockOf = (field: string) => {
    for (const target of targets) {
      const reason = fieldLock(target, field);
      if (reason !== null) return reason;
    }
    return null;
  };

  const defaultValueOf = (target: Target, field: string): JsonValue => {
    const inherited = own(target.inherited ?? undefined, type.name);
    return inherited ? (own(inherited, field) ?? typeOf(field).default) : typeOf(field).default;
  };
  const fieldDiffersFromDefault = (fieldName: string): boolean =>
    !live &&
    lockOf(fieldName) === null &&
    targets.some(
      (target) => !jsonEqual(valueOf(target, fieldName), defaultValueOf(target, fieldName)),
    );
  const fieldChange = (target: Target, field: string, next: JsonValue) => {
    if (type.name !== "Collider2D" || field !== "shape") return { [field]: next };
    const changes = colliderShapeFields(type, target.components.Collider2D!, next);
    return Object.keys(changes).some((name) => name !== field && fieldLock(target, name) !== null)
      ? null
      : changes;
  };
  const resetFields = (fieldNames: readonly string[]) => {
    if (live) return;
    const commands: CommandCall[] = [];
    for (const target of targets) {
      const next: Record<string, JsonValue> = {};
      for (const fieldName of fieldNames) {
        if (lockOf(fieldName) !== null) continue;
        const def = defaultValueOf(target, fieldName);
        if (!jsonEqual(valueOf(target, fieldName), def)) {
          if (fieldNames.length === 1) {
            const changes = fieldChange(target, fieldName, def);
            if (!changes) return;
            Object.assign(next, changes);
          } else next[fieldName] = def;
        }
      }
      if (Object.keys(next).length > 0) {
        commands.push({
          name: "component.set",
          input: { file, ...domain, entity: target.id, component: type.name, fields: next },
        } as CommandCall);
      }
    }
    if (commands.length > 0) void editor.runAll("component.set", commands);
  };

  const binding = (
    field: string,
    label: string,
    /** Every field that changes with it, computed per target entity. */
    valuesFor: (target: Target, next: JsonValue) => Readonly<Record<string, JsonValue>> | null = (
      target,
      next,
    ) => fieldChange(target, field, next),
    onBegin?: () => void,
  ): FieldBinding => {
    const value = valueOf(targets[0] as Target, field);
    const mixed = targets.some((target) => !jsonEqual(valueOf(target, field), value));
    const canReset = !live && lockOf(field) === null;
    const assetIssue =
      type.fields.get(field)?.kind === "asset" &&
      assetIssueFor(editor.allDataKinds, `${type.name}.${field}`);
    return {
      label,
      ...(assetIssue && { assetIssue }),
      titles: type.labels.get(field)?.enumTitles,
      value: mixed ? undefined : live ? shortened(value) : value,
      readOnly: live ? !edits?.canSet(type.name, field) : lockOf(field) !== null,
      set: (next) => {
        onBegin?.();
        if (edits) {
          const payload = inGameFor((target) => valuesFor(target, next));
          if (payload.length > 0) edits.set(payload);
        } else {
          const commands = setAllFor((target) => valuesFor(target, next));
          if (commands.length > 0) void editor.runAll("component.set", commands);
        }
      },
      ...(!live && {
        setNew: (next: string, newFile: CommandCall) => {
          onBegin?.();
          const commands = setAllFor((target) => valuesFor(target, next));
          if (commands.length > 0) void editor.runAll("component.set", [newFile, ...commands]);
        },
      }),
      drag: () => {
        onBegin?.();
        if (edits) {
          const drag = edits.drag();
          return {
            ...drag,
            update: (next) => {
              const payload = inGameFor((target) => valuesFor(target, next));
              if (payload.length > 0) drag.update(payload);
            },
          };
        }
        const drag = editor.drag("component.set");
        return {
          update: (next) => {
            const commands = setAllFor((target) => valuesFor(target, next));
            if (commands.length > 0) drag.update(commands);
          },
          commit: () => void editor.commit(drag),
          bail: () => void editor.attempt(drag.bail()),
        };
      },
      ...(canReset && { reset: () => resetFields([field]) }),
    };
  };
  const overridesField = (target: Target, field: string) =>
    Object.hasOwn(own(target.changes.overrides, type.name) ?? {}, field);
  const isOverridden = (field: string) => targets.some((target) => overridesField(target, field));
  const changed = targets.filter(
    ({ changes }) =>
      Object.hasOwn(changes.overrides, type.name) || Object.hasOwn(changes.added, type.name),
  );
  const overridden = changed.filter((c) => Object.hasOwn(c.changes.overrides, type.name));

  const copyComponent = () => {
    const firstTarget = targets[0] as Target;
    const copiedFields: Record<string, JsonValue> = {};
    for (const [fieldName] of type.fields) {
      if (fieldWriteError(type, fieldName, "source")) continue;
      copiedFields[fieldName] = structuredClone(valueOf(firstTarget, fieldName));
    }
    const payload: ComponentClipboardPayload = {
      kind: "takten.component",
      component: type.name,
      fields: copiedFields,
    };
    void editor.attempt(writeSystemClipboard(payload));
  };

  const canPasteComponent = !live && [...type.fields.keys()].some((name) => lockOf(name) === null);

  const pasteComponent = () => {
    if (!canPasteComponent) return;
    void editor.attempt(
      (async () => {
        const parsed = await readSystemClipboard();
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed) ||
          (parsed as { kind?: unknown }).kind !== "takten.component" ||
          (parsed as { component?: unknown }).component !== type.name
        ) {
          throw new UserError(panelsUxText.inspector.invalidClipboard, "");
        }
        const rawFields = (parsed as { fields?: unknown }).fields;
        if (typeof rawFields !== "object" || rawFields === null || Array.isArray(rawFields)) {
          throw new UserError(panelsUxText.inspector.invalidClipboard, "");
        }
        const next: Record<string, JsonValue> = {};
        for (const [fieldName, rawValue] of Object.entries(rawFields)) {
          const ft = type.fields.get(fieldName);
          const denied = fieldWriteError(type, fieldName, "source");
          if (!ft || denied)
            throw new UserError(panelsUxText.inspector.invalidClipboard, denied ?? fieldName);
          if (lockOf(fieldName) !== null) continue;
          const coerced = coerceFieldValue(ft, rawValue);
          if (coerced === undefined) {
            throw new UserError(panelsUxText.inspector.invalidClipboard, fieldName);
          }
          next[fieldName] = coerced;
        }
        if (Object.keys(next).length === 0) {
          throw new UserError(panelsUxText.inspector.invalidClipboard, "");
        }
        set(next);
      })(),
    );
  };

  const editableComponentFields = [...type.fields.keys()].filter(
    (fieldName) => lockOf(fieldName) === null,
  );
  const canResetComponent = editableComponentFields.some((fieldName) =>
    fieldDiffersFromDefault(fieldName),
  );
  const resetComponent = () => {
    if (!canResetComponent) return;
    resetFields(editableComponentFields);
  };

  const componentMenuItems: MenuEntry[] = [
    {
      id: "copy-component",
      title: panelsUxText.inspector.copyComponent,
      icon: "copy",
      run: copyComponent,
    },
    {
      id: "paste-component",
      title: panelsUxText.inspector.pasteComponent,
      icon: "paste",
      disabled: !canPasteComponent,
      run: pasteComponent,
    },
    {
      id: "reset-component",
      title: panelsUxText.inspector.resetComponent,
      icon: "reset",
      disabled: !canResetComponent,
      run: resetComponent,
    },
  ];

  const prefabsOf = (of: readonly Target[]) => [
    ...new Set(of.flatMap(({ prefab }) => prefab ?? [])),
  ];
  const definition = codeInfo?.definition ?? null;
  const actions = (
    <>
      {!live && changed.length > 0 && (
        <OverrideMenu
          label={titleText(type.title, type.name)}
          prefabs={prefabsOf(changed)}
          canApply={overridden.length > 0}
          onRevert={() =>
            all("override.revert", (entity) => ({ entity, component: type.name }), changed)
          }
          onApply={() =>
            all("override.apply", (entity) => ({ entity, component: type.name }), overridden)
          }
        />
      )}
      {definition !== null ? (
        <IconButton
          small
          icon="open"
          label={t.components.goToDefinition}
          onClick={() => openCodeLocation(editor, definition)}
        />
      ) : (
        <span
          aria-hidden="true"
          data-definition-placeholder=""
          {...stylex.props(styles.actionSlot)}
        />
      )}
      <IconButton
        small
        icon="search"
        label={t.components.findUsages}
        onClick={() => showComponentUsages(editor, type.name)}
      />
      {!live && (
        <IconButton
          small
          icon="trash"
          label={t.components.remove}
          onClick={() => all("component.remove", (entity) => ({ entity, component: type.name }))}
        />
      )}
      <Menu
        trigger={<IconButton small icon="more" label={panelsUxText.inspector.componentActions} />}
      >
        <MenuItems items={componentMenuItems} />
      </Menu>
    </>
  );
  const dispatchFieldOverrides =
    (
      name: "override.apply" | "override.revert",
      fields: readonly string[],
      over: readonly Target[],
    ) =>
    () =>
      dispatch(
        name,
        fields.flatMap((field) =>
          on(
            name,
            (entity) => ({ entity, component: type.name, field }),
            over.filter((target) => overridesField(target, field)),
          ),
        ),
      );
  const lineOverride = ({ label, fields }: FieldLine, over: readonly Target[]) => (
    <OverrideMenu
      key="override"
      label={label}
      prefabs={prefabsOf(over)}
      canApply
      onRevert={dispatchFieldOverrides("override.revert", fields, over)}
      onApply={dispatchFieldOverrides("override.apply", fields, over)}
    />
  );

  const itemNames = (field: string) =>
    live && targets.length === 1
      ? editor.itemNames(type.name, field, (targets[0] as Target).components)
      : null;
  const startValue = (field: string) => own(byGame, field) ?? valueOf(targets[0] as Target, field);
  const isFound = (line: FieldLine) =>
    focused && focus?.field !== undefined && line.fields.includes(focus.field);
  const isChanged = ({ fields, playOnly }: FieldLine) =>
    !playOnly &&
    fields.some(
      (field) =>
        isOverridden(field) ||
        targets.some((target) => !jsonEqual(valueOf(target, field), typeOf(field).default)),
    );
  const named = search !== "" && searchText(type).includes(search);
  /** Without a search, what has no effect is only there if it was changed or something led to it. */
  const hasEffect = (field: string) =>
    targets.some(({ components }) => fieldApplies(type, field, own(components, type.name) ?? {}));
  const isWanted = (field: string) =>
    search !== "" || (focused && focus?.field === field) || isOverridden(field) || hasEffect(field);
  const lines = fieldLines(type)
    .filter(
      (line) => (live || !line.playOnly) && (search === "" || named || line.text.includes(search)),
    )
    .flatMap((line) => partOf(type, line, isWanted) ?? []);
  const row = (line: FieldLine) => {
    const { unit, axes, fields, playOnly } = line;
    const { label } = line;
    const shownLabel =
      type.name === "Camera2D" && fields[0] === "clearColor" && label === "Background color"
        ? "Background"
        : label;
    const over = targets.filter((target) => fields.some((name) => overridesField(target, name)));
    const isIdle = !fields.some(hasEffect);
    const problem = fields.map((name) => problems.get(name)).find((found) => found !== undefined);
    const changedInGame = fields.filter((name) => Object.hasOwn(byGame, name));
    const byPerson = fields.some((name) =>
      targets.some(({ id }) => edits?.isSet(id, type.name, name)),
    );
    const note = targets
      .flatMap((target) => fields.map((name) => fieldNote(target, type.name, name)))
      .find((text) => text !== null);
    const hint = [
      formatFieldHover(type.name, fields, codeInfo?.fieldTypes),
      ...fields.map((name) => type.labels.get(name)?.description).filter(Boolean),
    ].join("\n");
    const shown = { label: shownLabel, hint, unit, changed: over.length > 0 };
    const [field] = fields;
    const first = valueOf(targets[0] as Target, field);
    const locks = fields.map(lockOf);
    const lock = locks.find((why) => why !== null);
    /** Which one, when the other one can be changed. */
    const lockedAxis =
      axes && locks.includes(null) ? axes[locks.findIndex((why) => why !== null)] : null;
    // A link would change the locked one too.
    const isFactor =
      axes !== null && /^scale/i.test(field) && typeof first === "number" && lock === undefined;
    const sortedIds = targets
      .map((target) => target.id)
      .sort()
      .join("\0");
    const linkKey = `${file}\0${sortedIds}\0${field}`;
    const otherField = fields.find((name) => name !== field);
    const uniformScale =
      otherField !== undefined &&
      targets.every((target) => valueOf(target, field) === valueOf(target, otherField));
    const isLinked = isFactor && (links[linkKey] ?? uniformScale);
    const withinBounds = (ft: FieldType, val: number): boolean => {
      if (!Number.isFinite(val)) return false;
      if (ft.kind !== "number" && ft.kind !== "integer") return true;
      return val >= ft.min && val <= ft.max;
    };
    const recordLinkedRatios = () => {
      if (!isLinked || otherField === undefined) return;
      let byTarget = rememberedRatios.get(linkKey);
      for (const target of targets) {
        const curX = valueOf(target, field);
        const curY = valueOf(target, otherField);
        if (typeof curX !== "number" || typeof curY !== "number") continue;
        if (curX !== 0 && curY !== 0) {
          const ratioYX = curY / curX;
          if (Number.isFinite(ratioYX) && ratioYX !== 0) {
            if (!byTarget) {
              byTarget = new Map();
              rememberedRatios.set(linkKey, byTarget);
            }
            byTarget.set(target.id, ratioYX);
          }
        }
      }
    };
    /** Computes per-target coupled scale fields, preserving per-entity aspect ratios and validating bounds. */
    const linked = (name: string) => (target: Target, next: JsonValue) => {
      if (typeof next !== "number" || !withinBounds(typeOf(name), next)) return null;
      const normalizedNext = Object.is(next, -0) ? 0 : next;
      const otherName = fields.find((f) => f !== name);
      if (otherName === undefined) return { [name]: normalizedNext };

      const curEdited = valueOf(target, name);
      const curOther = valueOf(target, otherName);
      const editingFirst = name === field;
      const rememberedYX = rememberedRatios.get(linkKey)?.get(target.id);
      let rawOther: number;

      if (typeof curEdited === "number" && typeof curOther === "number") {
        if (curEdited !== 0) {
          if (curOther !== 0) {
            rawOther = normalizedNext * (curOther / curEdited);
          } else if (
            rememberedYX !== undefined &&
            rememberedYX !== 0 &&
            Number.isFinite(rememberedYX)
          ) {
            const factor = editingFirst ? rememberedYX : 1 / rememberedYX;
            rawOther = normalizedNext * factor;
          } else {
            rawOther = 0;
          }
        } else if (
          rememberedYX !== undefined &&
          rememberedYX !== 0 &&
          Number.isFinite(rememberedYX)
        ) {
          const factor = editingFirst ? rememberedYX : 1 / rememberedYX;
          rawOther = normalizedNext * factor;
        } else if (curOther !== 0) {
          // Edited axis was 0 with no remembered ratio: preserve the non-zero counterpart.
          rawOther = curOther;
        } else {
          // Both axes were 0 with no remembered ratio: fall back to 1:1.
          rawOther = normalizedNext;
        }
      } else {
        rawOther = normalizedNext;
      }

      const otherType = typeOf(otherName);
      const cleanOther = Object.is(rawOther, -0) ? 0 : rawOther;
      const roundedOther =
        otherType.kind === "integer" ? Math.round(cleanOther) : Number(cleanOther.toFixed(6));
      const finalOther = Object.is(roundedOther, -0) ? 0 : roundedOther;
      if (!withinBounds(otherType, finalOther)) return null;
      return { [name]: normalizedNext, [otherName]: finalOther };
    };

    const differsFromDefault =
      !live && !playOnly && fields.some((name) => fieldDiffersFromDefault(name));
    const resetFieldLine = () => {
      if (!differsFromDefault) return;
      resetFields(fields);
    };
    const copyFieldLine = () => {
      const payload: FieldClipboardPayload = {
        kind: "takten.field",
        values: fields.map((name) => structuredClone(valueOf(targets[0] as Target, name))),
      };
      void editor.attempt(writeSystemClipboard(payload));
    };
    const canPasteField = !live && fields.every((name) => lockOf(name) === null);
    const pasteFieldLine = () => {
      if (!canPasteField) return;
      void editor.attempt(
        (async () => {
          const parsed = await readSystemClipboard();
          if (
            typeof parsed !== "object" ||
            parsed === null ||
            Array.isArray(parsed) ||
            (parsed as { kind?: unknown }).kind !== "takten.field"
          ) {
            throw new UserError(panelsUxText.inspector.invalidClipboard, "");
          }
          const values = (parsed as { values?: unknown }).values;
          if (!Array.isArray(values) || values.length !== fields.length) {
            throw new UserError(panelsUxText.inspector.invalidClipboard, "");
          }
          const out: Record<string, JsonValue> = {};
          for (let i = 0; i < fields.length; i++) {
            const name = fields[i] as string;
            if (lockOf(name) !== null) {
              throw new UserError(panelsUxText.inspector.invalidClipboard, name);
            }
            const coerced = coerceFieldValue(typeOf(name), values[i]);
            if (coerced === undefined) {
              throw new UserError(panelsUxText.inspector.invalidClipboard, name);
            }
            out[name] = coerced;
          }
          if (fields.length === 1) binding(field, shownLabel).set(out[field]!);
          else set(out);
        })(),
      );
    };

    const playChange =
      changedInGame.length > 0
        ? t.components[byPerson ? "byPerson" : "byGame"](
            fields.map((name) => valueText(type, name, startValue(name))).join(", "),
          )
        : null;
    const inspect = (name: string) =>
      editor.fieldReview.set({
        request: {
          target: {
            file,
            entity: targets[0]!.id,
            ...domain,
            component: type.name,
            field: name,
          },
        },
      });
    const origin = lock
      ? "Read-only"
      : over.length
        ? "Overridden"
        : own(targets[0]?.inherited ?? undefined, type.name)
          ? "Inherited"
          : "Local";
    const inspectItems: MenuEntry[] =
      !live && targets.length === 1
        ? fields.map((name) => ({
            id: `field-source-${name}`,
            title: `Inspect ${type.name}.${name}`,
            icon: "info",
            run: () => inspect(name),
          }))
        : [];
    const overriddenFields = targets.length === 1 ? fields.filter(isOverridden) : [];
    const sourceField = overriddenFields[0] ?? field;
    const notes = [
      problem && (
        <FieldNote
          key="problem"
          icon="problem"
          tone={problem.severity}
          text={issueReason(problem)}
        />
      ),
      isIdle && <FieldNote key="idle" icon="idle" text={t.components.noEffect} />,
      playChange !== null && !byPerson && (
        <FieldNote key="game" icon="play" tone="running" text={playChange} />
      ),
      note && <FieldNote key="note" icon="info" text={note} />,
      lock && (
        <FieldNote
          key="lock"
          icon="lock"
          text={lockedAxis ? t.components.lockedAxis(`${label} ${lockedAxis}`, lock) : lock}
        />
      ),
      isFactor && (!live || edits?.canSet(type.name, field)) && (
        <IconButton
          key="link"
          small
          data-scale-link={isLinked ? "true" : "false"}
          icon={isLinked ? "link" : "unlink"}
          label={t.components.linkAxes}
          pressed={isLinked}
          onClick={() => {
            if (isLinked) {
              rememberedRatios.delete(linkKey);
            }
            onLinksChange({ ...links, [linkKey]: !isLinked });
          }}
        />
      ),
      ...(live && !fields.every((name) => edits?.canSet(type.name, name))
        ? []
        : controls
            .filter(({ fits }) => fits(type.name, fields))
            .map((control, index) => (
              <control.render
                key={`control-${index}`}
                component={type.name}
                fields={fields}
                entities={targets.map(({ id }) => id)}
                set={set}
              />
            ))),
      inspectItems.length > 0 &&
        !lock &&
        (inspectItems.length > 1 && overriddenFields.length !== 1 ? (
          <Menu
            key="origin"
            trigger={
              <IconButton
                small
                icon="prefab"
                label={`${origin} · ${shownLabel}`}
                {...(over.length > 0 && { style: styles.prefab })}
              />
            }
          >
            <MenuItems items={inspectItems} />
          </Menu>
        ) : (
          <IconButton
            key="origin"
            small
            icon={origin === "Local" ? "info" : "prefab"}
            label={`${origin} · ${type.name}.${sourceField}`}
            tooltip={axes ? undefined : `${origin} · Inspect sources and edit impact`}
            {...(over.length > 0 && { style: styles.prefab })}
            onClick={() => inspect(sourceField)}
          />
        )),
      !live && targets.length > 1 && over.length > 0 && lineOverride(line, over),
    ].filter(Boolean);
    let fieldType = typeOf(field);
    // Live edits can change a scalar shape but cannot replace a vertex list.
    if (type.name === "Collider2D" && field === "shape" && fieldType.kind === "enum") {
      const choices = Object.entries(fieldType.values).filter(([shape]) =>
        targets.every((target) => fieldChange(target, field, shape) !== null),
      );
      fieldType = { ...fieldType, values: Object.fromEntries(choices) };
    }
    const limits =
      type.name === "Collider2D" && field === "vertices"
        ? targets
            .map((target) => colliderVertices(valueOf(target, "shape")))
            .filter((limit) => limit !== undefined)
        : [];
    const selector =
      targets.length === 1 &&
      !live &&
      targets[0]?.components.Model3D &&
      ((type.name === "Model3D" && field === "scene") ||
        ((type.name === "Surface3D" || type.name === "SurfaceOverride3D") && field === "slot") ||
        (type.name === "ModelAnimation3D" && (field === "clip" || field === "clip2")));
    const isPictureAsset = !axes && isPictureFieldType(fileKinds, fieldType);
    const asset =
      !axes &&
      fieldType.kind === "asset" &&
      isFileKind(fieldType.asset) &&
      typeof first === "string" &&
      first;
    const rawOpens = asset && targets.length === 1 ? editor.assetFileOf(asset) : null;
    const { documents, data } = editor.connection.state;
    const opens =
      rawOpens !== null &&
      (documents.has(rawOpens) || data.has(rawOpens) || known.has(asset as string))
        ? rawOpens
        : null;
    const perItem = [...type.labels.values()].find((l) => l.countOf?.field === field)?.countOf
      ?.size;
    const names = !axes ? itemNames(field) : null;

    const fieldMenu: MenuEntry[] = [
      ...inspectItems,
      {
        id: "field-copy",
        title: panelsUxText.inspector.copyValue,
        icon: "copy",
        run: copyFieldLine,
      },
      {
        id: "field-paste",
        title: panelsUxText.inspector.pasteValue,
        icon: "paste",
        disabled: !canPasteField,
        run: pasteFieldLine,
      },
      {
        id: "field-reset",
        title: panelsUxText.inspector.resetField,
        icon: "reset",
        disabled: !differsFromDefault,
        run: resetFieldLine,
      },
    ];

    return (
      <ContextMenu
        key={field}
        trigger={
          <div
            data-field-row={`${type.name}.${field}`}
            data-field-origin={!live ? origin : undefined}
            {...stylex.props(styles.fieldContextWrap)}
          >
            <FieldRow
              found={isFound(line)}
              dim={isIdle}
              spaced={names !== null}
              stacked={isPictureAsset || (type.name === "Model3D" && field === "source")}
              problem={problem?.severity}
              mark={
                playChange !== null && byPerson && <FieldDot tone="running" text={playChange} />
              }
              notes={notes}
              actions={
                differsFromDefault ? (
                  <IconButton
                    small
                    icon="reset"
                    label={panelsUxText.inspector.resetField}
                    onClick={resetFieldLine}
                  />
                ) : undefined
              }
              tools={
                opens !== null && (
                  <>
                    <IconButton
                      small
                      icon="search"
                      label={t.components.locateAsset(asset as string)}
                      onClick={() => editor.focusAsset(opens)}
                    />
                    {editor.canOpen(opens) && (
                      <IconButton
                        small
                        icon="open"
                        label={t.components.open(asset as string)}
                        onClick={() => editor.open(opens)}
                      />
                    )}
                  </>
                )
              }
            >
              {axes ? (
                <FieldPair
                  field={shown}
                  axes={axes}
                  parts={fields.map((name) => {
                    const partLabel = titleText(type.labels.get(name)?.title, name);
                    return {
                      type: typeOf(name),
                      field: isLinked
                        ? binding(name, partLabel, linked(name), recordLinkedRatios)
                        : binding(name, partLabel),
                    };
                  })}
                />
              ) : selector ? (
                <ModelSelector
                  target={targets[0]!}
                  name={field}
                  field={{ ...binding(field, shownLabel), ...shown }}
                  type={fieldType}
                />
              ) : (
                <Field
                  type={fieldType}
                  field={{ ...binding(field, shownLabel), ...shown }}
                  {...(perItem !== undefined && { perItem })}
                  itemLimits={
                    limits.length
                      ? {
                          next: appendColliderVertex(
                            type,
                            targets.map((target) => target.components.Collider2D!),
                          ),
                          min: Math.max(...limits.map((limit) => limit.min)),
                          max: Math.min(...limits.map((limit) => limit.max)),
                        }
                      : undefined
                  }
                  minimumLength={countedLength(type, field, (name) =>
                    valueOf(targets[0] as Target, name),
                  )}
                  itemNames={names}
                />
              )}
            </FieldRow>
          </div>
        }
      >
        <MenuItems items={fieldMenu} />
        {!live && over.length > 0 && (
          <>
            <MenuSeparator />
            <MenuItems
              items={[
                {
                  id: "field-revert-override",
                  title: t.components.revert,
                  icon: "reset",
                  run: dispatchFieldOverrides("override.revert", fields, over),
                },
                {
                  id: "field-apply-override",
                  title: t.components.apply(prefabsOf(over).join(", ")),
                  icon: "apply",
                  run: dispatchFieldOverrides("override.apply", fields, over),
                },
              ]}
            />
          </>
        )}
      </ContextMenu>
    );
  };
  const foldKey = (key: string) => `${type.name}/${key}`;
  const isUnfolded = (key: string) => search !== "" || (folds[foldKey(key)] ?? false);
  /** What was changed is there in any case: with the fields above the headings, as long as its own is folded. */
  const isAbove = (line: FieldLine) => isFound(line) || isChanged(line);
  const fold = (key: string, title: string, of: readonly FieldLine[]): ReactNode => {
    if (search !== "") return <Fragment key={key}>{of.map(row)}</Fragment>;
    const open = isUnfolded(key);
    const inside = open ? of : of.filter((line) => !isAbove(line));
    if (inside.length === 0) return null;
    return (
      <Subsection
        key={key}
        title={title}
        open={open}
        hidden={open ? 0 : inside.length}
        onToggle={(next) => setFold(foldKey(key), next)}
      >
        {open && inside.map(row)}
      </Subsection>
    );
  };
  /** The heading a line stands below; null for those that are always there. */
  const headingOf = ({ group, advanced, fields: [field] }: FieldLine) =>
    advanced && !itemNames(field) ? "" : group;
  const groups = [...new Set(lines.flatMap((line) => headingOf(line) || []))];
  const above = lines.filter((line) => {
    const heading = headingOf(line);
    return heading === null || (!isUnfolded(heading) && isAbove(line));
  });
  const summary = lines
    .filter(isChanged)
    .map(({ label, fields }) => {
      const values = fields.map((f) => valueText(type, f, valueOf(targets[0] as Target, f)));
      return `${label} ${values.join(", ")}`;
    })
    .join(" · ");

  return (
    <Section
      ref={box}
      title={titleText(type.title, type.name)}
      hint={visual ? type.name + " · presentation" : type.name}
      summary={targets.length === 1 ? summary : ""}
      open={open || search !== ""}
      changed={changed.length > 0}
      actions={actions}
      onToggle={(next) => setFold(type.name, next)}
    >
      {custom ? (
        <PluginErrorBoundary
          label={type.name}
          resetKey={`${file}\0${targets.map((t) => t.id).join("\0")}`}
        >
          <custom.render
            component={type.name}
            entities={targets.map((target) => target.id)}
            file={file}
            live={live}
          />
        </PluginErrorBoundary>
      ) : (
        lines.length > 0 && (
          <FieldList>
            {above.map(row)}
            {groups.map((group) =>
              fold(
                group,
                titleText(editor.registry.groupTitle(group), group),
                lines.filter((line) => headingOf(line) === group),
              ),
            )}
            {fold(
              "",
              t.components.more,
              lines.filter((line) => headingOf(line) === ""),
            )}
          </FieldList>
        )
      )}
    </Section>
  );
}, sameCard);

/** Everything a component can be found by, in lower case. */
const searchText = ({ name, title }: ComponentType) =>
  `${name} ${title.en} ${title["zh-CN"]}`.toLowerCase();

const isMatch = (type: ComponentType, search: string, live: boolean) =>
  searchText(type).includes(search) ||
  fieldLines(type).some((line) => (live || !line.playOnly) && line.text.includes(search));

/** Where something is comes first, then the rest as the registry has it. */
const placeFirst = (a: ComponentType, b: ComponentType) =>
  Number(b.name === "Transform2D") - Number(a.name === "Transform2D");

/**
 * The open document. A new moment of a pose draws it again only where the selected entities change: the other pose values
 * are not shown here.
 */
function useInspected(selection: readonly string[]): OpenDocument {
  const editor = useEditor();
  useSession((state) => state.documents);
  useUi((state) => state.file);
  useStore(editor.running, (state) => state.resolved);
  useStore(editor.pose, () => `${editor.wantedPose?.of} ${editor.activePose?.of}`);
  const last = useRef<readonly unknown[]>([]);
  useStore(editor.pose, () => {
    const open = editor.document;
    const now = open.kind === "ok" ? selection.map((id) => open.resolved.entities.get(id)) : [];
    const isSame =
      now.length === last.current.length && now.every((entity, i) => entity === last.current[i]);
    if (!isSame) last.current = now;
    return last.current;
  });
  return editor.document;
}

function EmptyInspector({ hint }: { readonly hint: string }) {
  return (
    <div {...stylex.props(styles.emptyState)} data-inspector-empty="">
      <Icon name="components" size={20} style={styles.emptyIcon} />
      <p {...stylex.props(styles.emptyTitle)}>{t.components.none}</p>
      <p {...stylex.props(styles.emptyHint)}>{hint}</p>
    </div>
  );
}

export function ComponentsPanel({ playControls }: { readonly playControls?: ReactNode } = {}) {
  const editor = useEditor();
  const selection = useUi((state) => state.selection);
  const currentFile = useUi((state) => state.file);
  const [pinned, setPinned] = useState<{
    readonly file: string;
    readonly ids: readonly string[];
  } | null>(null);
  const [renaming, setRenaming] = useState(false);
  /** Pairs whose link was switched by hand, keyed by document, sorted selection, and field. */
  const [links, setLinks] = useState<Readonly<Record<string, boolean>>>({});
  /** Non-zero y/x ratios remembered per linkKey and target while linked so passing through 0 preserves aspect ratio. */
  const rememberedRatios = useRef<Map<string, Map<string, number>>>(new Map());

  const isPinnedForFile = pinned !== null && currentFile === pinned.file;
  const requestedIds = isPinnedForFile ? pinned.ids : selection;
  const open = useInspected(requestedIds);
  const propertySearch = useUi((state) => state.propertySearch);
  const [debouncedSearch] = useDebouncedValue(propertySearch, { wait: 100 });
  const setSearch = (next: string) => editor.ui.set({ propertySearch: next });
  useSession((state) => state.assets);
  useSession((state) => state.data);
  const known = assetNames(editor);
  const shownFile = open.kind === "ok" && !open.live ? open.file : null;
  const shownSource = open.kind === "ok" ? open.source : null;
  const shownInstances = open.kind === "ok" ? open.resolved.instances : null;

  useEffect(() => {
    if (!pinned) return;
    if (open.kind !== "ok" || open.file !== pinned.file) {
      setPinned(null);
      return;
    }
    const alive = pinned.ids.filter((id) => open.resolved.entities.has(id));
    if (alive.length === 0) setPinned(null);
  }, [pinned, open]);

  const activePinned =
    pinned !== null &&
    open.kind === "ok" &&
    open.file === pinned.file &&
    pinned.ids.some((id) => open.resolved.entities.has(id));
  const activeIds = activePinned ? pinned.ids : selection;

  useEffect(() => {
    setRenaming(false);
  }, [currentFile, activeIds[0]]);

  const problems = useMemo(
    () =>
      shownFile === null || shownSource === null
        ? []
        : problemsIn(editor, shownFile, shownSource, known).map((problem) => ({
            problem,
            place: problemPlace(problem),
          })),
    [editor, shownFile, shownSource, known],
  );
  const changesById = useMemo(
    () =>
      shownSource === null
        ? new Map<string, ReturnType<typeof ownChanges>>()
        : new Map(activeIds.map((id) => [id, ownChanges(shownSource, id)])),
    [shownSource, activeIds],
  );
  const problemsByComponent = useMemo(() => {
    const byComponent = new Map<string, Map<string, Problem>>();
    if (!shownInstances) return byComponent;
    for (const { place, problem } of problems) {
      if (place.component === undefined || place.field === undefined) continue;
      const targetId = shownInstances.get(place.entity) ?? place.entity;
      if (!activeIds.includes(targetId)) continue;
      const map = byComponent.get(place.component) ?? new Map<string, Problem>();
      map.set(place.field, problem);
      byComponent.set(place.component, map);
    }
    return byComponent;
  }, [problems, shownInstances, activeIds]);
  const poseKey = `${editor.wantedPose?.of} ${editor.activePose?.of}`;
  if (open.kind !== "ok") return <EmptyInspector hint={t.blocked.document} />;
  const { file, source, resolved, live } = open;
  const targets = activeIds.flatMap((id): Target[] => {
    const entity = resolved.entities.get(id);
    if (!entity) return [];
    const at = locate(source, id);
    return [
      {
        id,
        components: entity.components,
        inherited: entity.inherited,
        changes: changesById.get(id) ?? ownChanges(source, id),
        prefab: at?.kind === "inherited" ? at.prefab : null,
      },
    ];
  });
  const [first] = targets;
  if (!first) return <EmptyInspector hint="Select an entity to view and edit properties" />;

  const firstOwnId = instanceRoots(resolved).get(first.id) ?? first.id;
  const canRenameFirst =
    targets.length === 1 && !live && locate(source, firstOwnId)?.kind === "own";
  const overrideSummary =
    targets.length === 1 && first.prefab !== null && !live
      ? collectEntityOverrides(source, resolved, first.id)
      : null;

  const has = (target: Target, name: string) => Object.hasOwn(target.components, name);
  const types = [...editor.registry.list()].sort(placeFirst);
  const search = (propertySearch === "" ? "" : debouncedSearch).trim().toLowerCase();
  const common = types.filter((type) => targets.every((target) => has(target, type.name)));
  const visualTargets = targets.map((target) => {
    const part = resolved.entities.get(target.id)!;
    return {
      ...target,
      components: part.presentation ?? {},
      inherited: part.inheritedPresentation ?? null,
      changes: ownChanges(source, target.id, true),
    };
  });
  const visual = types.filter((type) => visualTargets.every((target) => has(target, type.name)));
  const shown = [
    ...common.map((type) => ({
      type,
      targets,
      visual: targets.every(({ id }) => resolved.entities.get(id)?.domain === "presentation"),
    })),
    ...visual.map((type) => ({ type, targets: visualTargets, visual: true })),
  ].filter(({ type }) => search === "" || isMatch(type, search, live));
  const unsharedCount =
    targets.length > 1
      ? types.filter(
          (type) =>
            targets.some((target) => has(target, type.name)) &&
            !targets.every((target) => has(target, type.name)),
        ).length
      : 0;
  const scene: ResolvedEntity | undefined =
    live && targets.length === 1 ? editor.running.state.before?.entities.get(first.id) : undefined;
  const now = resolved.entities.get(first.id);
  const byGame = (type: ComponentType): Readonly<Record<string, JsonValue>> => {
    const before = scene && own(scene.components, type.name);
    if (!scene || !now || !before) return NO_BY_GAME;
    const changed = Object.keys(changedFields(editor.registry, type.name, now, scene));
    return Object.fromEntries(
      changed
        .filter((field) => fieldWriteError(type, field, "promotion") === null)
        .map((field) => [field, fieldValue(type, before, field)]),
    );
  };
  const missing = types.filter((type) => targets.some((target) => !has(target, type.name)));
  const add = (component: string) => {
    const commands = targets
      .filter((target) => !has(target, component))
      .map(({ id }) => ({ name: "component.add", input: { file, entity: id, component } }));
    void editor
      .runAll("component.add", commands)
      .then((done) => done && editor.select(selection, { component }));
  };
  const groupedMissing = groupedComponents(editor.registry, missing);
  const projectMissingCount = groupedMissing.filter((c) => c.source === "project").length;
  const builtinMissingCount = groupedMissing.length - projectMissingCount;

  const handleRename = async (to: string) => {
    setRenaming(false);
    const currentName = entityName(resolved, first.id);
    if (to === "" || to === currentName) return;
    if (!(await editor.run("entity.rename", { file, entity: firstOwnId, to }))) return;
    const prefix = firstOwnId.slice(0, firstOwnId.lastIndexOf("/") + 1);
    const nextId = prefix + to + first.id.slice(firstOwnId.length);
    if (activePinned) setPinned({ file, ids: [nextId] });
    if (selection.includes(first.id)) {
      editor.select(selection.map((id) => (id === first.id ? nextId : id)));
    }
  };

  return (
    <div {...stylex.props(styles.panel)}>
      {live && playControls}
      <div
        data-inspector-locked={activePinned || undefined}
        {...stylex.props(styles.entityBar, activePinned && styles.entityBarLocked)}
      >
        <Icon
          name={targets.length === 1 ? editor.iconOf(first.components) : "components"}
          size={14}
          style={targets.length === 1 && first.prefab !== null ? styles.prefab : shared.muted}
        />
        {renaming && canRenameFirst ? (
          <EntityRenameInput
            initial={entityName(resolved, first.id)}
            onDone={(to) => void handleRename(to)}
          />
        ) : (
          <h3
            {...stylex.props(styles.name, shared.ellipsis)}
            title={first.id}
            onDoubleClick={() => canRenameFirst && setRenaming(true)}
          >
            {targets.length === 1
              ? entityName(resolved, first.id)
              : t.components.selected(targets.length)}
          </h3>
        )}
        {targets.length === 1 && first.prefab !== null && (
          <IconButton
            small
            icon="open"
            label={t.components.open(first.prefab)}
            style={styles.prefab}
            onClick={() => openPrefab(editor, source, first.id)}
          />
        )}
        <IconButton
          small
          icon="lock"
          pressed={activePinned}
          label={
            activePinned ? panelsUxText.inspector.unlockPanel : panelsUxText.inspector.lockPanel
          }
          onClick={() => {
            if (activePinned) setPinned(null);
            else setPinned({ file, ids: targets.map((target) => target.id) });
          }}
        />
      </div>
      {overrideSummary && overrideSummary.totalCount > 0 && (
        <div data-prefab-overrides-bar="" {...stylex.props(styles.prefabBar)}>
          <span
            title={overrideSummary.prefab ?? undefined}
            {...stylex.props(styles.prefabLabel, shared.grow, shared.ellipsis)}
          >
            {panelsUxText.inspector.prefabLabel(overrideSummary.prefab ?? "")}
          </span>
          <Popover
            label={panelsUxText.inspector.overridesCount(overrideSummary.totalCount)}
            align="end"
            trigger={
              <Button look="quiet" style={styles.prefabBtn}>
                {panelsUxText.inspector.overridesCount(overrideSummary.totalCount)}
                <Icon name="down" size={11} />
              </Button>
            }
          >
            {(close) => (
              <div data-prefab-overrides-popover="" {...stylex.props(styles.overridesPopover)}>
                <div {...stylex.props(styles.overridesList)}>
                  {overrideSummary.changes.map((entry: EntityOverrideChange, idx: number) => {
                    switch (entry.kind) {
                      case "field": {
                        const compType = editor.registry.get(entry.component);
                        const compLabel = compType
                          ? titleText(compType.title, entry.component)
                          : entry.component;
                        const fieldLabel = compType
                          ? titleText(
                              compType.labels.get(entry.field)?.title ?? {
                                en: entry.field,
                                "zh-CN": entry.field,
                              },
                              entry.field,
                            )
                          : entry.field;
                        const valText = compType
                          ? valueText(compType, entry.field, entry.value)
                          : String(entry.value);
                        return (
                          <div
                            key={`field:${entry.entity}:${entry.component}.${entry.field}`}
                            data-prefab-override-row={`${entry.component}.${entry.field}`}
                            {...stylex.props(styles.overrideRow)}
                          >
                            <RowButton
                              icon="prefab"
                              style={shared.grow}
                              onPress={() => {
                                close();
                                editor.goTo(file, [entry.entity], {
                                  component: entry.component,
                                  field: entry.field,
                                });
                              }}
                            >
                              <span {...stylex.props(shared.grow, shared.ellipsis)}>
                                {`${compLabel}.${fieldLabel}: ${valText}`}
                              </span>
                            </RowButton>
                            <span {...stylex.props(styles.overrideActions)}>
                              <IconButton
                                small
                                icon="reset"
                                label={t.components.revert}
                                tooltip={`${t.components.revert} (${compLabel}.${fieldLabel})`}
                                onClick={() => {
                                  void editor.runAll("override.revert", [
                                    {
                                      name: "override.revert",
                                      input: {
                                        file,
                                        entity: entry.entity,
                                        component: entry.component,
                                        field: entry.field,
                                      },
                                    },
                                  ]);
                                }}
                              />
                              <IconButton
                                small
                                icon="apply"
                                label={t.components.apply(overrideSummary.prefab ?? "")}
                                tooltip={`${t.components.apply(overrideSummary.prefab ?? "")} (${compLabel}.${fieldLabel})`}
                                onClick={() => {
                                  close();
                                  editor.fieldReview.set({
                                    request: {
                                      commands: [
                                        {
                                          name: "override.apply",
                                          input: {
                                            file,
                                            entity: entry.entity,
                                            component: entry.component,
                                            field: entry.field,
                                          },
                                        },
                                      ],
                                    },
                                  });
                                }}
                              />
                            </span>
                          </div>
                        );
                      }
                      case "addedComponent":
                        return (
                          <RowButton
                            key={`addedComp:${entry.entity}:${entry.component}`}
                            icon="plus"
                            onPress={() => {
                              close();
                              editor.goTo(file, [entry.entity], { component: entry.component });
                            }}
                          >
                            <span {...stylex.props(shared.grow, shared.ellipsis)}>
                              {`${panelsUxText.inspector.addedComponentTag}: ${entry.component}`}
                            </span>
                          </RowButton>
                        );
                      case "addedEntity":
                        return (
                          <RowButton
                            key={`addedEntity:${entry.entity}`}
                            icon="plus"
                            onPress={() => {
                              close();
                              editor.goTo(file, [entry.entity]);
                            }}
                          >
                            <span {...stylex.props(shared.grow, shared.ellipsis)}>
                              {`${panelsUxText.inspector.addedEntityTag}: ${entry.entity}`}
                            </span>
                          </RowButton>
                        );
                      case "removed":
                        return (
                          <RowButton
                            key={`removed:${entry.entity}:${entry.component ?? idx}`}
                            icon="trash"
                            onPress={() => {
                              close();
                              editor.goTo(file, [entry.entity]);
                            }}
                          >
                            <span {...stylex.props(shared.grow, shared.ellipsis)}>
                              {entry.component
                                ? `${panelsUxText.inspector.removedComponentTag}: ${entry.component}`
                                : `${panelsUxText.inspector.removedEntityTag}: ${entry.entity}`}
                            </span>
                          </RowButton>
                        );
                    }
                  })}
                </div>
                <div {...stylex.props(styles.overridesFooter)}>
                  <Button
                    look="quiet"
                    style={styles.prefabBtn}
                    onClick={() => {
                      close();
                      void revertAllOverrides(editor, file, source, resolved, first.id);
                    }}
                  >
                    {panelsUxText.inspector.revertAll}
                  </Button>
                  <Button
                    look="primary"
                    style={styles.prefabBtn}
                    disabled={overrideSummary.fieldCount === 0}
                    onClick={() => {
                      close();
                      void applyAllOverrides(editor, file, source, resolved, first.id);
                    }}
                  >
                    {panelsUxText.inspector.applyAll}
                  </Button>
                </div>
              </div>
            )}
          </Popover>
        </div>
      )}
      <PanelToolbar label={t.components.search}>
        <SearchInput
          label={t.components.search}
          placeholder={t.components.search}
          clearLabel={t.app.clearSearch}
          value={propertySearch}
          onChange={setSearch}
          onKeyDown={(event) => event.key === "Escape" && setSearch("")}
        />
      </PanelToolbar>
      <div data-inspector-body="" {...stylex.props(styles.body)}>
        {shown.length === 0 && search !== "" && (
          <div {...stylex.props(styles.noMatch)}>
            <span {...stylex.props(shared.muted)}>{t.components.noMatch}</span>
            <Button onClick={() => setSearch("")}>{t.app.clearSearch}</Button>
          </div>
        )}
        {shown.map(({ type, targets, visual }) => (
          <Card
            key={(visual ? "presentation." : "game.") + type.name}
            visual={visual}
            type={type}
            targets={targets}
            file={file}
            live={live && !visual}
            search={search}
            poseKey={poseKey}
            problems={problemsByComponent.get(type.name) ?? NO_PROBLEMS}
            byGame={byGame(type)}
            known={known}
            links={links}
            onLinksChange={setLinks}
            rememberedRatios={rememberedRatios.current}
          />
        ))}
        {unsharedCount > 0 && (
          <p data-unshared-components-notice="" {...stylex.props(styles.unsharedNotice)}>
            {unsharedCount === 1
              ? "1 additional unshared component"
              : `${unsharedCount} additional unshared components`}
          </p>
        )}
        {!live && (
          <div {...stylex.props(styles.add)}>
            <Popover
              label={t.components.add}
              ownScroll
              trigger={
                <Button icon="plus" style={styles.wide}>
                  {t.components.add}
                </Button>
              }
            >
              {(close) => (
                <Picker
                  scrollMemoryKey="inspector:add-component"
                  tabs={[
                    { id: "all", label: t.components.allFlags, count: groupedMissing.length },
                    { id: "project", label: t.components.ofProject, count: projectMissingCount },
                    { id: "builtin", label: t.components.builtin, count: builtinMissingCount },
                  ]}
                  items={groupedMissing.map(({ type, title, group, source }) => ({
                    id: type.name,
                    title,
                    group,
                    tab: source,
                    tag: source === "project" ? t.components.ofProject : t.components.builtin,
                    keywords: `${type.title.en} ${group}`,
                    icon: editor.iconOfComponent(type),
                  }))}
                  placeholder={t.components.add}
                  empty={t.components.noMore}
                  onPick={(component) => {
                    close();
                    add(component);
                  }}
                />
              )}
            </Popover>
          </div>
        )}
      </div>
    </div>
  );
}
