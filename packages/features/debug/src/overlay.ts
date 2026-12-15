import type { EntityId } from "@takten/ecs";
import type { App, Plugin } from "@takten/core";
import type { LogRecord } from "@takten/log";
import { FRAME_ORDER, Render, type DebugRow, type RenderStats } from "@takten/render";
import {
  Box,
  Column,
  For,
  Grid,
  Icon,
  onCleanup,
  Row,
  Scroll,
  Show,
  signal,
  Text,
  UiApi,
  useFrame,
  useUi,
  type Color,
  type ReadSignal,
  type UiChild,
} from "@takten/ui";
import { Button, Select, Tabs, TextInput, Toggle } from "@takten/ui-kit";

import { isPromiseLike } from "./commands";
import {
  Debug,
  entityName,
  SPAN_ROWS,
  type DebugApi,
  type DebugCommandField,
  type DebugCommandSummary,
  type LayerSwitch,
  type Samples,
  type SpanTiming,
} from "./index";

/** Seconds between two looks at the numbers; faster ones cannot be read. */
const REFRESH = 0.25;
const BARS = 60;
const GRAPH_HEIGHT = 44;
/** One frame at 60 Hz: more is red. */
const FRAME_MS = 1000 / 60;
const LOG_LINES = 60;
const TIMED_ROWS = 24;

const ms = (value: number) => value.toFixed(value < 10 ? 2 : 1);

const LEVEL_COLORS: Partial<Record<LogRecord["level"], Color>> = {
  warning: "warning",
  error: "danger",
  fatal: "danger",
};

const STATE_COLORS: Record<NonNullable<DebugRow["state"]>, Color> = {
  good: "success",
  bad: "danger",
  busy: "warning",
};

/** Reads something a few times a second. */
function sampled<T>(read: () => T): ReadSignal<T> {
  const value = signal(read());
  let wait = REFRESH;
  useFrame((dt) => {
    wait -= dt;
    if (wait > 0) return;
    wait = REFRESH;
    value.set(read());
  });
  return value;
}

/** Bars from old to new; `top` is the milliseconds of a full one. They only move, which costs no layout. */
function Graph(title: string, samples: Samples, top: () => number): UiChild {
  const last = sampled(() => `${ms(samples.mean())}  max ${ms(samples.max())} ms`);
  const bars = Array.from({ length: BARS }, (_, i) => {
    const value = signal(0);
    useFrame(() => value.set(samples.at(BARS - 1 - i)));
    return Box({
      grow: 1,
      height: GRAPH_HEIGHT,
      y: () => GRAPH_HEIGHT * (1 - Math.min(1, value() / top())),
      background: () => (value() > FRAME_MS * 1.1 ? "danger" : "success"),
    });
  });
  return Column({ gap: "xs" }, [
    Row({ justify: "between" }, [Text(title), Text(last, { tabularNumbers: true })]),
    Box(
      { height: GRAPH_HEIGHT, overflow: "hidden", background: "sunken", radius: "sm" },
      Row({ height: GRAPH_HEIGHT }, bars),
    ),
  ]);
}

const pair = (name: UiChild, value: UiChild): UiChild =>
  Row({ justify: "between", gap: "md", align: "start" }, [name, value]);

/** One cell per step, the stronger the brighter. */
const Timeline = (values: ReadSignal<readonly number[]>): UiChild =>
  Row(
    { height: 8, marginBottom: "xs", background: "sunken" },
    Array.from({ length: values().length }, (_, i) =>
      Box({ grow: 1, height: 8, background: "accent", opacity: () => values()[i] ?? 0 }),
    ),
  );

/** What a layer says. Lines have no identity of their own: trees and logs change as a whole. */
function Rows(rows: () => readonly DebugRow[]): UiChild {
  return Column({}, [
    For(rows, (row) => [
      pair(
        Text(() => row().name, {
          paddingLeft: () => 12 * (row().depth ?? 0),
          color: () => {
            const { state } = row();
            return state ? STATE_COLORS[state] : "text";
          },
        }),
        Text(() => row().value, { textAlign: "end", shrink: 1, tabularNumbers: true }),
      ),
      Show(
        () => row().timeline,
        (timeline) => Timeline(timeline),
      ),
    ]),
  ]);
}

const size = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const STATS: readonly (readonly [name: string, value: (s: Readonly<RenderStats>) => string])[] = [
  ["Draws", (s) => String(s.draws)],
  ["Vertices", (s) => String(s.vertices)],
  ["Passes", (s) => String(s.passes)],
  ["Targets bound", (s) => String(s.targetSwitches)],
  ["Mask changes", (s) => String(s.maskSwitches)],
  ["Shaders built", (s) => String(s.programsCompiled)],
  ["Uploads", (s) => size(s.uploadBytes)],
  ["Textures", (s) => size(s.textureBytes)],
  ["Targets", (s) => size(s.targetBytes)],
];

