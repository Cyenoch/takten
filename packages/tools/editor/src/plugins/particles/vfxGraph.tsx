import * as stylex from "@stylexjs/stylex";
import type { VfxChange } from "@takten/animation/authoring";
import {
  VFX_SHADER_ATTRIBUTES,
  VFX_SHADER_NODES,
  vfxNodePorts,
  vfxShaderSupports,
  type VfxDoc,
  type VfxGraph,
} from "@takten/animation/vfx";
import { freeName } from "@takten/commands";
import {
  ReactFlow,
  Background,
  Controls,
  Handle,
  Position,
  useReactFlow,
  useNodesInitialized,
  getViewportForBounds,
  useViewportStore,
  type ReactFlowInstance,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
  type XYPosition,
} from "@xyflow/react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useEditor } from "../../client/api";
import { vfx as words } from "../../client/messages/vfx";
import { Button, Choice, FieldLabel, FieldRow, Select, shared } from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { Group } from "./fields";
import { NumberEdit, Text } from "./vfxInspector";

type Expression = VfxGraph["nodes"][string];
type FlowNode = Node<
  {
    expression: Expression;
    output: boolean;
    types: ReadonlyMap<string, string> | undefined;
  },
  "expression"
>;
type NodeChoice = { name: string; value: Expression; hint?: string; disabled?: boolean };
const styles = stylex.create({
  canvas: {
    minHeight: 0,
    minWidth: 0,
    backgroundColor: color.canvas,
    display: "grid",
    gridTemplateRows: "auto minmax(0, 1fr)",
    gridTemplateColumns: "minmax(0, 1fr)",
    "--xy-background-color": color.canvas,
    "--xy-edge-stroke": color.muted,
    "--xy-edge-stroke-width": "1.75",
    "--xy-edge-stroke-selected": color.accent,
    "--xy-controls-button-background-color": color.raised,
    "--xy-controls-button-background-color-hover": color.field,
    "--xy-controls-button-color": color.ink,
    "--xy-controls-button-color-hover": color.accent,
    "--xy-controls-button-border-color": color.line,
    "--xy-handle-background-color": color.accent,
    "--xy-handle-border-color": color.raised,
  },
  bar: {
    display: "flex",
    padding: space.m,
    backgroundColor: color.rail,
    gap: space.s,
  },
  expression: {
    backgroundColor: color.raised,
    color: color.ink,
    width: 162,
    padding: space.m,
    borderRadius: radius.panel,
    boxShadow: color.shadow,
    fontSize: size.small,
  },
  selected: { outlineStyle: "solid", outlineWidth: 2, outlineColor: color.accent },
  title: { fontWeight: 600, display: "block" },
  type: { color: color.muted, display: "block" },
  port: { position: "relative", display: "flex", alignItems: "center", height: 20 },
  value: { marginInlineStart: "auto", color: color.accent },
  row: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.s, padding: space.s },
});
const port = (node: string) => ({ node, port: "value" as const });
const fitOptions = {
  padding: { top: "20px", bottom: "20px", left: "54px", right: "36px" },
  maxZoom: 1.1,
  minZoom: 0.02,
} as const;

function FitGraph({ count }: { count: number }) {
  const width = useViewportStore((s) => s.width);
  const height = useViewportStore((s) => s.height);
  const initialized = useNodesInitialized();
  const { setViewport, getNodes, getNodesBounds, viewportInitialized } = useReactFlow();
  const frame = useEffectEvent(() => {
    const nodes = getNodes();
    const fit = (ids: string[]) =>
      getViewportForBounds(
        getNodesBounds(ids),
        width,
        height,
        fitOptions.minZoom,
        fitOptions.maxZoom,
        fitOptions.padding,
      );
    // Keep ports readable on large graphs. The fit control always shows the whole graph.
    const all = fit(nodes.map((node) => node.id));
    const selected = nodes.find((node) => node.selected);
    void setViewport(all.zoom < 0.8 && selected ? fit([selected.id]) : all);
  });
  useEffect(() => {
    if (initialized && viewportInitialized && width && height) frame();
  }, [width, height, count, initialized, viewportInitialized]);
  return null;
}

