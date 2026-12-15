import type { ClipDoc, KeyRef, SpriteTrackDoc, TrackRef } from "@takten/animation/documents";
import { insertKey } from "@takten/animation/documents";
import { LOOP_MODES, parseTrackPath, type TrackPath } from "@takten/animation/editing";
import { AnimationPlayer } from "@takten/animation";
import { isObject, jsonEqual, own, type JsonObject, type JsonValue } from "@takten/scene";
import type { ScalarFieldType } from "@takten/scene";
import { type EaseName } from "@takten/tween";
import * as stylex from "@stylexjs/stylex";
import { memo } from "react";

import {
  AssetField,
  Field,
  isPictureAsset,
  isPictureFieldType,
  SheetRows,
  t,
  useEditor,
  useExtensions,
  useStore,
  type FieldBinding,
} from "../../client/api";
import {
  Choice,
  FieldLabel,
  FieldList,
  FieldRow,
  NumberField,
  Select,
  shared,
  type Drag,
} from "../../ui";
import { color, size, space } from "../../ui/tokens.stylex";
import { USUAL_RATE, rangeOf, type ClipEditing } from "./editing";
import { isImported, keyAt, keyEaseInfo, pictureRate, timesOf, withPictures } from "./model";
import type { ClipRow } from "./rows";

const words = t.animation;

const styles = stylex.create({
  title: {
    display: "block",
    marginTop: space.l,
    paddingBlock: space.s,
    color: color.muted,
    fontSize: size.small,
  },
});

const Title = ({ children }: { readonly children: string }) => (
  <span {...stylex.props(styles.title)}>{children}</span>
);

/** For what cannot be dragged now. */
const IDLE: Drag<number> = { update() {}, commit() {}, bail() {} };

/** The value without its ease. */
const plain = (key: JsonValue | undefined): JsonValue | undefined =>
  isObject(key) ? own(key, "value") : key;

/** The same change for every key. */
const eachKey = (
  doc: ClipDoc,
  keys: readonly KeyRef[],
  change: (key: JsonValue | undefined) => JsonValue,
): ClipDoc => keys.reduce((now, ref) => insertKey(now, ref, change(keyAt(now, ref))), doc);

function SecondsField({
  label,
  value,
  step,
  readOnly = false,
  onDrag,
}: {
  readonly label: string;
  readonly value: number;
  readonly step: number;
  readonly readOnly?: boolean;
  onDrag(): Drag<number> | null;
}) {
  return (
    <FieldRow>
      <NumberField
        label={label}
        unit={words.second}
        value={value}
        min={0}
        max={3600}
        step={step}
        readOnly={readOnly}
        onDrag={() => onDrag() ?? IDLE}
        onChange={(next) => {
          const drag = onDrag();
          drag?.update(next);
          drag?.commit();
        }}
      />
    </FieldRow>
  );
}

/** What is selected in the time line, and the clip itself. */
export const ClipFields = memo(function ClipFields({
  editing,
  doc,
  row,
}: {
  readonly editing: ClipEditing;
  readonly doc: ClipDoc;
  readonly row: ClipRow | undefined;
}) {
  const keys = useStore(editing.state, (state) => state.keys);
  const [track, ...others] = row?.tracks ?? [];
  return (
    <>
      {keys.length > 0 && <KeyFields editing={editing} doc={doc} keys={keys} />}
      {track && others.length === 0 && <TrackFields editing={editing} doc={doc} track={track} />}
      <Title>{words.clip}</Title>
      <FieldList>
        <SecondsField
          label={words.duration}
          value={editing.length}
          step={editing.stepDt}
          readOnly={doc.imported !== undefined}
          onDrag={() => editing.dragLength()}
        />
        <FieldRow>
          <FieldLabel>{words.loop}</FieldLabel>
          <Select
            label={words.loop}
            value={doc.loop ?? "none"}
            items={LOOP_MODES.map((value) => ({ value, title: words.loops[value] }))}
            disabled={doc.imported !== undefined}
            onChange={(loop) =>
              editing.set("clip.loop", (now) => {
                const { loop: _, ...rest } = now;
                return loop === "none" ? rest : { ...rest, loop };
              })
            }
          />
        </FieldRow>
      </FieldList>
    </>
  );
});