function RenderNumbers(app: App): UiChild {
  const { stats } = app.get(Render);
  return Grid(
    { columns: 2, columnGap: "lg" },
    STATS.map(([name, value]) =>
      pair(
        Text(name, { color: "textMuted" }),
        Text(
          sampled(() => value(stats)),
          { tabularNumbers: true },
        ),
      ),
    ),
  );
}

const OUTCOME_COLORS: Record<SpanTiming["outcome"], Color> = {
  done: "text",
  failed: "danger",
  interrupted: "warning",
};

const spanValue = ({ ms: elapsed, outcome }: SpanTiming): string => {
  const suffix = outcome === "done" ? "" : ` ${outcome}`;
  return `${ms(elapsed)} ms${suffix}`;
};

function TimePage(app: App, debug: DebugApi): UiChild {
  const { timings } = debug;
  const rows = sampled(() =>
    timings
      .list()
      .filter((t) => t.enabled)
      .slice(0, TIMED_ROWS),
  );
  const spans = sampled(() => {
    const seen = new Map<string, number>();
    return timings.spans(SPAN_ROWS).map((span) => {
      const base = `${span.name}@${span.start}`;
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      return { key: `${base}#${count}`, span };
    });
  });
  return Column({ gap: "md" }, [
    Graph("Frame", timings.interval, () => 2 * FRAME_MS),
    Graph(
      "Step",
      timings.step,
      sampled(() => Math.max(0.5, timings.step.max())),
    ),
    RenderNumbers(app),
    Show(
      () => spans().length > 0,
      () =>
        Column({ gap: "xs" }, [
          Box({ height: 1, background: "border" }),
          Text("Startup & Load", { fontWeight: "bold" }),
          For(
            spans,
            (row) =>
              pair(
                Text(() => row().span.name, { color: () => OUTCOME_COLORS[row().span.outcome] }),
                Text(() => spanValue(row().span), {
                  color: () => OUTCOME_COLORS[row().span.outcome],
                  tabularNumbers: true,
                }),
              ),
            { by: (row) => row.key },
          ),
        ]),
    ),
    Column({}, [
      For(
        rows,
        (row) =>
          pair(
            Text(() => row().name),
            Text(() => ms(row().ms), { tabularNumbers: true }),
          ),
        { by: (row) => `${row.phase}/${row.name}` },
      ),
    ]),
  ]);
}

function WorldPage(debug: DebugApi): UiChild {
  const stats = sampled(() => debug.stats());
  const counts = () =>
    Object.entries(stats().componentCounts)
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1]);
  return Column({}, [
    pair(
      Text("Entities"),
      Text(() => `${stats().aliveCount} / ${stats().maxEntities}`),
    ),
    pair(
      Text("Snapshot"),
      Text(() => `${Math.round(stats().arenaByteLength / 1024)} KB`),
    ),
    Box({ height: 1, background: "border", marginY: "sm" }),
    For(
      counts,
      (row) =>
        pair(
          Text(() => row()[0]),
          Text(() => String(row()[1]), { tabularNumbers: true }),
        ),
      { by: ([name]) => name },
    ),
  ]);
}

function EntityPage(
  app: App,
  debug: DebugApi,
  selected: ReadSignal<EntityId | undefined>,
  pick: () => void,
): UiChild {
  const seen = sampled(() => {
    const entity = selected();
    return entity === undefined ? undefined : debug.describe(entity);
  });
  // A new choice shows at once, not at the next look.
  const shown = () => {
    const entity = selected();
    if (entity === undefined) return undefined;
    return seen()?.entity === entity ? seen() : debug.describe(entity);
  };
  return Column({ gap: "md" }, [
    Row({ gap: "md" }, [
      Button({ onPress: pick }, "Pick"),
      Text(() => {
        const entity = selected();
        return entity === undefined ? "" : entityName(app.world, entity);
      }),
    ]),
    For(
      () => shown()?.layers ?? [],
      (layer) =>
        Column({}, [Text(() => layer().name, { fontWeight: "bold" }), Rows(() => layer().rows)]),
      { by: (layer) => layer.name },
    ),
    For(
      () => shown()?.components ?? [],
      (component) =>
        Column({}, [
          Text(() => component().name, { fontWeight: "bold" }),
          For(
            () => component().fields,
            (field) =>
              pair(
                Text(() => field()[0], { color: "textMuted" }),
                Text(() => field()[1], { textAlign: "end", shrink: 1 }),
              ),
            { by: ([name]) => name },
          ),
        ]),
      { by: (component) => component.name },
    ),
  ]);
}