// Unpositioned nodes start one column beyond their inputs. Explicit positions always win.
function initialPositions(graph: VfxGraph) {
  const positions = new Map<string, XYPosition>();
  const count = new Map<number, number>();
  function place(name: string): XYPosition {
    const previous = positions.get(name);
    if (previous) return previous;
    const node = graph.nodes[name]!;
    const ports = vfxNodePorts(node);
    const sources = ports.map(([, source]) => place(source.node));
    const x = node.layout?.x ?? Math.max(0, ...sources.map((source) => source.x + 240));
    const y =
      node.layout?.y ??
      Math.max(
        count.get(x) ?? 0,
        sources.length ? sources.reduce((sum, p) => sum + p.y, 0) / sources.length : 0,
      );
    const position = { x, y };
    positions.set(name, position);
    count.set(x, Math.max(count.get(x) ?? 0, y + Math.max(136, 96 + ports.length * 20)));
    return position;
  }
  place(graph.output.node);
  for (const name of Object.keys(graph.nodes)) place(name);
  return positions;
}
function summary(value: Expression, typed: boolean) {
  switch (value.op) {
    case "constant":
      if (typed) return String(value.value);
      return (
        (typeof value.value === "number" ? "float" : "vec" + value.value.length) +
        " · " +
        String(value.value)
      );
    case "event":
      return value.event + "[" + value.slot + "]." + value.field;
    case "parameter":
      return value.name;
    case "swizzle":
      return value.channels;
    case "input":
      return value.input;
    case "attribute":
      return value.attribute;
    case "curve":
      return value.curve;
    case "call":
      return value.graph.id;
    case "normalize":
    case "cross":
      return "vec3";
    case "dot":
      return "float";
    case "add":
    case "multiply":
    case "subtract":
      return "float / vec3";
    default:
      return "";
  }
}
function ExpressionNode({ id, data, selected }: NodeProps<FlowNode>) {
  const { expression, output, types } = data;
  const type = types?.get(id);
  const detail =
    type && ("left" in expression || expression.op === "normalize")
      ? ""
      : summary(expression, !!type);
  return (
    <div {...stylex.props(styles.expression, selected && styles.selected)}>
      <span title={id} {...stylex.props(styles.title, shared.ellipsis)}>
        {id}
      </span>
      <span {...stylex.props(styles.type, shared.ellipsis)}>
        {expression.op}
        {detail && " · " + detail}
      </span>
      {vfxNodePorts(expression).map(([field, source]) => (
        <div key={field} {...stylex.props(styles.port)}>
          <Handle type="target" position={Position.Left} id={field} style={{ left: -8 }} />
          {field} {types && <span {...stylex.props(styles.value)}>{types.get(source.node)}</span>}
        </div>
      ))}
      <div {...stylex.props(styles.port)}>
        <span {...stylex.props(styles.value)}>
          {output ? words.output : "value"}
          {type && " · " + type}
        </span>
        <Handle type="source" position={Position.Right} id="value" style={{ right: -8 }} />
      </div>
    </div>
  );
}
const nodeTypes = { expression: ExpressionNode };
export interface GraphProps {
  id: string;
  graph: VfxGraph;
  types?: ReadonlyMap<string, string> | undefined;
  composition?: VfxDoc | undefined;
  revision: number;
  selected: string;
  select: (id: string) => void;
  apply: (...changes: VfxChange[]) => Promise<boolean>;
  calls: readonly { name: string; value: Expression }[];
  curves: readonly string[];
}
function shaderAttributes(shader: NonNullable<VfxGraph["shader"]>) {
  return Object.keys(VFX_SHADER_ATTRIBUTES).filter((name) =>
    vfxShaderSupports(shader, "attribute", name),
  );
}

function matchingSource(
  types: ReadonlyMap<string, string> | undefined,
  selected: string,
  expected: string,
) {
  if (!types) return selected;
  return [selected, ...types.keys()].find((key) =>
    expected === "vector" ? types.get(key)?.startsWith("vec") : types.get(key) === expected,
  );
}