function KeyFields({
  editing,
  doc,
  keys,
}: {
  readonly editing: ClipEditing;
  readonly doc: ClipDoc;
  readonly keys: readonly KeyRef[];
}) {
  const [first] = keys;
  if (!first) return null;
  // What an import wrote stays as it is, also if other keys are selected with it.
  const editable = keys.filter((ref) => !isImported(doc, ref));
  const isFixed = editable.length === 0;
  const [from, to] = rangeOf(isFixed ? keys : editable);
  const move = (): Drag<number> | null => {
    const drag = editing.dragKeys();
    return drag && { ...drag, update: (next) => drag.move(next - from) };
  };
  const scale = (): Drag<number> | null => {
    const drag = editing.dragKeys();
    return drag && { ...drag, update: (next) => drag.scale(from, next / (to - from)) };
  };
  return (
    <>
      <Title>{keys.length === 1 ? words.key : words.keys(keys.length)}</Title>
      <FieldList>
        {!isFixed && (
          <SecondsField
            label={to > from ? words.from : words.time}
            value={from}
            step={editing.stepDt}
            onDrag={move}
          />
        )}
        {!isFixed && to > from && (
          <SecondsField
            label={words.duration}
            value={to - from}
            step={editing.stepDt}
            onDrag={scale}
          />
        )}
        <PropertyFields
          editing={editing}
          doc={doc}
          keys={isFixed ? keys : editable}
          readOnly={isFixed}
        />
        {keys.length === 1 && first.section !== "tracks" && (
          <MomentFields editing={editing} doc={doc} at={first} />
        )}
      </FieldList>
    </>
  );
}

const easeTitle = (ease: string): string =>
  ease in words.eases ? words.eases[ease as keyof typeof words.eases] : t.easing(ease as EaseName);

/** Value and ease of keys of property tracks. */
function PropertyFields({
  editing,
  doc,
  keys,
  readOnly,
}: {
  readonly editing: ClipEditing;
  readonly doc: ClipDoc;
  readonly keys: readonly KeyRef[];
  readonly readOnly: boolean;
}) {
  const fileKinds = useExtensions((state) => state.fileKinds);
  const paths = keys.map((ref) =>
    ref.section === "tracks" ? parseTrackPath(ref.id) : undefined,
  ) as readonly (TrackPath | undefined)[];
  const [path] = paths;
  if (!path || paths.includes(undefined)) return null;
  const types = paths.map((at) => editing.typeOf(at as TrackPath));
  const [type] = types;
  const isSame = type !== undefined && types.every((other) => other === type);
  const values = keys.map((ref) => plain(keyAt(doc, ref)) as JsonValue);
  const [value] = values;
  const withValue = (now: ClipDoc, next: JsonValue) =>
    eachKey(now, keys, (key) => (isObject(key) ? { ...key, value: next } : next));
  const label = editing.editor.registry.get(path.component)?.labels.get(path.field);
  const field: FieldBinding = {
    label: words.value,
    hint: keys[0]?.id ?? "",
    unit: label?.unit?.en ?? null,
    titles: label?.enumTitles,
    value: values.every((other) => jsonEqual(other, value as JsonValue)) ? value : undefined,
    readOnly,
    set: (next) => editing.set("clip.value", (now) => withValue(now, next)),
    drag: () => editing.drag("clip.value", withValue),
  };
  const easeInfo = readOnly ? null : keyEaseInfo(doc, keys, (p) => editing.typeOf(p));
  return (
    <>
      {isSame && (
        <FieldRow stacked={isPictureFieldType(fileKinds, type as ScalarFieldType)}>
          <Field type={type as ScalarFieldType} field={field} />
        </FieldRow>
      )}
      {easeInfo !== null && (
        <FieldRow>
          <FieldLabel>{words.ease}</FieldLabel>
          <Choice
            label={words.ease}
            shown={easeInfo.current === null ? t.components.mixed : easeTitle(easeInfo.current)}
            muted={easeInfo.current === null}
            items={easeInfo.options.map((id) => ({ id, title: easeTitle(id), keywords: id }))}
            first={easeInfo.options
              .slice(0, 14)
              .map((id) => ({ id, title: easeTitle(id), keywords: id }))}
            empty={t.entities.noMatch}
            current={easeInfo.current ?? ""}
            onPick={(next) => editing.setEase(easeInfo.keys, next)}
          />
        </FieldRow>
      )}
    </>
  );
}