function LayersPage(app: App, layers: readonly LayerSwitch[]): UiChild {
  const { channels } = app.get(Render).debug;
  return Column({ gap: "sm" }, [
    layers.map((layer) => {
      const on = signal(layer.enabled);
      return [
        Toggle({ value: on, onChange: (value) => (layer.enabled = value) }, Text(layer.name)),
        Show(on, () => Rows(sampled(() => layer.rows()))),
      ];
    }),
    For(
      sampled(() => [...channels]),
      (entry) => {
        const [name, channel] = entry();
        const on = signal(channel.enabled);
        return Toggle({ value: on, onChange: (value) => (channel.enabled = value) }, Text(name));
      },
      { by: ([name]) => name },
    ),
  ]);
}

const partText = (part: unknown) =>
  typeof part === "object" && !(part instanceof Error) ? JSON.stringify(part) : String(part);

/** With the step it was written in, which `logPlugin` adds. */
function logText({ category, message, properties }: LogRecord): string {
  const step = typeof properties.step === "number" ? `${properties.step} ` : "";
  return `${step}${category.join(".")}: ${message.map(partText).join("")}`;
}

const LEVEL_RANKS: Readonly<Record<LogRecord["level"], number>> = {
  trace: 0,
  debug: 1,
  info: 2,
  warning: 3,
  error: 4,
  fatal: 5,
};

/** What the log page can leave out: the least level shown, by its button. */
const LOG_FILTERS = [
  ["All", "trace"],
  ["Warnings", "warning"],
  ["Errors", "error"],
] as const;

function LogPage(debug: DebugApi): UiChild {
  const least = signal<LogRecord["level"]>("trace");
  const records = sampled(() => {
    const rank = LEVEL_RANKS[least()];
    const shown = debug.log?.records().filter((r) => LEVEL_RANKS[r.level] >= rank) ?? [];
    return shown.slice(-LOG_LINES).reverse();
  });
  return Column({ gap: "xs" }, [
    Row(
      { gap: "xs" },
      LOG_FILTERS.map(([label, level]) =>
        Button(
          {
            variant: () => (least() === level ? "primary" : "secondary"),
            size: "sm",
            onPress: () => least.set(level),
          },
          label,
        ),
      ),
    ),
    For(
      records,
      (record) =>
        Text(() => logText(record()), {
          color: () => LEVEL_COLORS[record().level] ?? "text",
        }),
      { by: (record) => record },
    ),
  ]);
}

function formatCommandResult(name: string, result: unknown): string {
  if (result === undefined) return `${name}: ok`;
  if (typeof result === "string" || typeof result === "number" || typeof result === "boolean") {
    return `${name}: ${String(result)}`;
  }
  try {
    return `${name}: ${JSON.stringify(result)}`;
  } catch {
    return `${name}: ok`;
  }
}

type FieldReader = () => { readonly include: boolean; readonly value: unknown };

function fieldControl(
  cmdName: string,
  field: DebugCommandField,
): { readonly view: UiChild; readonly read: FieldReader } {
  const controlLabel = `${cmdName}.${field.name}`;
  if (field.kind === "boolean") {
    const val = signal(typeof field.defaultValue === "boolean" ? field.defaultValue : false);
    return {
      view: Toggle(
        { label: controlLabel, value: val, onChange: (v) => val.set(v) },
        Text(field.name),
      ),
      read: () => ({ include: true, value: val() }),
    };
  }
  if (field.kind === "enum" && field.options && field.options.length > 0) {
    const initial =
      field.defaultValue !== undefined &&
      field.options.some((opt) => Object.is(opt, field.defaultValue))
        ? (field.defaultValue as string | number | boolean)
        : field.options[0]!;
    const val = signal<string | number | boolean>(initial);
    return {
      view: Column({ gap: "xs" }, [
        Text(field.name, { color: "textMuted" }),
        Select({
          label: controlLabel,
          value: val,
          onChange: (v) => val.set(v),
          options: field.options.map((option) => ({ value: option, label: String(option) })),
        }),
      ]),
      read: () => ({ include: true, value: val() }),
    };
  }
  const initialText =
    field.defaultValue === undefined
      ? ""
      : field.kind === "json"
        ? JSON.stringify(field.defaultValue)
        : String(field.defaultValue);
  const text = signal(initialText);
  return {
    view: Column({ gap: "xs" }, [
      Text(field.required ? `${field.name} *` : field.name, { color: "textMuted" }),
      TextInput({
        label: controlLabel,
        value: text,
        onChange: (v) => text.set(v),
        placeholder: field.kind,
      }),
    ]),
    read: () => {
      const raw = text();
      const trimmed = raw.trim();
      if (field.kind === "number" || field.kind === "integer") {
        if (trimmed === "") return { include: false, value: undefined };
        const parsed = Number(trimmed);
        return { include: true, value: Number.isNaN(parsed) ? trimmed : parsed };
      }
      if (field.kind === "json") {
        if (trimmed === "") return { include: false, value: undefined };
        return { include: true, value: JSON.parse(trimmed) };
      }
      if (!field.required && raw === "") return { include: false, value: undefined };
      return { include: true, value: raw };
    },
  };
}

