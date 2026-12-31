import * as stylex from "@stylexjs/stylex";
import { surfacePreset, surfacePresets, type VfxChange } from "@takten/animation/authoring";
import {
  VFX_LIBRARY_SUFFIX,
  VFX_STAGES,
  vfxShaderTypes,
  type VfxGraph,
  type VfxDoc,
  type VfxLibrary,
  type VfxEmitter,
  type VfxModule,
  type VfxUse,
  type VfxLayer,
  type VfxPass,
  type VfxValue,
  type VfxField,
  type VfxProgramOutput,
} from "@takten/animation/vfx";
import { DataError } from "@takten/assets";
import { freeName } from "@takten/commands";
import { useRef, useState, type ReactNode } from "react";
import { assetNames, useEditor, useSession, useStore } from "../../client/api";
import { vfx as words } from "../../client/messages/vfx";
import {
  Button,
  Checkbox,
  Choice,
  TextInput,
  DraftRevision,
  FieldLabel,
  FieldRow,
  IconButton,
  Select,
  shared,
} from "../../ui";
import { useSize } from "../../ui/timeline";
import { color, size, space } from "../../ui/tokens.stylex";
import { Group } from "./fields";
import { CURVE_SUFFIX } from "./model";
import type { Transport } from "./vfxPreview";
import { commitProgram } from "./vfxEditing";
import { GraphCanvas, NodeFields, type GraphProps } from "./vfxGraph";
import { NumberEdit, Text } from "./vfxInspector";