const typeFor = (value: unknown): ScalarFieldType | undefined => {
  if (typeof value === "boolean") return { kind: "boolean", default: value };
  if (typeof value === "number") return { kind: "number", default: value, min: -1e9, max: 1e9 };
  return typeof value === "string" ? { kind: "asset", asset: "string", default: "" } : undefined;
};
const numberBetween = (min: number, max: number, value: number, step: number): ScalarFieldType => ({
  kind: "number",
  default: value,
  min,
  max,
  step,
});

/** What happens at a moment. */
function MomentFields({
  editing,
  doc,
  at,
}: {
  readonly editing: ClipEditing;
  readonly doc: ClipDoc;
  readonly at: KeyRef;
}) {
  const { project } = useEditor();
  const fileKinds = useExtensions((state) => state.fileKinds);
  const key = keyAt(doc, at);
  if (key === undefined) return null;
  const put = (value: JsonValue) => (now: ClipDoc) => insertKey(now, at, value);
  const file = (
    label: string,
    asset: string,
    value: string,
    set: (path: string) => JsonValue,
    none: string | null = null,
  ) => (
    <FieldRow key={label} stacked={isPictureAsset(fileKinds, asset)}>
      <FieldLabel>{label}</FieldLabel>
      <AssetField
        asset={asset}
        none={none}
        field={{
          label,
          titles: undefined,
          value,
          readOnly: false,
          set: (path) => editing.set("clip.value", put(set(String(path)))),
        }}
      />
    </FieldRow>
  );
  const fields = (
    values: JsonObject,
    of: readonly (readonly [name: string, label: string, type: ScalarFieldType])[],
  ) =>
    of.map(([name, label, type]) => (
      <FieldRow key={name}>
        <Field
          type={type}
          field={{
            label,
            value: own(values, name) ?? type.default,
            readOnly: false,
            set: (next) => editing.set("clip.value", put({ ...values, [name]: next })),
            drag: () =>
              editing.drag("clip.value", (now, next) =>
                insertKey(now, at, { ...values, [name]: next }),
              ),
          }}
        />
      </FieldRow>
    ));
  switch (at.section) {
    case "events": {
      const name = doc.events?.[at.id]?.event;
      const sample = project.animationEvents.find((event) => event.name === name)?.factory() ?? {};
      const known = Object.entries(sample).flatMap(([field, value]) => {
        const type = field === "entity" ? undefined : typeFor(value);
        return type ? [[field, field, type] as const] : [];
      });
      return fields(isObject(key) ? key : {}, known);
    }
    case "markers":
      return (
        <FieldRow>
          <Field
            type={{ kind: "asset", asset: "string", default: "" }}
            field={{
              label: words.marker,
              value: key,
              readOnly: false,
              set: (value) => editing.set("clip.value", put(value)),
              drag: () => editing.drag("clip.value", (now, value) => insertKey(now, at, value)),
            }}
          />
        </FieldRow>
      );
    case "sounds": {
      const values = isObject(key) ? key : { sound: key };
      return [
        file(words.sound, "sound", String(own(values, "sound")), (sound) => ({ ...values, sound })),
        fields(values, [
          ["volume", words.volume, numberBetween(0, 4, 1, 0.05)],
          ["pitch", words.pitch, numberBetween(0.01, 4, 1, 0.05)],
        ]),
      ];
    }
    case "effects":
      return file(words.effect, "particle", String(key), (path) => path);
    case "clips":
      return file(words.titles.clip, "animation", String(key), (path) => path, words.stopClip);
    case "sprites": {
      const values = key as unknown as SpriteTrackDoc["keys"][number];
      return fields(values, [
        ["sequence", words.sequence, { kind: "asset", asset: "sequence", default: "" }],
        ["fps", words.rate, numberBetween(0, 120, USUAL_RATE, 1)],
        ["loop", words.loop, { kind: "boolean", default: false }],
      ]);
    }
    case "tracks":
      return null;
  }
}

