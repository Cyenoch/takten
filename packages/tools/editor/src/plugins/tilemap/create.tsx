import type { TilemapDef } from "@takten/tilemap";
import { useForm } from "@tanstack/react-form";
import { useLayoutEffect, useMemo, useRef, type RefObject } from "react";

import { imageSize, pendingKeysFor, t, useEditor, useFiles, useStore } from "../../client/api";
import {
  Button,
  FieldLabel,
  FieldRow,
  FormError,
  IconButton,
  issueText,
  Popover,
  TextInput,
} from "../../ui";
import { usePopoverOpen } from "../../ui/popover";
import {
  createLayerSchema,
  createTilesetSchema,
  idOf,
  submitLayerCreate,
  submitMapCreate,
  submitTilesetCreate,
  type DraftLease,
  type DraftSlot,
  type LayerDraft,
  type TilesetDraft,
} from "./createModel";
import { choiceType, Form, FormField, integerType, localField, PairField, SIDES } from "./forms";
import { MAP_SUFFIX, SET_SUFFIX, type LayerTarget } from "./model";

export { idOf };

const words = t.tilemap;
const IMAGE = { kind: "asset", asset: "texture", default: "" } as const;
const FOLDER = "maps/";
const DEFAULT_TILESET: TilesetDraft = {
  name: `${FOLDER}tiles`,
  texture: "",
  width: 16,
  height: 16,
};

/** Every tile set of the assets folder, as maps name it. */
export const useTilesets = () => useFiles(SET_SUFFIX);

/** Acquires a `Scope`-backed lease on `slot` while this form is mounted inside an open popover, releasing on close or unmount. */
function useDraftLease<T extends object>(
  slot: DraftSlot<T>,
  initial: T,
): {
  readonly leaseRef: RefObject<DraftLease<T> | null>;
  readonly edit: (next: T) => void;
} {
  const isPopoverOpen = usePopoverOpen();
  const latestValues = useRef<T>(initial);
  const leaseRef = useRef<DraftLease<T> | null>(null);
  useLayoutEffect(() => {
    if (!isPopoverOpen) return;
    const lease = slot.open(latestValues.current);
    leaseRef.current = lease;
    return () => {
      if (leaseRef.current === lease) leaseRef.current = null;
      lease.release();
    };
  }, [slot, isPopoverOpen]);
  const edit = (next: T) => {
    latestValues.current = next;
    leaseRef.current?.set(next);
  };
  return { leaseRef, edit };
}

export function NewTileset({ slot }: { readonly slot: DraftSlot<TilesetDraft> }) {
  return (
    <Popover label={words.newTileset} trigger={<Button icon="plus">{words.newTileset}</Button>}>
      {(close) => <TilesetForm close={close} slot={slot} />}
    </Popover>
  );
}

/** Standalone form bound to the plugin-owned tileset draft slot, for `fileKind.create.form`. */
export const tilesetForm = (slot: DraftSlot<TilesetDraft>) =>
  function AssetsTilesetForm({ close }: { readonly close: () => void }) {
    return <TilesetForm close={close} slot={slot} />;
  };

function TilesetForm({
  close,
  slot,
}: {
  readonly close: () => void;
  readonly slot: DraftSlot<TilesetDraft>;
}) {
  const editor = useEditor();
  const { leaseRef, edit: replaceDraft } = useDraftLease(slot, DEFAULT_TILESET);
  const pending = useStore(pendingKeysFor(editor).state, (state) => state.keys);
  const destinationOf = (name: string) => editor.assetFileOf(`${name.trim()}${SET_SUFFIX}`);
  const schema = useMemo(
    () => createTilesetSchema((path) => editor.connection.state.data.has(editor.assetFileOf(path))),
    [editor],
  );
  const form = useForm({
    defaultValues: DEFAULT_TILESET,
    validators: { onChange: schema },
    onSubmit: ({ value }) => {
      const cleaned = { ...value, name: value.name.trim() };
      return submitTilesetCreate(editor, leaseRef.current, cleaned, imageSize, close);
    },
  });
  const edit = (patch: Partial<TilesetDraft>) => {
    replaceDraft({ ...form.state.values, ...patch });
  };
  return (
    <Form
      onSubmit={() => {
        if (!form.state.isSubmitting) void form.handleSubmit();
      }}
      submit={
        <form.Subscribe
          selector={(state) => ({
            canSubmit: state.canSubmit,
            isSubmitting: state.isSubmitting,
            name: state.values.name,
            ready: state.values.name.trim() !== "" && state.values.texture !== "",
          })}
        >
          {({ canSubmit, isSubmitting, name, ready }) => (
            <Button
              look="primary"
              type="submit"
              disabled={!canSubmit || isSubmitting || !ready || pending.has(destinationOf(name))}
            >
              {words.create}
            </Button>
          )}
        </form.Subscribe>
      }
    >
      <form.Field name="name">
        {(field) => {
          const error = issueText(field.state.meta.errors);
          return (
            <>
              <FieldRow>
                <FieldLabel>{words.file}</FieldLabel>
                <TextInput
                  label={words.file}
                  value={field.state.value}
                  invalid={error !== null}
                  onBlur={field.handleBlur}
                  onChange={(next) => {
                    field.handleChange(next);
                    edit({ name: next });
                  }}
                />
              </FieldRow>
              <FormError message={error} />
            </>
          );
        }}
      </form.Field>
      <form.Field name="texture">
        {(field) => (
          <>
            <FormField
              type={IMAGE}
              field={localField(words.image, field.state.value, (texture) => {
                field.handleChange(texture);
                edit({ texture });
              })}
            />
            <FormError
              message={
                field.state.meta.isTouched || form.state.submissionAttempts > 0
                  ? issueText(field.state.meta.errors)
                  : null
              }
            />
          </>
        )}
      </form.Field>
      <form.Subscribe
        selector={(state) => ({ width: state.values.width, height: state.values.height })}
      >
        {({ width, height }) => (
          <PairField
            type={integerType(1, 4096)}
            label={words.tileSize}
            unit="px"
            axes={SIDES}
            fieldOf={(label, i) =>
              i === 0
                ? localField(label, width, (next) => {
                    form.setFieldValue("width", next);
                    edit({ width: next });
                  })
                : localField(label, height, (next) => {
                    form.setFieldValue("height", next);
                    edit({ height: next });
                  })
            }
          />
        )}
      </form.Subscribe>
    </Form>
  );
}

