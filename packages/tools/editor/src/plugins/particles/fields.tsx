import type { Curve, ColorStop } from "@takten/tween";
import type { ParticleValue } from "@takten/particles";
import type { JsonValue } from "@takten/scene";
import * as stylex from "@stylexjs/stylex";
import { useState, type ReactNode } from "react";

import {
  AssetField,
  Field,
  isPictureAsset,
  t,
  useEditor,
  useExtensions,
  useFiles,
  useSession,
} from "../../client/api";
import {
  AxisField,
  CurveInput,
  FieldLabel,
  FieldList,
  FieldRow,
  GradientInput,
  IconButton,
  NumberField,
  Pair,
  Section,
  Select,
  type Drag,
} from "../../ui";
import { space } from "../../ui/tokens.stylex";
import { partsOf, valueOf, type EffectEditing, type Path, type ValueParts } from "./model";
import { AXES, unitOf } from "./names";

const words = t.particles;
/** Back to the start, or to the default. */
export const BACK = { path: "M3 8a5 5 0 1 0 1.6-3.7M3 2.5v3h3" };
const RANGE = { path: "M2.5 4.5v7M13.5 4.5v7M2.5 8h11" };
const CURVE = { path: "M2.5 12.5c5 0 4-9 11-9" };
const FAR = 100000;
const DEGREES = { scale: 180 / Math.PI, unit: "°" } as const;

const styles = stylex.create({
  wide: { paddingBlock: space.s },
  item: { paddingBlock: space.s },
  end: { justifySelf: "end" },
});

/** What a number of the file may be, and how it is shown. */
export interface NumberLook {
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly integer?: boolean;
  readonly unit?: string;
  /** Radians in the file, degrees on screen. */
  readonly angle?: boolean;
}

function lookOf(
  path: Path,
  { min = -FAR, max = FAR, step, integer = false, angle = false, unit = unitOf(path) }: NumberLook,
) {
  return {
    min,
    max,
    integer,
    step: step ?? (angle ? Math.PI / 180 : integer ? 1 : 0.1),
    ...(unit !== undefined && { unit }),
    ...(angle && DEGREES),
  };
}

const mapped = <A, B>(drag: Drag<A>, change: (value: B) => A): Drag<B> => ({
  ...drag,
  update: (value) => drag.update(change(value)),
});