function shaderChoices(
  graph: VfxGraph,
  selected: string,
  types: ReadonlyMap<string, string>,
  doc?: VfxDoc,
) {
  const choices: NodeChoice[] = [
    { name: "constant · vec2", value: { op: "constant", value: [0, 0] } },
    { name: "constant · vec4", value: { op: "constant", value: [1, 1, 1, 1] } },
  ];
  for (const name of Object.keys(doc?.parameters ?? {}))
    choices.push({ name: "parameter · " + name, value: { op: "parameter", name } });
  for (const [event, declaration] of Object.entries(doc?.events ?? {}))
    for (const field of ["age", ...Object.keys(declaration.fields)])
      choices.push({
        name: "event · " + event + "." + field,
        value: { op: "event", event, field, slot: 0 },
      });

  // New nodes must already have legal inputs before they enter project history.
  for (const [op, spec] of Object.entries(VFX_SHADER_NODES)) {
    if (op === "parameter" || op === "event") continue;
    if (!graph.shader || !vfxShaderSupports(graph.shader, op)) continue;
    const missing = new Set<string>();
    const ports: Record<string, ReturnType<typeof port>> = {};
    for (const [name, expected] of Object.entries(spec.inputs)) {
      const source = matchingSource(types, selected, expected);
      if (source) ports[name] = port(source);
      else missing.add(expected);
    }
    choices.push({
      name: op,
      hint: missing.size ? "← " + [...missing].join(", ") : spec.output,
      disabled: missing.size > 0,
      value: { op, ...ports, ...(op === "swizzle" && { channels: "x" }) } as Expression,
    });
  }
  return choices;
}