/** For a new map, or a layer of the map of `target`. */
export function NewLayer({
  target,
  slot,
}: {
  readonly target: LayerTarget | null;
  readonly slot: DraftSlot<LayerDraft>;
}) {
  const label = target ? words.newLayer : words.newMap;
  return (
    <Popover
      label={label}
      trigger={
        target ? <IconButton icon="plus" label={label} /> : <Button icon="plus">{label}</Button>
      }
    >
      {(close) => <LayerForm target={target} slot={slot} close={close} />}
    </Popover>
  );
}

function LayerForm({
  target,
  slot,
  close,
}: {
  readonly target: LayerTarget | null;
  readonly slot: DraftSlot<LayerDraft>;
  readonly close: () => void;
}) {
  const editor = useEditor();
  const tilesets = useTilesets();
  const initialValues: LayerDraft = {
    name: target ? "layer" : `${FOLDER}map`,
    tileset: target?.layer.tileset ?? tilesets[0] ?? "",
  };
  const { leaseRef, edit: replaceDraft } = useDraftLease(slot, initialValues);
  const pending = useStore(pendingKeysFor(editor).state, (state) => state.keys);
  const destinationOf = (name: string) =>
    target ? `${target.file}#${name.trim()}` : editor.assetFileOf(`${name.trim()}${MAP_SUFFIX}`);
  const schema = useMemo(
    () =>
      createLayerSchema({
        hasLayer: target
          ? (name) => {
              const map = editor.connection.state.data.get(target.file) as
                (TilemapDef & Record<string, unknown>) | undefined;
              return map?.layers.some((layer) => layer.name === name) ?? false;
            }
          : null,
        hasFile: (path) => editor.connection.state.data.has(editor.assetFileOf(path)),
      }),
    [editor, target],
  );
  const form = useForm({
    defaultValues: initialValues,
    validators: { onChange: schema },
    onSubmit: ({ value }) => {
      const cleaned = { ...value, name: value.name.trim() };
      if (target) return submitLayerCreate(editor, leaseRef.current, target, cleaned, close);
      const [selected] = editor.selected;
      const likeId = selected && "TileLayer" in selected.components ? selected.id : null;
      return submitMapCreate(editor, leaseRef.current, likeId, cleaned, close);
    },
  });
  const edit = (patch: Partial<LayerDraft>) => {
    replaceDraft({ ...form.state.values, ...patch });
  };
  return (
    <Form
      onSubmit={() => {
        if (!form.state.isSubmitting) void form.handleSubmit();
      }}
      submit={
        <form.Subscribe
          selector={(state) => ({
            canSubmit: state.canSubmit,
            isSubmitting: state.isSubmitting,
            name: state.values.name,
            ready: state.values.name.trim() !== "" && state.values.tileset !== "",
          })}
        >
          {({ canSubmit, isSubmitting, name, ready }) => (
            <Button
              look="primary"
              type="submit"
              disabled={!canSubmit || isSubmitting || !ready || pending.has(destinationOf(name))}
            >
              {words.create}
            </Button>
          )}
        </form.Subscribe>
      }
    >
      <form.Field name="name">
        {(field) => {
          const label = target ? words.name : words.file;
          const error = issueText(field.state.meta.errors);
          return (
            <>
              <FieldRow>
                <FieldLabel>{label}</FieldLabel>
                <TextInput
                  label={label}
                  value={field.state.value}
                  invalid={error !== null}
                  onBlur={field.handleBlur}
                  onChange={(next) => {
                    field.handleChange(next);
                    edit({ name: next });
                  }}
                />
              </FieldRow>
              <FormError message={error} />
            </>
          );
        }}
      </form.Field>
      <form.Field name="tileset">
        {(field) => (
          <>
            <FormField
              type={choiceType(tilesets)}
              field={localField(words.tileset, field.state.value, (tileset) => {
                field.handleChange(tileset);
                edit({ tileset });
              })}
            />
            <FormError
              message={
                field.state.meta.isTouched || form.state.submissionAttempts > 0
                  ? issueText(field.state.meta.errors)
                  : null
              }
            />
          </>
        )}
      </form.Field>
    </Form>
  );
}