function CommandForm(
  cmd: DebugCommandSummary,
  exec: (name: string, input: unknown) => void,
  onInvalidJson: (name: string, message: string) => void,
): UiChild {
  if (cmd.fields.length > 0) {
    const controls = cmd.fields.map((field) => ({
      name: field.name,
      ...fieldControl(cmd.name, field),
    }));
    const submit = () => {
      const payload: Record<string, unknown> = {};
      try {
        for (const item of controls) {
          const { include, value } = item.read();
          if (include) payload[item.name] = value;
        }
      } catch (err) {
        onInvalidJson(cmd.name, err instanceof Error ? err.message : String(err));
        return;
      }
      exec(cmd.name, payload);
    };
    return Column({ gap: "xs", padding: "xs", radius: "sm", background: "sunken" }, [
      ...controls.map((c) => c.view),
      Button({ size: "sm", variant: "primary", label: `Run ${cmd.name}`, onPress: submit }, "Run"),
    ]);
  }
  const rawJson = signal("{}");
  const submitRaw = () => {
    let payload: unknown;
    try {
      payload = JSON.parse(rawJson());
    } catch (err) {
      onInvalidJson(cmd.name, err instanceof Error ? err.message : String(err));
      return;
    }
    exec(cmd.name, payload);
  };
  return Column({ gap: "xs", padding: "xs", radius: "sm", background: "sunken" }, [
    TextInput({
      label: `${cmd.name}.json`,
      value: rawJson,
      onChange: (v) => rawJson.set(v),
      placeholder: "{}",
    }),
    Button({ size: "sm", variant: "primary", label: `Run ${cmd.name}`, onPress: submitRaw }, "Run"),
  ]);
}

