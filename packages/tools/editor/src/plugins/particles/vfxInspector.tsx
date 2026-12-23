import * as stylex from "@stylexjs/stylex";
import { KEY_EASES } from "@takten/animation/editing";
import {
  allowedChannels,
  VFX_CHANNELS,
  type VfxChannel,
  type VfxLayer,
  type VfxSpace,
} from "@takten/animation/vfx";
import { particleRecipeEntries } from "@takten/particles/authoring";
import { useState, type ReactElement } from "react";

import {
  assetsOfKind,
  openCodeLocation,
  useEditor,
  useStore,
  type EditorService,
} from "../../client/api";
import { vfx as words } from "../../client/messages/vfx";
import {
  Checkbox,
  Choice,
  ColorInput,
  FieldLabel,
  FieldRow,
  IconButton,
  NumberField,
  Select,
  TextInput,
  useDraft,
  type Drag,
  type PickerItem,
  shared,
} from "../../ui";
import { color, space, size } from "../../ui/tokens.stylex";
import { FileRow, Group } from "./fields";
import { frameAt, setFrame, type Frame } from "./vfxEditing";
import type { Transport } from "./vfxPreview";

type Source = VfxLayer["source"];
type SourceKind = "particle" | "program" | "recipe" | "model" | "plane" | "billboard";
type Option = PickerItem & { source: Source };
const styles = stylex.create({
  cost: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.m,
    fontSize: size.small,
    paddingInline: size.inset,
    paddingBlock: space.xs,
  },
  drops: { color: color.error },
});

function nameOf(source: Source): [SourceKind, string] {
  if ("program" in source) return ["program", source.program.library ?? source.program.id];
  if ("recipe" in source) return ["recipe", source.recipe];
  if ("particle" in source) return ["particle", source.particle];
  if ("model" in source) return ["model", source.model];
  if ("plane" in source) return ["plane", source.plane];
  return [
    "billboard",
    typeof source.billboard === "string" ? source.billboard : source.billboard.frames[0]!,
  ];
}

export function sourceOptions(editor: EditorService, space: VfxSpace) {
  const items: Option[] = [];
  const add = (source: Source) => {
    const [kind, path] = nameOf(source);
    items.push({
      source,
      id: kind + ":" + path,
      title: path,
      group: words[kind],
      keywords: words[kind],
      ...(kind === "recipe" ? { icon: "particles" as const } : { fileIconPath: path }),
      ...((kind === "plane" || kind === "billboard") && { picture: editor.assetUrl(path) }),
    });
  };
  if (space === "spatial") {
    for (const model of assetsOfKind(editor, "model3d")) add({ model });
    const textures = assetsOfKind(editor, "texture");
    for (const plane of textures) add({ plane });
    for (const billboard of textures) add({ billboard });
  } else {
    const effects = editor.project.particleEffects;
    if (effects) for (const [recipe] of particleRecipeEntries(effects)) add({ recipe });
    for (const particle of assetsOfKind(editor, "particle")) add({ particle });
  }
  return items;
}

export function SourcePicker({
  items,
  space,
  source,
  onPick,
  trigger,
}: {
  items: Option[];
  space: VfxSpace;
  source?: Source;
  onPick: (source: Source) => void;
  trigger?: ReactElement;
}) {
  const [kind, path] = source ? nameOf(source) : ["", ""];
  return (
    <Choice
      label={source ? words.source : words.add}
      shown={source ? words[kind as SourceKind] + " · " + path : words.add}
      {...(trigger && { trigger })}
      title={path}
      items={items}
      current={kind + ":" + path}
      empty={space === "planar" ? words.noSource : words.noImage}
      onPick={(id) => onPick(items.find((item) => item.id === id)!.source)}
    />
  );
}