type Stage = (typeof VFX_STAGES)[number];
type Apply = GraphProps["apply"];
type Reference = { name: string; use: VfxUse; definition: VfxLibrary["definitions"][string] };
const styles = stylex.create({
  view: {
    height: "100%",
    display: "grid",
    gridTemplateColumns: "minmax(0,1fr) clamp(270px,32%,340px)",
    gridTemplateRows: "minmax(0,1fr)",
    color: color.ink,
    backgroundColor: color.panel,
    minWidth: 0,
    minHeight: 0,
  },
  narrow: {
    gridTemplateColumns: "minmax(0,1fr)",
    gridTemplateRows: "minmax(320px,56%) minmax(200px,1fr)",
    overflowY: "auto",
  },
  main: { minHeight: 0, minWidth: 0, display: "grid", gridTemplateRows: "minmax(0,1fr)" },
  split: { gridTemplateRows: "minmax(142px,36%) minmax(168px,1fr)" },
  sidebar: { minHeight: 0, minWidth: 0, overflowY: "auto", paddingBottom: space.l },
  bar: { display: "flex", alignItems: "center", padding: space.s, gap: space.s, flexWrap: "wrap" },
  header: { backgroundColor: color.rail, position: "sticky", top: 0, zIndex: 1 },
  list: { overflowY: "auto", minHeight: 0, padding: space.s },
  row: { display: "flex", alignItems: "center", gap: space.s, paddingBlock: space.xs, minWidth: 0 },
  item: { flex: "1 1 0", minWidth: 0, justifyContent: "flex-start" },
  detail: { fontSize: size.small, color: color.muted, overflowWrap: "anywhere", padding: space.m },
  selected: { backgroundColor: color.accentSoft },
  type: { width: 90, flexShrink: 0 },
  grow: { flexGrow: 1, minWidth: 0 },
});
function Pick({
  label,
  options,
  choose,
}: {
  label: string;
  options: string[];
  choose: (index: number) => void;
}) {
  return (
    <Choice
      label={label}
      shown={label}
      trigger={
        <Button icon="plus" look="quiet">
          {label}
        </Button>
      }
      items={options.map((title, i) => ({ id: String(i), title }))}
      empty={words.empty}
      onPick={(key) => choose(Number(key))}
    />
  );
}
function ValueField({
  label,
  value,
  field,
  change,
}: {
  label: string;
  value: VfxValue;
  field: VfxField;
  change: (value: VfxValue) => void;
}) {
  if (typeof value === "boolean")
    return (
      <FieldRow>
        <FieldLabel>{label}</FieldLabel>
        <Checkbox label={label} checked={value} onChange={change} />
      </FieldRow>
    );
  if (typeof value === "string") return <Text label={label} value={value} onChange={change} />;
  if (typeof value === "number")
    return (
      <NumberEdit
        label={label}
        value={value}
        min={field.min ?? -Infinity}
        max={field.max ?? Infinity}
        onChange={change}
      />
    );
  return value.map((n, i) => (
    <NumberEdit
      key={i}
      label={label + " · " + "XYZW"[i]}
      value={n}
      onChange={(number) => {
        const next = value.slice();
        next[i] = number;
        change(next);
      }}
    />
  ));
}
const defaults = {
  number: 1,
  boolean: true,
  color: "#ffffff",
  vec2: [0, 0],
  vec3: [0, 1, 0],
  vec4: [0, 0, 0, 1],
};
function Inputs({
  id,
  inputs,
  apply,
}: {
  id?: string;
  inputs: VfxEmitter["inputs"];
  apply: Apply;
}) {
  const [draft, setDraft] = useState("");
  const [type, setType] = useState<VfxField["type"]>("number");
  const name = draft.trim() || freeName("value", (n) => Object.hasOwn(inputs ?? {}, n));
  const label = id ? words.inputs : words.parameter;
  async function add() {
    if (
      await apply({
        kind: "input",
        ...(id && { id }),
        name,
        field: { type, default: defaults[type] },
      })
    )
      setDraft("");
  }
  return (
    <Group title={label}>
      {Object.entries(inputs ?? {}).map(([name, field]) => (
        <ValueField
          key={name}
          label={name}
          field={field}
          value={field.default}
          change={(value) =>
            void apply({
              kind: "input",
              ...(id && { id }),
              name,
              field: { ...field, default: value },
            })
          }
        />
      ))}
      <div {...stylex.props(styles.row)}>
        <TextInput label={label + " ID"} value={draft} placeholder={name} onChange={setDraft} />
        <div {...stylex.props(styles.type)}>
          <Select
            label={label}
            value={type}
            items={(Object.keys(defaults) as VfxField["type"][]).map((value) => ({
              value,
              title: value,
            }))}
            onChange={setType}
          />
        </div>
        <IconButton
          icon="plus"
          label={words.insert + " · " + label}
          disabled={Object.hasOwn(inputs ?? {}, name)}
          onClick={() => void add()}
        />
      </div>
    </Group>
  );
}
function Bindings({
  use,
  refs,
  inputs,
  change,
  open,
  clearOpacity,
}: {
  use: VfxUse;
  refs: Reference[];
  inputs: VfxEmitter["inputs"];
  change: (next: VfxUse) => void;
  open: (use: VfxUse) => void;
  clearOpacity?: () => void;
}) {
  const ref = refs.find((r) => r.use.id === use.id && r.use.library === use.library);
  return (
    <>
      <div {...stylex.props(styles.row)}>
        <Button look="quiet" title={words.open} onClick={() => open(use)}>
          {clearOpacity && words.names.opacity + " × "}
          {ref?.name ?? use.id}
        </Button>
        {clearOpacity && (
          <IconButton icon="trash" label={words.clear + " · " + use.id} onClick={clearOpacity} />
        )}
      </div>
      {Object.entries(ref?.definition.inputs ?? {}).map(([key, field]) => {
        const current = use.overrides?.[key] ?? field.default;
        const bind = (value: VfxValue | { input: string }) =>
          change({ ...use, overrides: { ...use.overrides, [key]: value } });
        const sources = Object.keys(inputs ?? {}).filter(
          (name) => inputs![name]!.type === field.type,
        );
        const linked = typeof current === "object" && "input" in current;
        return (
          <div key={key}>
            {!!sources.length && (
              <FieldRow>
                <FieldLabel>{key}</FieldLabel>
                <Select
                  label={key}
                  items={["", ...sources].map((value) => ({ value, title: value || words.value }))}
                  value={linked ? current.input : ""}
                  onChange={(name) => bind(name ? { input: name } : field.default)}
                />
              </FieldRow>
            )}
            {!linked && <ValueField label={key} field={field} value={current} change={bind} />}
          </div>
        );
      })}
    </>
  );
}

function defaultOutput(space: VfxDoc["space"]) {
  return { size: space === "spatial" ? 0.1 : 8, color: 0xffffff };
}