export function GraphCanvas({
  id,
  graph,
  types,
  composition,
  revision,
  selected,
  select,
  apply,
  calls,
  curves,
}: GraphProps) {
  const editor = useEditor();
  const flow = useRef<ReactFlowInstance<FlowNode, Edge> | null>(null);
  // Remember implicit positions while editing. Rewiring must not move the endpoints.
  const [initial] = useState(() => initialPositions(graph));
  let added: Map<string, XYPosition> | undefined;
  const [sizes, setSizes] = useState(new Map<string, FlowNode["measured"]>());
  const gesture = useRef<number | "cancelled" | undefined>(undefined);
  const [draft, setDraft] = useState<{ revision: number; positions: Map<string, XYPosition> }>();
  const positions = draft?.revision === revision ? draft.positions : undefined;
  const edges: Edge[] = [];
  const nodes: FlowNode[] = Object.entries(graph.nodes).map(([name, expression]) => {
    for (const [field, source] of vfxNodePorts(expression)) {
      edges.push({
        id: JSON.stringify([name, field]),
        source: source.node,
        sourceHandle: "value",
        target: name,
        targetHandle: field,
        reconnectable: "source",
      });
    }
    let position = positions?.get(name) ?? expression.layout ?? initial.get(name);
    if (!position) {
      // Another client may have inserted nodes without an explicit layout.
      added ??= initialPositions(graph);
      position = added.get(name)!;
    }
    return {
      id: name,
      type: "expression",
      data: { expression, types, output: graph.output.node === name },
      selected: selected === name,
      measured: sizes.get(name) ?? {},
      position,
    };
  });
  function begin() {
    gesture.current = revision;
  }
  useEffect(() => {
    function cancel() {
      if (gesture.current === undefined) return;
      gesture.current = "cancelled";
      setDraft(undefined);
    }
    function key(event: KeyboardEvent) {
      if (event.key === "Escape") cancel();
    }
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("blur", cancel);
    };
  }, []);
  function accept() {
    const pending = gesture.current;
    gesture.current = undefined;
    setDraft(undefined);
    if (pending === "cancelled") return false;
    if (pending !== undefined && pending !== revision) {
      editor.report(new Error(words.conflict));
      return false;
    }
    return true;
  }
  function focus(name: string) {
    select(name);
    void flow.current?.fitView({ ...fitOptions, nodes: [{ id: name }] });
  }
  function wire({ source, target, targetHandle }: Connection) {
    if (!accept() || !targetHandle) return;
    select(target);
    void apply({ kind: "connect", id, node: target, input: targetHandle, source: port(source) });
  }
  const origin = port(selected);
  const vector = matchingSource(types, selected, "vector");
  const vec3 = matchingSource(types, selected, "vec3");
  const scalar = matchingSource(types, selected, "float");
  const attributes = graph.shader
    ? shaderAttributes(graph.shader)
    : ["time", "dt", "age", "position", "velocity", "angle", "spin", "lifetime"];
  const choices: NodeChoice[] = [
    { name: "constant · float", value: { op: "constant", value: 1 } },
    { name: "constant · vec3", value: { op: "constant", value: [0, 1, 0] } },
    ...(["add", "subtract", "multiply"] as const).map((op) => ({
      name: op,
      value: { op, left: origin, right: origin },
    })),
    {
      name: "dot",
      disabled: !vector,
      value: { op: "dot", left: port(vector ?? selected), right: port(vector ?? selected) },
    },
    {
      name: "cross",
      disabled: !vec3,
      value: { op: "cross", left: port(vec3 ?? selected), right: port(vec3 ?? selected) },
    },
    {
      name: "normalize",
      disabled: !vector,
      value: { op: "normalize", vector: port(vector ?? selected) },
    },
    ...Object.keys(graph.inputs ?? {}).map((input) => ({
      name: "input · " + input,
      value: { op: "input" as const, input },
    })),
    ...attributes.map((attribute) => ({
      name: "attribute · " + attribute,
      value: { op: "attribute" as const, attribute },
    })),
    ...curves.map((curve) => ({
      name: "curve · " + curve,
      disabled: !scalar,
      value: { op: "curve" as const, curve, at: port(scalar ?? selected) },
    })),
    ...calls,
    ...(types ? shaderChoices(graph, selected, types, composition) : []),
  ];
  async function insert(index: string) {
    const value = choices[Number(index)]!.value;
    const node = freeName(value.op, (name) => Object.hasOwn(graph.nodes, name));
    const anchor = nodes.find((n) => n.id === selected)!.position;
    const layout = { x: anchor.x + 215, y: anchor.y };
    while (
      nodes.some(
        (n) => Math.abs(n.position.x - layout.x) < 172 && Math.abs(n.position.y - layout.y) < 194,
      )
    )
      layout.y += 194;
    if (await apply({ kind: "node", id, node, value: { ...value, layout } })) {
      select(node);
    }
  }
  return (
    <div {...stylex.props(styles.canvas)}>
      <div {...stylex.props(styles.bar)}>
        <Choice
          label={words.addNode}
          shown={words.addNode}
          trigger={<Button icon="plus">{words.addNode}</Button>}
          items={choices.map(({ name, hint, disabled }, i) => ({
            id: String(i),
            title: name,
            ...(hint && { hint }),
            ...(disabled && { disabled }),
          }))}
          empty={words.empty}
          onPick={(index) => void insert(index)}
        />
        <Choice
          label={words.editNode}
          shown={selected}
          items={nodes.map((n) => ({ id: n.id, title: n.id, keywords: n.data.expression.op }))}
          current={selected}
          empty={words.empty}
          onPick={focus}
        />
      </div>
      <ReactFlow
        style={{ colorScheme: "inherit" }}
        onInit={(instance) => {
          flow.current = instance;
        }}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        minZoom={fitOptions.minZoom}
        elevateEdgesOnSelect={false}
        deleteKeyCode={null}
        multiSelectionKeyCode={null}
        onNodeDragStart={begin}
        onConnectEnd={() => {
          gesture.current = undefined;
        }}
        onReconnectEnd={() => {
          gesture.current = undefined;
        }}
        onClickConnectStart={begin}
        onClickConnectEnd={() => {
          gesture.current = undefined;
        }}
        onConnectStart={begin}
        onReconnectStart={begin}
        onConnect={wire}
        onReconnect={(_, connection) => wire(connection)}
        onNodesChange={(changes) => {
          const moved = new Map<string, XYPosition>();
          const measured = new Map<string, FlowNode["measured"]>();
          let dragging = false;
          for (const change of changes) {
            if (change.type === "dimensions") measured.set(change.id, change.dimensions);
            if (change.type === "select" && change.selected) select(change.id);
            if (change.type === "position" && change.position) {
              moved.set(change.id, change.position);
              dragging ||= !!change.dragging;
            }
          }
          if (measured.size) setSizes((sizes) => new Map([...sizes, ...measured]));
          if (!moved.size) return;
          if (dragging) {
            if (typeof gesture.current === "number")
              setDraft({ revision: gesture.current, positions: moved });
          } else if (accept())
            void apply(
              ...[...moved].map(([node, layout]) => ({
                kind: "node" as const,
                id,
                node,
                value: { ...graph.nodes[node]!, layout },
              })),
            );
        }}
      >
        <FitGraph count={nodes.length} />
        <Background />
        <Controls fitViewOptions={fitOptions} showInteractive={false} />
      </ReactFlow>
    </div>
  );
}