function CommandsPage(debug: DebugApi): UiChild {
  const list = signal(debug.commands.list());
  onCleanup(debug.commands.onChange(() => list.set(debug.commands.list())));
  const expanded = signal<string | undefined>(undefined);
  const status = signal<{ readonly ok: boolean; readonly text: string } | undefined>(undefined);

  const exec = (name: string, input: unknown) => {
    try {
      const result = debug.commands.run(name, input);
      if (isPromiseLike(result)) {
        status.set({ ok: true, text: `${name}: running...` });
        Promise.resolve(result).then(
          (value) => status.set({ ok: true, text: formatCommandResult(name, value) }),
          (err) =>
            status.set({ ok: false, text: err instanceof Error ? err.message : String(err) }),
        );
        return;
      }
      status.set({ ok: true, text: formatCommandResult(name, result) });
    } catch (err) {
      status.set({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  return Column({ gap: "sm" }, [
    Show(status, (entry) =>
      Text(() => entry().text, {
        color: () => (entry().ok ? "success" : "danger"),
      }),
    ),
    For(
      list,
      (item) => {
        const cmd = item();
        return Column({ gap: "xs" }, [
          Row({ justify: "between", align: "center", gap: "sm" }, [
            Text(cmd.category ? `${cmd.category}/${cmd.name}` : cmd.name, { fontWeight: "bold" }),
            cmd.takesInput
              ? Button(
                  {
                    size: "sm",
                    label: `Args ${cmd.name}`,
                    onPress: () => expanded.set(expanded() === cmd.name ? undefined : cmd.name),
                  },
                  Text(() => (expanded() === cmd.name ? "Hide" : "Args")),
                )
              : Button(
                  { size: "sm", label: `Run ${cmd.name}`, onPress: () => exec(cmd.name, {}) },
                  "Run",
                ),
          ]),
          Text(cmd.description, { color: "textMuted" }),
          ...(cmd.presets.length > 0
            ? [
                Row(
                  { gap: "xs" },
                  cmd.presets.map((preset) =>
                    Button(
                      {
                        size: "sm",
                        variant: "secondary",
                        label: `${cmd.name}:${preset.label}`,
                        onPress: () => exec(cmd.name, preset.input),
                      },
                      preset.label,
                    ),
                  ),
                ),
              ]
            : []),
          Show(
            () => cmd.takesInput && expanded() === cmd.name,
            () =>
              CommandForm(cmd, exec, (name, msg) =>
                status.set({ ok: false, text: `${name}: invalid JSON (${msg})` }),
              ),
          ),
        ]);
      },
      { by: (cmd) => cmd.name },
    ),
  ]);
}

function Overlay(app: App, debug: DebugApi): UiChild {
  const ui = useUi();
  const open = signal(false);
  const picking = signal(false);
  const page = signal("time");
  const hasCommands = () => debug.commands.enabled && debug.commands.list().length > 0;
  onCleanup(
    debug.commands.onChange(() => {
      if (!hasCommands() && page() === "commands") page.set("time");
    }),
  );
  const switches = debug.layers.filter((layer) => layer.switchable);
  const selected = signal<EntityId | undefined>(undefined);
  const select = (entity: EntityId | undefined) => {
    debug.selected = entity;
    selected.set(entity);
  };
  /** A press on the same place again takes the next entity below. */
  const pickAt = (x: number, y: number) => {
    const { scale } = ui.viewport();
    const found = debug.entitiesAt(x * scale, y * scale);
    const at = found.indexOf(selected() as EntityId);
    select(found[(at + 1) % Math.max(1, found.length)]);
  };
  const { stats } = app.get(Render);
  const rate = sampled(() => {
    const interval = debug.timings.interval.mean();
    const draws = stats.draws === 0 ? "" : `  ${stats.draws} draws`;
    return interval === 0 ? "" : `${Math.round(1000 / interval)} fps${draws}`;
  });
  const scroll = (content: () => UiChild) => () =>
    Scroll({ height: () => Math.min(360, ui.viewport().height * 0.5) }, content());

  return Box({ position: "absolute", inset: 0, fontSize: "xs" }, [
    Show(picking, () =>
      Box({
        position: "absolute",
        inset: 0,
        hit: "block",
        onPointerDown: (e) => pickAt(e.x, e.y),
      }),
    ),
    Column({ position: "absolute", top: 8, left: 8, gap: "xs", align: "start" }, [
      Button(
        {
          label: "Debug",
          onPress() {
            open.set(!open());
            if (open()) return;
            picking.set(false);
            select(undefined);
          },
        },
        Text(rate, { tabularNumbers: true }),
      ),
      Show(
        () => open() && !picking(),
        () => {
          const showCommands = hasCommands();
          if (!showCommands && page() === "commands") page.set("time");
          return Box(
            {
              width: () => Math.min(380, ui.viewport().width - 16),
              padding: "md",
              radius: "md",
              background: "surface/90",
              hit: "block",
            },
            Tabs({
              value: page,
              tabs: [
                { id: "time", label: "Time", content: scroll(() => TimePage(app, debug)) },
                { id: "world", label: "World", content: scroll(() => WorldPage(debug)) },
                {
                  id: "entity",
                  label: "Entity",
                  content: scroll(() => EntityPage(app, debug, selected, () => picking.set(true))),
                },
                {
                  id: "layers",
                  label: "Layers",
                  content: scroll(() => LayersPage(app, switches)),
                },
                ...(showCommands
                  ? [
                      {
                        id: "commands",
                        label: "Commands",
                        content: scroll(() => CommandsPage(debug)),
                      },
                    ]
                  : []),
                ...(debug.log
                  ? [{ id: "log", label: "Log", content: scroll(() => LogPage(debug)) }]
                  : []),
              ],
            }),
          );
        },
      ),
      Show(picking, () =>
        Button({ label: "Done", onPress: () => picking.set(false) }, [
          Icon({ name: "check" }),
          Text(() => {
            const entity = selected();
            return entity === undefined ? "" : entityName(app.world, entity);
          }),
        ]),
      ),
    ]),
  ]);
}

/**
 * Shows the data of `debugPlugin` on top of the game. Import it in development entries only: a build that does not
 * import it contains none of it.
 */
export const debugOverlay: Plugin = {
  name: "debug.overlay",
  requires: ["debug", "ui"],
  build(b) {
    b.presentationFrame(
      "debug.overlay",
      (app) => {
        let mounted = false;
        return () => {
          if (mounted) return;
          mounted = true;
          // In the first frame, so that it is above what the game mounted before it started.
          app.get(UiApi).mount(() => Overlay(app, app.get(Debug)));
        };
      },
      FRAME_ORDER.views + 2,
    );
  },
};