function Renderer({
  id,
  space,
  output,
  apply,
}: {
  id: string;
  space: VfxDoc["space"];
  output: VfxProgramOutput | undefined;
  apply: Apply;
}) {
  const edit = (value: VfxProgramOutput) => void apply({ kind: "renderer", id, output: value });
  return (
    <>
      <FieldRow>
        <FieldLabel>{words.renderer}</FieldLabel>
        <Checkbox
          label={words.renderer}
          checked={!!output}
          onChange={(on) =>
            on
              ? edit(defaultOutput(space))
              : void apply(
                  { kind: "layer", id, material: null },
                  { kind: "renderer", id, output: null },
                )
          }
        />
      </FieldRow>
      {output && (
        <>
          <NumberEdit
            label={words.size}
            value={output.size}
            min={0.001}
            {...(space === "spatial" && { unit: "m" })}
            onChange={(size) => edit({ ...output, size })}
          />
          <Text
            label={words.names.tint}
            value={"#" + output.color.toString(16).padStart(6, "0")}
            onChange={(value) => edit({ ...output, color: Number("0x" + value.replace(/^#/, "")) })}
          />
          <NumberEdit
            label={words.names.opacity}
            value={output.opacity ?? 1}
            min={0}
            max={1}
            onChange={(opacity) => edit({ ...output, opacity })}
          />
        </>
      )}
    </>
  );
}
function Simulation({
  def,
  id,
  apply,
}: {
  def: Extract<VfxEmitter, { capacity: number }>;
  id: string;
  apply: Apply;
}) {
  const { passes = [], grids = [] } = def;
  const [active, setActive] = useState<string>();
  const commit = (next: readonly VfxPass[]) =>
    apply({ kind: "simulation", id, grids, passes: next });
  const grid = freeName("heat", (name) => grids.some((g) => g.id === name) || id === name);
  const add = () =>
    void apply({
      kind: "simulation",
      id,
      grids: [...grids, { id: grid, width: 16, height: 16 }],
      passes: [
        ...passes,
        {
          id: grid + "-inject",
          op: "inject",
          input: grid + "@0",
          output: grid + "@1",
          x: 8,
          y: 8,
          value: 1,
        },
        { id: grid + "-blur", op: "blur", input: grid + "@1", output: grid + "@2", iterations: 2 },
        {
          id: grid + "-sample",
          op: "sample",
          input: grid + "@2",
          emitter: id,
          write: grid + "Sample",
        },
      ],
    });
  return (
    <Group title={words.passes} startsOpen={passes.length > 0}>
      {passes.map((pass, i) => {
        const resource = pass.input.slice(0, pass.input.lastIndexOf("@"));
        const size = grids.find((g) => g.id === resource);
        const readers =
          pass.op === "sample"
            ? []
            : passes.filter((p) => p.input === pass.output).map((p) => p.id);
        const visits =
          (pass.op === "sample" || !size ? def.capacity : size.width * size.height) *
          (pass.iterations ?? 1);
        const replace = (next: VfxPass) => commit(passes.map((p, j) => (i === j ? next : p)));
        return (
          <div
            key={pass.id}
            {...stylex.props(active === pass.id && styles.selected)}
            onFocus={() => setActive(pass.id)}
          >
            <div {...stylex.props(styles.detail)}>
              {pass.id} · {pass.input} →{" "}
              {pass.op === "sample" ? pass.emitter + "." + pass.write : pass.output}
              <br />
              {words.work} · {visits}
              {!!readers.length && (
                <>
                  <br />
                  {words.consumers} · {readers.join(", ")}
                </>
              )}
            </div>
            <Text
              label={words.inputs}
              value={pass.input}
              onChange={(input) => replace({ ...pass, input })}
            />
            <NumberEdit
              label={words.iterations}
              min={1}
              max={128}
              integer
              value={pass.iterations ?? 1}
              onChange={(iterations) => replace({ ...pass, iterations })}
            />
            {pass.op === "sample" && (
              <Text
                label={words.write}
                value={pass.write}
                onChange={(write) => void replace({ ...pass, write })}
              />
            )}
            {pass.op === "inject" && (
              <NumberEdit
                label={words.value}
                value={pass.value}
                onChange={(value) => replace({ ...pass, value })}
              />
            )}
          </div>
        );
      })}
      <Button icon="plus" look="quiet" onClick={add}>
        {words.addPass}
      </Button>
    </Group>
  );
}
function EmitterSettings({ id, def, apply }: { id: string; def: VfxEmitter; apply: Apply }) {
  const edit = (settings: Extract<VfxChange, { kind: "emitter" }>["settings"]) =>
    void apply({ kind: "emitter", id, settings });
  if (def.recipe) return null;
  const { publish = {}, listen = [], channels = {}, shape } = def;
  function route(kind: "listen" | "birth" | "death" | "contact" | "external", text: string) {
    const next = { ...publish };
    if (kind !== "listen") {
      if (text) next[kind] = text;
      else delete next[kind];
    }
    const subscriptions =
      kind === "listen"
        ? text
            .split(",")
            .map((n) => n.trim())
            .filter(Boolean)
        : listen;
    const keys = new Set([...Object.keys(channels), ...subscriptions, ...Object.values(next)]);
    void apply({
      kind: "route",
      id,
      listen: subscriptions,
      publish: next,
      channels: Object.fromEntries([...keys].map((k) => [k, channels[k] ?? 128])),
    });
  }
  return (
    <>
      <Group title={words.emitter}>
        <NumberEdit
          label={words.capacity}
          value={def.capacity}
          integer
          min={1}
          max={65536}
          onChange={(capacity) => edit({ capacity })}
        />
        <NumberEdit
          label={words.lifetime}
          value={def.lifetime}
          min={0.001}
          unit="s"
          onChange={(lifetime) => edit({ lifetime })}
        />
        <NumberEdit
          label={words.rate}
          value={def.rate ?? 0}
          min={0}
          unit="/s"
          onChange={(rate) => edit({ rate })}
        />
        <NumberEdit
          label={words.speed}
          value={def.speed ?? 0}
          min={0}
          unit="m/s"
          onChange={(speed) => edit({ speed })}
        />
        <FieldRow>
          <FieldLabel>{words.shape}</FieldLabel>
          <Select
            label={words.shape}
            value={def.shape?.kind ?? "point"}
            items={["point", "sphere", "cone", "box", "spline", "model"].map((value) => ({
              value,
              title: value,
            }))}
            onChange={(kind) => {
              switch (kind) {
                case "box":
                  return edit({ shape: { kind, halfSize: { x: 1, y: 1, z: 1 } } });
                case "sphere":
                  return edit({ shape: { kind, radius: 1 } });
                case "cone":
                  return edit({ shape: { kind, halfAngle: 0.4 } });
                case "spline":
                case "model":
                  return edit({ shape: { kind, source: kind } });
                default:
                  return edit({ shape: { kind: "point" } });
              }
            }}
          />
        </FieldRow>
        {shape && "source" in shape && (
          <Text
            label={words.source}
            value={shape.source}
            onChange={(source) => edit({ shape: { ...shape, source } })}
          />
        )}
        {def.shape?.kind === "sphere" && (
          <NumberEdit
            label={words.radius}
            value={def.shape.radius}
            min={0}
            onChange={(radius) => edit({ shape: { kind: "sphere", radius } })}
          />
        )}
        {def.shape?.kind === "cone" && (
          <NumberEdit
            label={words.angle}
            value={def.shape.halfAngle}
            min={0}
            max={Math.PI}
            unit="rad"
            onChange={(halfAngle) => edit({ shape: { kind: "cone", halfAngle } })}
          />
        )}
        {shape?.kind === "box" &&
          (["x", "y", "z"] as const).map((axis) => (
            <NumberEdit
              key={axis}
              label={words.size + " · " + axis}
              value={shape.halfSize[axis]}
              min={0}
              onChange={(n) =>
                edit({ shape: { ...shape, halfSize: { ...shape.halfSize, [axis]: n } } })
              }
            />
          ))}
        <Text
          label={words.transform}
          value={def.transform ?? ""}
          onChange={(transform) => edit({ transform: transform || null })}
        />
      </Group>
      <Group title={words.profile} startsOpen={false}>
        {(["low", "medium", "high"] as const).map((quality) => (
          <NumberEdit
            key={quality}
            label={words[quality]}
            value={def.profiles?.[quality] ?? 1}
            min={0}
            max={1}
            onChange={(rateScale) => void apply({ kind: "profile", id, quality, rateScale })}
          />
        ))}
      </Group>
      <Group title={words.route} startsOpen={!!def.listen || !!def.publish}>
        <Text
          label={words.listen}
          value={listen.join(", ")}
          onChange={(name) => route("listen", name)}
        />
        {(["birth", "death", "contact", "external"] as const).map((event) => (
          <Text
            key={event}
            label={event}
            value={publish[event] ?? ""}
            onChange={(name) => route(event, name)}
          />
        ))}
        {Object.entries(channels).map(([key, count]) => (
          <NumberEdit
            key={key}
            label={key}
            integer
            min={1}
            max={65536}
            value={count}
            onChange={(n) =>
              void apply({
                kind: "route",
                id,
                channels: { ...channels, [key]: n },
                listen,
                publish,
              })
            }
          />
        ))}
      </Group>
      <Simulation id={id} def={def} apply={apply} />
    </>
  );
}

function Stack({
  id,
  def,
  refs,
  open,
  apply,
}: {
  id: string;
  def: VfxEmitter;
  refs: Reference[];
  open: (use: VfxUse) => void;
  apply: Apply;
}) {
  const [stage, setStage] = useState<Stage>("update");
  const [active, setActive] = useState<string>();
  const modules = def[stage] ?? [];
  const selected = modules.find((m) => m.id === active) ?? modules[0];
  const commit = (modules: readonly VfxModule[]) =>
    void apply({ kind: "stack", id, stage, modules });
  function change(next: VfxModule) {
    commit(modules.map((m) => (m.id === next.id ? next : m)));
  }
  function move(index: number, offset: number) {
    const next = modules.slice();
    next.splice(index + offset, 0, ...next.splice(index, 1));
    commit(next);
  }
  const choices: { name: string; value: VfxModule }[] = [];
  if (stage === "update") {
    for (const value of [
      { op: "curl", strength: 1 },
      { op: "orbit", rate: 1 },
      { op: "drag", rate: 0.5 },
      { op: "attract", strength: 1 },
      { op: "radius", radius: 1 },
      { op: "gravity", acceleration: { x: 0, y: -9.81, z: 0 } },
      { op: "field", source: "field" },
      { op: "integrate" },
    ] as const)
      choices.push({ name: value.op, value: { ...value, id: value.op } });
  }
  for (const { name, use, definition } of refs) {
    if (definition.kind === "emitter") {
      if (definition !== def && definition[stage]?.length)
        choices.push({ name: words.reuse + " · " + name, value: { id: use.id, include: use } });
    } else if (
      !definition.shader &&
      definition.kind === (stage === "render" ? "material" : "behavior")
    )
      choices.push({ name, value: { id: use.id, graph: use, write: use.id } });
  }
  function add(index: number) {
    const value = choices[index]!.value;
    const id = freeName(value.id, (n) => modules.some((m) => m.id === n));
    commit([...modules, { ...value, id }]);
    setActive(id);
  }
  function extract() {
    const name = freeName(
      id + "-" + stage,
      (n) => refs.some((r) => r.use.id === n) || modules.some((module) => module.id === n),
    );
    void apply({
      kind: "extract",
      id,
      stage,
      from: modules[0]!.id,
      through: modules.at(-1)!.id,
      as: name,
    });
  }
  return (
    <div {...stylex.props(styles.list)}>
      <div {...stylex.props(styles.bar)}>
        <div {...stylex.props(styles.grow)}>
          <Select
            label={words.stages}
            value={stage}
            items={VFX_STAGES.map((value) => ({
              value,
              title: value + " (" + (def[value]?.length ?? 0) + ")",
            }))}
            onChange={setStage}
          />
        </div>
        <Pick label={words.addModule} options={choices.map((c) => c.name)} choose={add} />
        {!!modules.length && (
          <Button look="quiet" onClick={extract}>
            {words.extract}
          </Button>
        )}
      </div>
      {modules.map((m, index) => (
        <div key={m.id} {...stylex.props(styles.row, selected === m && styles.selected)}>
          <Button
            look="quiet"
            pressed={m.enabled !== false}
            onClick={() => change({ ...m, enabled: m.enabled === false })}
          >
            {words.enabled}
          </Button>
          <Button look="quiet" style={styles.item} onClick={() => setActive(m.id)}>
            <span {...stylex.props(shared.ellipsis)}>
              {m.id} · {"graph" in m ? m.write : "include" in m ? m.include.id : m.op}
            </span>
          </Button>
          <IconButton
            icon={{ path: "M4 10l4-4 4 4" }}
            label={words.earlier}
            disabled={!index}
            onClick={() => move(index, -1)}
          />
          <IconButton
            icon="down"
            label={words.later}
            disabled={index === modules.length - 1}
            onClick={() => move(index, 1)}
          />
          <IconButton
            icon="duplicate"
            label={words.duplicate}
            onClick={() =>
              commit([
                ...modules,
                { ...m, id: freeName(m.id, (name) => modules.some((v) => v.id === name)) },
              ])
            }
          />
          <IconButton
            icon="trash"
            label={words.clear}
            onClick={() => commit(modules.filter((v) => v !== m))}
          />
        </div>
      ))}
      {selected && (
        <Group title={selected.id}>
          {"op" in selected ? (
            <>
              {"rate" in selected && (
                <NumberEdit
                  label={words.rate}
                  value={selected.rate}
                  onChange={(rate) => change({ ...selected, rate })}
                />
              )}
              {"acceleration" in selected &&
                (["x", "y", "z"] as const).map((axis) => (
                  <NumberEdit
                    key={axis}
                    label={axis}
                    unit="m/s²"
                    value={selected.acceleration[axis]}
                    onChange={(v) =>
                      change({ ...selected, acceleration: { ...selected.acceleration, [axis]: v } })
                    }
                  />
                ))}
              {"source" in selected && (
                <Text
                  label={words.source}
                  value={selected.source}
                  onChange={(source) => change({ ...selected, source })}
                />
              )}
              {"strength" in selected && (
                <NumberEdit
                  label={words.value}
                  value={selected.strength}
                  onChange={(strength) => change({ ...selected, strength })}
                />
              )}
              {"radius" in selected && (
                <NumberEdit
                  label={words.radius}
                  min={0}
                  value={selected.radius}
                  onChange={(radius) => change({ ...selected, radius })}
                />
              )}
            </>
          ) : (
            <>
              {"graph" in selected && (
                <>
                  <Text
                    label={words.write}
                    value={selected.write}
                    onChange={(write) => change({ ...selected, write })}
                  />
                  <Text
                    label={words.unit}
                    value={selected.unit ?? ""}
                    onChange={(unit) => {
                      const next = { ...selected };
                      if (unit) next.unit = unit;
                      else delete next.unit;
                      change(next);
                    }}
                  />
                </>
              )}
              <Bindings
                use={"graph" in selected ? selected.graph : selected.include}
                inputs={def.inputs}
                refs={refs}
                open={open}
                change={(ref) =>
                  change(
                    "graph" in selected
                      ? { ...selected, graph: ref }
                      : { ...selected, include: ref },
                  )
                }
              />
            </>
          )}
        </Group>
      )}
    </div>
  );
}

function UniformValue({ clock, name }: { clock: Transport; name: string }) {
  const value = useStore(clock, (s) => s.sample?.uniforms[name]);
  return <output {...stylex.props(shared.number)}>{value?.toFixed(3) ?? "—"}</output>;
}
export function LibraryView({ file }: { file: string }) {
  const doc = useSession((s) => s.data.get(file)) as unknown as VfxLibrary | undefined;
  return doc ? <ProgramWorkspace file={file} doc={doc} /> : null;
}
export function ProgramWorkspace({
  file,
  doc,
  layer,
  clock,
  preview,
  controls,
  back,
}: {
  file: string;
  clock?: Transport;
  doc: VfxLibrary | VfxDoc;
  layer?: VfxLayer | undefined;
  preview?: ReactNode;
  controls?: ReactNode;
  back?: () => void;
}) {
  const editor = useEditor();
  const revision = useSession((s) => s.status.revision);
  const data = useSession((s) => s.data);
  const root = useRef<HTMLDivElement>(null);
  const { width } = useSize(root);
  const { definitions = {} } = doc;
  const names = Object.keys(definitions);
  const [active, setActive] = useState(
    layer && "program" in layer.source ? layer.source.program.id : undefined,
  );
  const id = active && Object.hasOwn(definitions, active) ? active : (names[0] ?? "");
  const def = definitions[id];
  const [node, select] = useState("");
  const apply: Apply = (...changes) => commitProgram(editor, file, doc, revision, changes);
  const refs: Reference[] = Object.entries(definitions).map(([name, definition]) => ({
    name,
    use: { id: name },
    definition,
  }));
  const curves = Array.from(useSession(() => assetNames(editor))).filter((path) =>
    path.endsWith(CURVE_SUFFIX),
  );
  const libraries = new Map<string, VfxLibrary>();
  for (const [path, other] of data) {
    if (file === path) continue;
    const library = editor.assetPathOf(path);
    if (!library?.endsWith(VFX_LIBRARY_SUFFIX)) continue;
    const lib = other as unknown as VfxLibrary;
    libraries.set(library, lib);
    for (const [name, definition] of Object.entries(lib.definitions))
      refs.push({ name: library + " · " + name, use: { library, id: name }, definition });
  }
  const open = (ref: VfxUse) => {
    if (ref.library) editor.open(editor.assetFileOf(ref.library));
    else setActive(ref.id);
  };
  const inserts = [
    { label: words.emitter, kind: "emitter" },
    { label: words.behavior, kind: "behavior" },
    { label: words.shader, kind: "material" },
    ...(["spatial", "planar", "shared"] as const).map((shader) => ({
      label: words.shaderGraph + " · " + shader,
      kind: "material" as const,
      shader,
    })),
  ] as const;
  async function create(kind: "behavior" | "material" | "emitter", shader?: VfxGraph["shader"]) {
    const id = freeName(shader ? "shader" : kind, (name) => Object.hasOwn(definitions, name));
    const change: VfxChange =
      kind === "emitter"
        ? { kind, id, settings: { rate: 24 } }
        : {
            kind: "graph",
            id,
            graph: kind,
            ...(shader && { shader }),
            nodes: { value: { op: "constant", value: shader ? [1, 1, 1, 1] : 1 } },
            output: { node: "value", port: "value" },
          };
    if (await apply(change)) setActive(id);
  }
  let types: ReadonlyMap<string, string> | undefined;
  let diagnostic: string | undefined;
  if (def && def.kind === "material" && def.shader) {
    try {
      types = vfxShaderTypes(def, doc, libraries, id, file);
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      diagnostic = error.message;
      types = new Map();
    }
  }
  const graph: GraphProps | undefined =
    def && def.kind !== "emitter"
      ? {
          id,
          graph: def,
          composition: "layers" in doc ? doc : undefined,
          types,
          selected: Object.hasOwn(def.nodes, node) ? node : def.output.node,
          select,
          apply,
          revision,
          curves,
          calls: refs
            .filter(
              ({ definition }) =>
                definition.kind === def.kind &&
                definition !== def &&
                (definition.shader === def.shader ||
                  (def.shader && (!definition.shader || definition.shader === "shared"))),
            )
            .map((ref) => ({ name: "call · " + ref.name, value: { op: "call", graph: ref.use } })),
        }
      : undefined;
  const selectedNode = graph?.graph.nodes[graph.selected];
  const emitters = refs.filter((r) => r.definition.kind === "emitter");
  const toolbar = (
    <div {...stylex.props(styles.bar, styles.header)}>
      {back && (
        <Button look="quiet" onClick={back}>
          {words.timeline}
        </Button>
      )}
      <Pick
        label={words.insert}
        options={[
          ...inserts.map(({ label }) => label),
          ...surfacePresets.map((key) => words[key === "hit" ? "hitFlash" : key]),
        ]}
        choose={(index) => {
          const preset = surfacePresets[index - inserts.length];
          if (preset) {
            const name = freeName(preset, (key) => Object.hasOwn(definitions, key));
            void apply(surfacePreset(name, preset)).then((ok) => {
              if (ok) setActive(name);
            });
            return;
          }
          const entry = inserts[index]!;
          void create(entry.kind, "shader" in entry ? entry.shader : undefined);
        }}
      />
      {!!id && (
        <div {...stylex.props(styles.grow)}>
          <Choice
            label={words.source}
            shown={id}
            current={id}
            items={names.map((name) => {
              const value = definitions[name]!;
              return {
                id: name,
                title: name,
                hint: value.kind === "material" && value.shader ? value.shader : value.kind,
              };
            })}
            empty={words.empty}
            onPick={setActive}
          />
        </div>
      )}
    </div>
  );
  return (
    <div ref={root} {...stylex.props(styles.view, width < 650 && styles.narrow)}>
      <DraftRevision value={revision}>
        <div {...stylex.props(styles.main, !!preview && !!def && styles.split)}>
          {width > 0 && preview}
          {graph ? (
            width > 0 && <GraphCanvas key={id} {...graph} />
          ) : def?.kind === "emitter" && !def.recipe ? (
            <Stack key={id} id={id} def={def} refs={refs} open={open} apply={apply} />
          ) : null}
        </div>
        <div {...stylex.props(styles.sidebar)}>
          {toolbar}
          {controls}
          {diagnostic && (
            <div role="alert" {...stylex.props(styles.detail)}>
              {diagnostic}
            </div>
          )}
          {graph && <NodeFields key={JSON.stringify([id, graph.selected])} {...graph} />}
          {graph && selectedNode?.op === "call" && (
            <Bindings
              use={selectedNode.graph}
              inputs={graph.graph.inputs}
              refs={refs}
              open={open}
              change={(ref) =>
                void apply({
                  kind: "node",
                  id,
                  node: graph.selected,
                  value: { ...selectedNode, graph: ref },
                })
              }
            />
          )}
          {def?.kind === "emitter" && <EmitterSettings id={id} def={def} apply={apply} />}
          {def && !(def.kind === "emitter" && def.recipe) && (
            <Inputs key={id} id={id} inputs={def.inputs} apply={apply} />
          )}
          {"layers" in doc && (
            <>
              <Inputs inputs={doc.parameters} apply={apply} />
              <Group title={words.bindings}>
                {def?.kind === "material" && !def.shader && (
                  <Button
                    look="quiet"
                    icon="plus"
                    onClick={() =>
                      void apply({
                        kind: "uniform",
                        name: freeName(id, (n) => Object.hasOwn(doc.uniforms ?? {}, n)),
                        graph: { id },
                      })
                    }
                  >
                    {words.uniform} · {id}
                  </Button>
                )}
                <Pick
                  label={words.newLayer}
                  options={emitters.map((r) => r.name)}
                  choose={(index) => {
                    const { use } = emitters[index]!;
                    const layerId = freeName(use.id, (name) =>
                      doc.layers.some((l) => l.id === name),
                    );
                    const layer: VfxChange = { kind: "layer", id: layerId, program: use };
                    void apply(layer, {
                      kind: "renderer",
                      id: layerId,
                      output: defaultOutput(doc.space),
                    });
                  }}
                />
                {doc.layers.map((l) => (
                  <div key={l.id}>
                    <div {...stylex.props(styles.detail)}>{l.id}</div>
                    {"program" in l.source && (
                      <Bindings
                        use={l.source.program}
                        change={(program) => void apply({ kind: "layer", id: l.id, program })}
                        open={open}
                        refs={refs}
                        inputs={doc.parameters}
                      />
                    )}
                    {"program" in l.source && (
                      <Renderer
                        id={l.id}
                        space={doc.space}
                        output={l.source.output}
                        apply={apply}
                      />
                    )}
                    {l.material && (
                      <Bindings
                        use={l.material}
                        clearOpacity={() => void apply({ kind: "layer", id: l.id, material: null })}
                        change={(material) => void apply({ kind: "layer", id: l.id, material })}
                        open={open}
                        refs={refs}
                        inputs={doc.parameters}
                      />
                    )}
                    {def?.kind === "material" &&
                      !def.shader &&
                      "program" in l.source &&
                      l.source.output &&
                      l.source.execution !== "compute" &&
                      (l.material?.library || l.material?.id !== id) && (
                        <Button
                          look="quiet"
                          onClick={() => void apply({ kind: "layer", id: l.id, material: { id } })}
                        >
                          {words.names.opacity} × {id}
                        </Button>
                      )}
                  </div>
                ))}
                {Object.entries(doc.uniforms ?? {}).map(([name, use]) => (
                  <div key={name}>
                    <div {...stylex.props(styles.row)}>
                      <span {...stylex.props(styles.grow)}>
                        {words.uniform} · {name}
                      </span>
                      {clock && <UniformValue name={name} clock={clock} />}
                      <IconButton
                        icon="trash"
                        label={words.clear + " · " + name}
                        onClick={() => void apply({ kind: "uniform", name, graph: null })}
                      />
                    </div>
                    <Bindings
                      use={use}
                      open={open}
                      refs={refs}
                      inputs={doc.parameters}
                      change={(graph) => void apply({ kind: "uniform", name, graph })}
                    />
                  </div>
                ))}
              </Group>
            </>
          )}
        </div>
      </DraftRevision>
    </div>
  );
}