export function NodeFields({ graph, id, selected, apply, curves, types, composition }: GraphProps) {
  const value = graph.nodes[selected]!;
  const type = types?.get(selected);
  const update = (next: Expression | null) =>
    void apply({ kind: "node", id, node: selected, value: next });
  return (
    <Group
      title={[selected, selected === value.op ? undefined : value.op, type]
        .filter(Boolean)
        .join(" · ")}
    >
      {value.op === "constant" &&
        (typeof value.value === "number" ? (
          <NumberEdit
            label={words.value}
            value={value.value}
            onChange={(n) => update({ ...value, value: n })}
          />
        ) : (
          value.value.map((n, i) => (
            <NumberEdit
              key={i}
              label={"XYZW"[i]!}
              value={n}
              onChange={(number) => {
                const vector = Array.from(value.value as readonly number[]);
                vector[i] = number;
                update({ ...value, value: vector });
              }}
            />
          ))
        ))}
      {value.op === "curve" && (
        <FieldRow>
          <FieldLabel>{words.source}</FieldLabel>
          <Select
            label={words.source}
            value={value.curve}
            items={curves.map((value) => ({ value, title: value }))}
            onChange={(curve) => update({ ...value, curve })}
          />
        </FieldRow>
      )}
      {value.op === "input" && (
        <FieldRow>
          <FieldLabel>{words.inputs}</FieldLabel>
          <Select
            label={words.inputs}
            value={value.input}
            items={Object.keys(graph.inputs ?? {}).map((value) => ({ value, title: value }))}
            onChange={(input) => update({ ...value, input })}
          />
        </FieldRow>
      )}
      {value.op === "event" && (
        <>
          <NumberEdit
            label={words.eventSlot}
            integer
            min={0}
            max={(composition?.events?.[value.event]?.capacity ?? 1) - 1}
            value={value.slot}
            onChange={(slot) => update({ ...value, slot })}
          />
          <FieldRow>
            <FieldLabel>{value.event}</FieldLabel>
            <Select
              label={value.event}
              value={value.field}
              items={["age", ...Object.keys(composition?.events?.[value.event]?.fields ?? {})].map(
                (name) => ({ value: name, title: name }),
              )}
              onChange={(field) => update({ ...value, field })}
            />
          </FieldRow>
        </>
      )}
      {value.op === "parameter" && (
        <FieldRow>
          <FieldLabel>{words.parameter}</FieldLabel>
          <Select
            label={words.parameter}
            value={value.name}
            items={Object.keys(composition?.parameters ?? {}).map((name) => ({
              value: name,
              title: name,
            }))}
            onChange={(name) => update({ ...value, name })}
          />
        </FieldRow>
      )}
      {value.op === "swizzle" && (
        <Text
          label={words.swizzle}
          value={value.channels}
          onChange={(channels) => update({ ...value, channels })}
        />
      )}
      {value.op === "attribute" &&
        (graph.shader ? (
          <FieldRow>
            <FieldLabel>{words.attributes}</FieldLabel>
            <Select
              label={words.attributes}
              value={value.attribute}
              items={shaderAttributes(graph.shader).map((name) => ({ value: name, title: name }))}
              onChange={(attribute) => update({ ...value, attribute })}
            />
          </FieldRow>
        ) : (
          <Text
            label={words.attributes}
            value={value.attribute}
            onChange={(attribute) => update({ ...value, attribute })}
          />
        ))}
      {vfxNodePorts(value).map(([field, from]) => (
        <FieldRow key={field}>
          <FieldLabel>{field}</FieldLabel>
          <Choice
            label={field}
            shown={types?.has(from.node) ? from.node + " · " + types.get(from.node) : from.node}
            current={from.node}
            empty={words.empty}
            items={Object.entries(graph.nodes).map(([name, node]) => ({
              id: name,
              title: name,
              hint: types?.get(name) ?? node.op,
              keywords: node.op,
              disabled: name === selected,
            }))}
            onPick={(name) =>
              void apply({ kind: "connect", id, node: selected, input: field, source: port(name) })
            }
          />
        </FieldRow>
      ))}
      <div {...stylex.props(styles.row)}>
        <Button
          disabled={!!composition && !!type && type !== "vec4"}
          pressed={graph.output.node === selected}
          onClick={() => void apply({ kind: "output", id, output: port(selected) })}
        >
          {words.output}
        </Button>
        <Button
          look="quiet"
          icon="trash"
          disabled={graph.output.node === selected}
          onClick={() => update(null)}
        >
          {words.clear}
        </Button>
      </div>
    </Group>
  );
}