export function Text({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const { input } = useDraft(value, onChange);
  return (
    <FieldRow>
      <FieldLabel>{label}</FieldLabel>
      <TextInput label={label} {...input} />
    </FieldRow>
  );
}

export function NumberEdit({
  label,
  value,
  onChange,
  min = -Infinity,
  max = Infinity,
  integer = false,
  unit = "",
}: {
  label: string;
  value: number;
  onChange(value: number): void;
  min?: number;
  max?: number;
  integer?: boolean;
  unit?: string;
}) {
  const [draft, setDraft] = useState<number>();
  return (
    <FieldRow>
      <NumberField
        label={label}
        value={draft ?? value}
        min={min}
        max={max}
        integer={integer}
        unit={unit}
        step={integer ? 1 : 0.05}
        cancelOnCaptureLoss
        onChange={onChange}
        onDrag={() => {
          let current = value;
          return {
            update(next) {
              current = next;
              setDraft(next);
            },
            bail() {
              setDraft(undefined);
            },
            commit() {
              setDraft(undefined);
              if (current !== value) onChange(current);
            },
          };
        }}
      />
    </FieldRow>
  );
}

export interface LayerEditor {
  layer: VfxLayer;
  space: VfxSpace;
  items: Option[];
  channel: VfxChannel;
  frameTime: number | undefined;
  setChannel(channel: VfxChannel): void;
  moveKey(time: number): void;
  dragKey(): Drag<number>;
  addKey(): void;
  removeKey(): void;
  change(layer: VfxLayer): void;
  drag<T>(apply: (value: T) => VfxLayer): Drag<T>;
}

function KeyFields({
  layer,
  channel,
  frameTime,
  setChannel,
  change,
  drag,
  moveKey,
  dragKey,
  addKey,
  removeKey,
}: LayerEditor) {
  const options = allowedChannels(layer.source);
  const frame = frameTime === undefined ? undefined : frameAt(layer, channel, frameTime);
  const bounded = channel === "opacity" || channel === "cutoff";
  const update = (patch: Partial<Frame>) =>
    setFrame(layer, channel, frameTime!, { ...frame!, ...patch });
  return (
    <Group title={words.channels}>
      <FieldRow
        tools={
          <IconButton
            icon="plus"
            label={words.addKey}
            disabled={!options.includes(channel)}
            onClick={addKey}
          />
        }
      >
        <FieldLabel>{words.channel}</FieldLabel>
        <Select
          label={words.channel}
          value={channel}
          items={VFX_CHANNELS.map((value) => ({
            value,
            title: words.names[value],
            disabled: !options.includes(value) && !layer.keys?.[value],
          }))}
          onChange={setChannel}
        />
      </FieldRow>
      {frame && frameTime !== undefined && (
        <>
          <FieldRow tools={<IconButton icon="trash" label={words.deleteKey} onClick={removeKey} />}>
            <NumberField
              cancelOnCaptureLoss
              label={words.time}
              value={frameTime - layer.start}
              min={0}
              max={layer.duration}
              step={0.001}
              unit="s"
              onChange={moveKey}
              onDrag={dragKey}
            />
          </FieldRow>
          <FieldRow>
            {typeof frame.value === "string" ? (
              <>
                <FieldLabel>{words.value}</FieldLabel>
                <ColorInput
                  label={words.value}
                  value={frame.value}
                  onChange={(value) => change(update({ value }))}
                  onDrag={() => drag<string>((value) => update({ value }))}
                />
              </>
            ) : (
              <NumberField
                cancelOnCaptureLoss
                label={words.value}
                value={frame.value}
                min={bounded ? 0 : -Infinity}
                max={bounded ? 1 : Infinity}
                step={0.01}
                onChange={(value) => change(update({ value }))}
                onDrag={() => drag<number>((value) => update({ value }))}
              />
            )}
          </FieldRow>
          <FieldRow>
            <FieldLabel>{words.ease}</FieldLabel>
            <Select
              label={words.ease}
              value={frame.ease ?? "linear"}
              items={KEY_EASES.map((value) => ({ value, title: value }))}
              onChange={(ease) => change(update({ ease }))}
            />
          </FieldRow>
        </>
      )}
    </Group>
  );
}

export function LayerFields(props: LayerEditor) {
  const { layer, space, items, change, drag } = props;
  const { source, placement } = layer;
  const editor = useEditor();
  const [kind, path] = nameOf(source);
  const spatial = space === "spatial";
  const number = (
    label: string,
    value: number,
    apply: (value: number) => VfxLayer,
    min = 0,
    max = Infinity,
    step = 0.01,
    unit = "",
  ) => (
    <FieldRow>
      <NumberField
        cancelOnCaptureLoss
        label={label}
        value={value}
        min={min}
        max={max}
        step={step}
        unit={unit}
        integer={step === 1}
        onChange={(n) => change(apply(n))}
        onDrag={() => drag(apply)}
      />
    </FieldRow>
  );
  const open = () => {
    if (kind === "recipe") return openCodeLocation(editor, { file: "src/authoring.ts" });
    const file = editor.assetFileOf(path);
    if (editor.canOpen(file)) editor.open(file);
    else editor.focusAsset(file);
  };
  const updateSource = (source: Source) => change({ ...layer, source });
  const toggle = (on: boolean) => {
    const { placement: _placement, ...rest } = layer;
    change(
      on
        ? { ...rest, placement: { kind: "ring", count: 6, radii: spatial ? [1, 1] : [64, 64] } }
        : rest,
    );
  };
  const lastKey = Math.max(
    0.001,
    ...Object.values(layer.keys ?? {}).flatMap((track) => Object.keys(track).map(Number)),
  );
  return (
    <>
      <Group title={words.layer}>
        <Text label="ID" value={layer.id} onChange={(id) => change({ ...layer, id })} />
        <FieldRow
          stacked
          tools={
            "program" in source && !source.program.library ? undefined : (
              <IconButton
                label={kind === "recipe" ? words.registration : words.open}
                icon="open"
                onClick={open}
              />
            )
          }
        >
          <FieldLabel>{words.source}</FieldLabel>
          <SourcePicker
            items={items}
            source={source}
            space={space}
            onPick={(next) => {
              if ("plane" in source && "plane" in next) updateSource({ ...source, ...next });
              else if ("model" in source && "model" in next) updateSource({ ...source, ...next });
              else updateSource(next);
            }}
          />
        </FieldRow>
        {"model" in source && (
          <>
            <Text
              label={words.scene}
              value={source.scene ?? ""}
              onChange={(scene) => {
                const { scene: _old, ...rest } = source;
                updateSource(scene ? { ...rest, scene } : rest);
              }}
            />
            <Text
              label={words.material}
              value={source.slot ?? ""}
              onChange={(slot) => {
                const { slot: _old, ...rest } = source;
                updateSource(
                  slot
                    ? { ...rest, slot }
                    : { model: source.model, ...(source.scene && { scene: source.scene }) },
                );
              }}
            />
            {source.slot && (
              <FileRow
                asset="texture"
                label={words.texture}
                none={words.auto}
                value={source.texture}
                onChange={(texture) => {
                  const { texture: _old, ...rest } = source;
                  updateSource(texture ? { ...rest, texture } : rest);
                }}
              />
            )}
          </>
        )}
        {("plane" in source || ("model" in source && source.slot)) && (
          <FieldRow>
            <FieldLabel>{words.alpha}</FieldLabel>
            <Select
              label={words.alpha}
              value={source.alphaMode ?? ("plane" in source ? "blend" : "opaque")}
              items={(["opaque", "mask", "blend"] as const).map((value) => ({
                value,
                title: words[value],
              }))}
              onChange={(alphaMode) => updateSource({ ...source, alphaMode })}
            />
          </FieldRow>
        )}
        {number(words.start, layer.start, (start) => ({ ...layer, start }), 0, 10, 0.01, "s")}
        {number(
          words.duration,
          layer.duration,
          (duration) => ({ ...layer, duration }),
          lastKey,
          10,
          0.01,
          "s",
        )}
        {!spatial &&
          number(words.countScale, layer.countScale ?? 1, (countScale) => ({
            ...layer,
            countScale,
          }))}
      </Group>
      {spatial && <KeyFields {...props} />}
      <Group
        title={words.ring}
        toggle={{
          on: !!placement,
          onChange: toggle,
          label: (placement ? words.clear : words.insert) + " " + words.ring,
        }}
      >
        {placement && (
          <>
            {number(
              words.count,
              placement.count,
              (count) => ({ ...layer, placement: { ...placement, count } }),
              1,
              128,
              1,
            )}
            {number(words.radius + " X", placement.radii[0], (x) => ({
              ...layer,
              placement: { ...placement, radii: [x, placement.radii[1]] },
            }))}
            {number(words.radius + (spatial ? " Z" : " Y"), placement.radii[1], (y) => ({
              ...layer,
              placement: { ...placement, radii: [placement.radii[0], y] },
            }))}
            {number(
              words.phase,
              placement.phase ?? 0,
              (phase) => ({ ...layer, placement: { ...placement, phase } }),
              -Infinity,
              Infinity,
              0.01,
              "rad",
            )}
            {number(
              words.jitter,
              placement.jitter ?? 0,
              (jitter) => ({ ...layer, placement: { ...placement, jitter } }),
              0,
              Math.floor((Math.PI / placement.count) * 1e6) / 1e6,
              0.01,
              "rad",
            )}
            {number(
              words.stagger,
              placement.stagger ?? 0,
              (stagger) => ({ ...layer, placement: { ...placement, stagger } }),
              0,
              10,
              0.001,
              "s",
            )}
            <FieldRow>
              <FieldLabel>{words.radial}</FieldLabel>
              <Checkbox
                label={words.radial}
                checked={placement.radial ?? false}
                onChange={(radial) => change({ ...layer, placement: { ...placement, radial } })}
              />
            </FieldRow>
          </>
        )}
      </Group>
    </>
  );
}

export function Costs({
  clock,
  layer,
  space,
}: {
  clock: Transport;
  layer: string;
  space: VfxSpace;
}) {
  const cost = useStore(clock, (s) => s.costs.find((item) => item.id === layer));
  if (!cost) return null;
  return (
    <div aria-label={words.cost} {...stylex.props(styles.cost, shared.number)}>
      <span title={words.admitted}>
        {cost.admitted} / {cost.requested}
      </span>
      <span>
        {space === "spatial"
          ? words.triangles + " " + (cost.triangles ?? words.unavailable)
          : words.particles + " " + cost.particles}
      </span>
      <span title={cost.reason} {...stylex.props(cost.dropped > 0 && styles.drops)}>
        {words.dropped} {cost.dropped}
        {cost.reason && " · " + cost.reason}
      </span>
    </div>
  );
}