/** A part of the panel. With `toggle` it is there only while the file has it. */
export function Group({
  title,
  toggle,
  startsOpen = true,
  children,
}: {
  readonly title: string;
  readonly toggle?: { readonly label?: string; readonly on: boolean; onChange(on: boolean): void };
  readonly startsOpen?: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(startsOpen);
  const isOff = toggle?.on === false;
  return (
    <Section
      title={title}
      open={open && !isOff}
      actions={
        toggle && (
          <IconButton
            small
            icon={toggle.on ? "close" : "plus"}
            label={toggle.label ?? `${toggle.on ? words.remove : words.add} ${title}`}
            onClick={() => {
              setOpen(true);
              toggle.onChange(!toggle.on);
            }}
          />
        )
      }
      onToggle={setOpen}
    >
      {!isOff && <FieldList>{children}</FieldList>}
    </Section>
  );
}

function Reset({ editing, path }: { readonly editing: EffectEditing; readonly path: Path }) {
  if (editing.get(path) === undefined) return null;
  return (
    <IconButton
      small
      icon={BACK}
      label={words.reset}
      onClick={() => editing.set(path, undefined)}
    />
  );
}

interface FieldProps {
  readonly editing: EffectEditing;
  readonly path: Path;
  readonly label: string;
}

/** One number. Without `fallback` the file has to say it, or the game works it out. */
export function NumberRow({
  editing,
  path,
  label,
  fallback,
  required = false,
  ...look
}: FieldProps & NumberLook & { readonly fallback?: number; readonly required?: boolean }) {
  return (
    <FieldRow actions={!required && <Reset editing={editing} path={path} />}>
      <NumberField
        label={label}
        value={(editing.get(path) as number | undefined) ?? fallback}
        placeholder={words.auto}
        {...lookOf(path, look)}
        onChange={(value) => editing.set(path, value)}
        onDrag={() => editing.drag(path)}
      />
    </FieldRow>
  );
}

/** Two numbers on one line that have to be in the file. */
export function PairRow({
  editing,
  paths,
  label,
  axes = AXES,
  least = [-FAR, -FAR],
  actions,
}: Omit<FieldProps, "path"> & {
  readonly paths: readonly [Path, Path];
  readonly axes?: readonly [string, string];
  readonly least?: readonly [number, number];
  readonly actions?: ReactNode;
}) {
  return (
    <FieldRow actions={actions}>
      <FieldLabel unit={unitOf(paths[0])}>{label}</FieldLabel>
      <Pair>
        {paths.map((path, i) => (
          <AxisField
            key={axes[i]}
            axis={axes[i] as string}
            label={`${label} ${axes[i]}`}
            value={editing.get(path) as number}
            {...lookOf(path, { step: 1, min: least[i] as number })}
            onChange={(value) => editing.set(path, value)}
            onDrag={() => editing.drag(path)}
          />
        ))}
      </Pair>
    </FieldRow>
  );
}

/** A pair of which the file may say nothing, so that both are written together. */
export function VectorRow({ editing, path, label }: FieldProps) {
  const pair = (editing.get(path) as readonly number[] | undefined) ?? [0, 0];
  return (
    <FieldRow actions={<Reset editing={editing} path={path} />}>
      <FieldLabel unit={unitOf(path)}>{label}</FieldLabel>
      <Pair>
        {AXES.map((axis, i) => (
          <AxisField
            key={axis}
            axis={axis}
            label={`${label} ${axis}`}
            value={pair[i]}
            {...lookOf(path, { step: 1 })}
            onChange={(value) => editing.set(path, pair.with(i, value))}
            onDrag={() => mapped(editing.drag(path), (value: number) => pair.with(i, value))}
          />
        ))}
      </Pair>
    </FieldRow>
  );
}

/** The angle of a pair that is a direction. Unlike its x and y, an angle is never "nowhere". */
export function DirectionRow({ editing, path, label }: FieldProps) {
  const [x = 0, y = 0] = (editing.get(path) as readonly number[] | undefined) ?? [];
  const pairOf = (angle: number) =>
    [Math.cos(angle), Math.sin(angle)].map((n) => Number(n.toFixed(6)));
  return (
    <FieldRow>
      <NumberField
        label={label}
        value={Math.atan2(y, x)}
        {...lookOf(path, { angle: true })}
        onChange={(angle) => editing.set(path, pairOf(angle))}
        onDrag={() => mapped(editing.drag(path), pairOf)}
      />
    </FieldRow>
  );
}

const FLAG = { kind: "boolean", default: false } as const;

export function FlagRow({
  editing,
  path,
  label,
  fallback = false,
}: FieldProps & { readonly fallback?: boolean }) {
  return (
    <FieldRow actions={<Reset editing={editing} path={path} />}>
      <Field type={FLAG} field={editing.field(label, path, fallback)} />
    </FieldRow>
  );
}

export function OptionRow<T extends string>({
  label,
  value,
  titles,
  onChange,
}: {
  readonly label: string;
  readonly value: T;
  readonly titles: Readonly<Record<T, string>>;
  onChange(value: T): void;
}) {
  const items = (Object.keys(titles) as T[]).map((name) => ({ value: name, title: titles[name] }));
  return (
    <FieldRow>
      <FieldLabel>{label}</FieldLabel>
      <Select<T> label={label} value={value} items={items} onChange={onChange} />
    </FieldRow>
  );
}

/** A file of the assets folder, by the name the game uses. */
export function FileRow({
  asset,
  label,
  value,
  files,
  none = null,
  actions,
  onChange,
}: {
  readonly asset: string;
  readonly label: string;
  readonly value: string | undefined;
  /** By default every one of the kind. */
  readonly files?: readonly string[];
  /** What the row says and offers for no file; null if there has to be one. */
  readonly none?: string | null;
  readonly actions?: ReactNode;
  onChange(path: string | undefined): void;
}) {
  const fileKinds = useExtensions((state) => state.fileKinds);
  const set = (path: JsonValue) => onChange(path === "" ? undefined : String(path));
  return (
    <FieldRow stacked={isPictureAsset(fileKinds, asset)} actions={actions}>
      <FieldLabel>{label}</FieldLabel>
      <AssetField
        asset={asset}
        field={{ label, value: value ?? "", readOnly: false, set }}
        none={none}
        {...(files && { files })}
      />
    </FieldRow>
  );
}

/** Something that is in the effect itself or in a file that several share. */
function Shared<T extends readonly unknown[]>({
  asset,
  value,
  fallback,
  onChange,
  children,
}: {
  readonly asset: "curve" | "gradient";
  readonly value: T | string;
  readonly fallback: T;
  onChange(value: T | string): void;
  readonly children: (own: T, readOnly: boolean) => ReactNode;
}) {
  const editor = useEditor();
  const files = useFiles(`.${asset}.json`);
  const data = useSession((state) => state.data);
  const isFile = typeof value === "string";
  const own = isFile ? ((data.get(editor.assetFileOf(value)) as T | undefined) ?? fallback) : value;
  return (
    <div {...stylex.props(styles.wide)}>
      <FieldList>
        {(isFile || files.length > 0) && (
          <FileRow
            asset={asset}
            label={words.source}
            value={isFile ? value : undefined}
            none={words.own}
            onChange={(path) => onChange(path ?? own)}
          />
        )}
        {children(own, isFile)}
      </FieldList>
    </div>
  );
}

const CURVE_WORDS = {
  time: words.time,
  value: words.value,
  ease: words.ease,
  easeOf: t.easing,
  noEase: words.noMatch,
};
const GRADIENT_WORDS = { time: words.time, color: words.stopColor, alpha: words.stopAlpha };
const FULL: Curve = [{ t: 0, v: 1 }];
const FADING: Curve = [
  { t: 0, v: 1 },
  { t: 1, v: 0 },
];
const WHITE: readonly ColorStop[] = [{ t: 0, color: "#ffffff" }];

function CurveRows({
  label,
  value,
  onChange,
  onDrag,
}: {
  readonly label: string;
  readonly value: Curve | string;
  onChange(value: Curve | string): void;
  onDrag(): Drag<Curve>;
}) {
  return (
    <Shared asset="curve" value={value} fallback={FULL} onChange={onChange}>
      {(own, readOnly) => (
        <CurveInput
          label={label}
          words={CURVE_WORDS}
          value={own}
          readOnly={readOnly}
          onChange={onChange}
          onDrag={onDrag}
        />
      )}
    </Shared>
  );
}

/** A `ParticleValue`: a number, a random one for each particle, or either with a curve over its life. */
export function ValueRows({
  editing,
  path,
  label,
  fallback,
  curve = true,
  required = false,
  ...look
}: FieldProps &
  NumberLook & {
    readonly fallback: number;
    readonly curve?: boolean;
    readonly required?: boolean;
  }) {
  const parts = partsOf((editing.get(path) as ParticleValue | undefined) ?? fallback);
  const number = (name: "min" | "max") => ({
    value: parts[name],
    ...lookOf(path, look),
    onChange: (value: number) => editing.set(path, valueOf({ ...parts, [name]: value })),
    onDrag: () =>
      mapped(editing.drag(path), (value: number) => valueOf({ ...parts, [name]: value })),
  });
  const toggle = (name: "max" | "curve", on: ValueParts["curve"] | number) =>
    editing.set(path, valueOf({ ...parts, [name]: parts[name] === undefined ? on : undefined }));
  return (
    <>
      <FieldRow
        actions={!required && <Reset editing={editing} path={path} />}
        tools={
          <>
            <IconButton
              small
              icon={RANGE}
              label={words.range}
              pressed={parts.max !== undefined}
              onClick={() => toggle("max", parts.min)}
            />
            {curve && (
              <IconButton
                small
                icon={CURVE}
                label={words.curve}
                pressed={parts.curve !== undefined}
                onClick={() => toggle("curve", FADING)}
              />
            )}
          </>
        }
      >
        <NumberField label={label} {...number("min")} />
      </FieldRow>
      {parts.max !== undefined && (
        <FieldRow>
          <NumberField label={words.highest(label)} {...number("max")} />
        </FieldRow>
      )}
      {parts.curve !== undefined && (
        <CurveRows
          label={`${label} ${words.curve}`}
          value={parts.curve}
          onChange={(next) =>
            editing.set(path, valueOf({ ...parts, curve: next as ValueParts["curve"] }))
          }
          onDrag={() =>
            mapped(editing.drag(path), (next: Curve) => valueOf({ ...parts, curve: next }))
          }
        />
      )}
    </>
  );
}

/** Something that can be left out, with its own rows once it is there. */
function Optional({
  editing,
  path,
  label,
  initial,
  children,
}: FieldProps & { readonly initial: unknown; readonly children: ReactNode }) {
  const isOn = editing.get(path) !== undefined;
  return (
    <>
      <FieldRow>
        <Field
          type={FLAG}
          field={{
            label,
            value: isOn,
            readOnly: false,
            set: (on) => editing.set(path, on ? initial : undefined),
            drag: () => editing.drag(path),
          }}
        />
      </FieldRow>
      {isOn && children}
    </>
  );
}

export function GradientRows({ editing, path, label }: FieldProps) {
  const value = editing.get(path) as readonly ColorStop[] | string | undefined;
  return (
    <Optional editing={editing} path={path} label={label} initial={WHITE}>
      <Shared
        asset="gradient"
        value={value ?? WHITE}
        fallback={WHITE}
        onChange={(next) => editing.set(path, next)}
      >
        {(own, readOnly) => (
          <GradientInput
            label={label}
            words={GRADIENT_WORDS}
            value={own}
            readOnly={readOnly}
            onChange={(next) => editing.set(path, next)}
            onDrag={() => editing.drag(path)}
          />
        )}
      </Shared>
    </Optional>
  );
}

export function OptionalCurve({ editing, path, label }: FieldProps) {
  const value = editing.get(path) as Curve | string | undefined;
  return (
    <Optional editing={editing} path={path} label={label} initial={FADING}>
      <CurveRows
        label={label}
        value={value ?? FADING}
        onChange={(next) => editing.set(path, next)}
        onDrag={() => editing.drag(path)}
      />
    </Optional>
  );
}

/** The last row of a list. */
export function AddRow({ title, onClick }: { readonly title: string; onClick(): void }) {
  return (
    <FieldRow>
      <FieldLabel>{title}</FieldLabel>
      <span {...stylex.props(styles.end)}>
        <IconButton small icon="plus" label={`${words.add} ${title}`} onClick={onClick} />
      </span>
    </FieldRow>
  );
}

/** The things of a list, each with its own rows. */
export function Items<T>({
  editing,
  path,
  title,
  initial,
  children,
}: {
  readonly editing: EffectEditing;
  readonly path: Path;
  readonly title: string;
  readonly initial: T;
  readonly children: (item: T, path: Path) => ReactNode;
}) {
  const items = (editing.get(path) as readonly T[] | undefined) ?? [];
  const write = (next: readonly T[]) => editing.set(path, next.length === 0 ? undefined : next);
  return (
    <>
      {items.map((item, i) => (
        <div key={i} {...stylex.props(styles.item)}>
          <FieldList>
            <FieldRow>
              <FieldLabel>{`${title} ${i + 1}`}</FieldLabel>
              <span {...stylex.props(styles.end)}>
                <IconButton
                  small
                  icon="close"
                  label={`${words.remove} ${title} ${i + 1}`}
                  onClick={() => write(items.toSpliced(i, 1))}
                />
              </span>
            </FieldRow>
            {children(item, [...path, String(i)])}
          </FieldList>
        </div>
      ))}
      <AddRow title={title} onClick={() => write([...items, items.at(-1) ?? initial])} />
    </>
  );
}