/** What belongs to the whole track that the keyboard is on. */
function TrackFields({
  editing,
  doc,
  track,
}: {
  readonly editing: ClipEditing;
  readonly doc: ClipDoc;
  readonly track: TrackRef;
}) {
  const path = track.section === "tracks" ? parseTrackPath(track.id) : undefined;
  if (isImported(doc, track)) {
    return (
      <>
        <Title>{words.track}</Title>
        <p {...shared.muted}>{words.imported}</p>
      </>
    );
  }
  if (path?.component === "Sprite" && path.field === "texture") {
    return <PictureFields editing={editing} doc={doc} id={track.id} />;
  }
  if (path) return null;
  const { section, id } = track;
  const of = own(doc[section] as never, id) as { readonly part?: string } | undefined;
  const open = editing.editor.document;
  const parts = [...editing.parts].filter(
    ([, entity]) =>
      section !== "clips" ||
      (open.kind === "ok" &&
        AnimationPlayer.name in (open.resolved.entities.get(entity)?.components ?? {})),
  );
  const part = of?.part ?? "";
  const names = [...new Set([...parts.map(([name]) => name), part])];
  return (
    <>
      <Title>{words.track}</Title>
      <FieldList>
        <FieldRow>
          <FieldLabel>{words.part}</FieldLabel>
          <Select
            label={words.part}
            value={part}
            items={names.map((value) => ({ value, title: value === "" ? words.self : value }))}
            onChange={(next) =>
              editing.set("clip.part", (now) => ({
                ...now,
                [section]: { ...now[section], [id]: { ...of, part: next } },
              }))
            }
          />
        </FieldRow>
      </FieldList>
    </>
  );
}

function PictureFields({
  editing,
  doc,
  id,
}: {
  readonly editing: ClipEditing;
  readonly doc: ClipDoc;
  readonly id: string;
}) {
  const ref = { section: "tracks", id } as const;
  const times = timesOf(doc, ref);
  const pictures = times.map((time) => String(plain(keyAt(doc, { ...ref, time }))));
  const [start = 0] = times;
  const rate = times.length > 1 ? pictureRate(times) : USUAL_RATE;
  const isOneImage = new Set(pictures.map((picture) => picture.split("#")[0])).size === 1;
  const withRate = (now: ClipDoc, next: number) => withPictures(now, id, start, pictures, next);
  const withCut = (now: ClipDoc, next: readonly string[]) =>
    withPictures(now, id, start, next, rate ?? USUAL_RATE);
  return (
    <>
      <Title>{words.sections.sprites}</Title>
      <FieldList>
        {isOneImage && (
          <SheetRows
            textures={pictures}
            onChange={(next) => editing.set("clip.cut", (now) => withCut(now, next))}
            onDrag={() => editing.drag("clip.cut", withCut)}
          />
        )}
        {times.length > 1 && (
          <FieldRow>
            <NumberField
              label={words.rate}
              value={rate}
              placeholder={t.sheet.uneven}
              min={0.1}
              max={120}
              step={1}
              onChange={(next) => editing.set("clip.rate", (now) => withRate(now, next))}
              onDrag={() => editing.drag("clip.rate", withRate)}
            />
          </FieldRow>
        )}
      </FieldList>
    </>
  );
}
