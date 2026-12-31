import * as stylex from "@stylexjs/stylex";
import { freeName } from "@takten/commands";
import {
  componentFieldValue,
  type ComponentRegistry,
  documentKind,
  type ResolvedDocument,
  type ResolvedEntity,
} from "@takten/scene";
import { RequestError } from "@takten/session/client";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { bytesText } from "../../plugins/assets/model";
import { AxisField, Button, CheckboxRow, IconButton, Select, TextInput, dragValue } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { useDocument, useEditor, useSession, useUi } from "../hooks";
import { lighting as copy } from "../messages/lightBake";
import { useStore } from "../store";
import { previewComponent } from "../tree";
import { editorLocale } from "../messages/play";
import {
  changedSources,
  compareLighting,
  reviewLighting,
  saveLighting,
  validLightPath,
  type LightingCandidate,
} from "./lightBake";
import type { EditView } from "./editView";

const styles = stylex.create({
  panel: {
    position: "absolute",
    bottom: space.xl,
    backgroundColor: color.panel,
    color: color.ink,
    boxShadow: color.shadow,
    borderRadius: radius.panel,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
    overflowWrap: "anywhere",
    padding: space.xs,
  },
  open: {
    width: 292,
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    padding: space.l,
    maxHeight: "calc(100% - 94px)",
    overflow: "auto",
  },
  aboveSelection: {
    bottom: `calc(${size.control} + 20px)`,
    // The spatial toolbar can wrap to three rows above the selection button.
    maxHeight: `calc(100% - 4 * ${size.control} - 44px)`,
  },
  place: (left: number, right: number) => ({
    insetInlineEnd: right,
    maxWidth: "calc(100% - " + (left + right) + "px)",
  }),
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    justifyContent: "space-between",
    flexWrap: "wrap",
  },
  heading: { fontWeight: font.strong, minWidth: 0, flex: "1 1 0" },
  caption: { color: color.muted },
  list: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(124px, 100%), 1fr))",
    columnGap: space.s,
    maxHeight: 168,
    overflowY: "auto",
  },
  listTitle: { gridColumn: "1 / -1" },
  vector: {
    display: "grid",
    gridTemplateColumns: "4em repeat(3,minmax(0,1fr))",
    alignItems: "center",
    gap: space.xs,
  },
  path: { userSelect: "text" },
  error: { color: color.error, userSelect: "text" },
  fill: { minWidth: 0, flex: "1 1 120px" },
  compact: { width: "auto" },
});

type Insets = { left: number; right: number; aboveSelection: boolean };
type Kind = "shadow" | "probe";
type Target = { view: EditView | null; scene: ResolvedDocument; selected: ResolvedEntity };
type State =
  | { kind: "setup"; error?: string }
  | { kind: "loading" }
  | { kind: "binding"; candidate: LightingCandidate }
  | { kind: "compare"; candidate: LightingCandidate; shown: boolean; show: (next: boolean) => void }
  | { kind: "saving" }
  | { kind: "saved"; revision: string; name?: string };

export function LightReview({ view, ...insets }: { view: EditView | null } & Insets) {
  const editor = useEditor();
  const open = useDocument();
  const selection = useUi((state) => state.selection);
  const wanted = useStore(editor.pose, (state) => state.wanted);
  const [id] = selection;
  if (
    !id ||
    selection.length !== 1 ||
    open.kind !== "ok" ||
    open.live ||
    wanted?.file === open.file ||
    documentKind(open.file) !== "scene"
  )
    return null;
  const selected = open.resolved.entities.get(id);
  if (!selected) return null;
  const kinds: Kind[] = [];
  if (previewComponent(selected, "Light3D")?.kind === "directional") kinds.push("shadow");
  if (previewComponent(selected, "LightProbeVolume3D")) kinds.push("probe");
  if (!kinds.length) return null;
  return (
    <Chooser
      key={JSON.stringify([open.file, id, kinds])}
      view={view}
      kinds={kinds}
      scene={open.resolved}
      selected={selected}
      {...insets}
    />
  );
}

function Chooser({
  left,
  right,
  aboveSelection,
  kinds,
  ...target
}: Target & Insets & { kinds: Kind[] }) {
  const [choice, choose] = useState<{ kind: Kind; panel: "actions" | "review" }>();
  const reviewing = choice?.panel === "review";
  return (
    <div
      role="region"
      aria-label={copy.review}
      {...stylex.props(
        styles.panel,
        styles.place(left, right),
        reviewing ? styles.open : styles.row,
        aboveSelection && styles.aboveSelection,
      )}
    >
      {reviewing ? (
        <Review
          {...target}
          kind={choice.kind}
          close={() => choose({ kind: choice.kind, panel: "actions" })}
        />
      ) : (
        kinds.map((item) => (
          <Button
            key={item}
            look="quiet"
            icon="light"
            autoFocus={choice?.kind === item}
            disabled={!target.view}
            onClick={() => choose({ kind: item, panel: "review" })}
          >
            {copy[item]}
          </Button>
        ))
      )}
    </div>
  );
}

const axes = ["x", "y", "z"] as const;
type Grid = Record<(typeof axes)[number], number>;
function Dimensions({
  label,
  value,
  change,
  integer = false,
}: {
  label: string;
  value: Grid;
  change: (next: Grid) => void;
  integer?: boolean;
}) {
  return (
    <div {...stylex.props(styles.vector)}>
      <span {...stylex.props(styles.caption)}>{label}</span>
      {axes.map((axis) => {
        const update = (next: number) => change({ ...value, [axis]: next });
        return (
          <AxisField
            key={axis}
            axis={axis.toUpperCase()}
            label={label + " " + axis.toUpperCase()}
            value={value[axis]}
            min={integer ? 1 : 0.000001}
            max={Infinity}
            step={integer ? 1 : 0.1}
            integer={integer}
            onChange={update}
            onDrag={() => dragValue(value[axis], update)}
          />
        );
      })}
    </div>
  );
}

interface Item {
  id: string;
  info: string;
}
function Inputs({
  title,
  items,
  selected,
  select,
}: {
  title: string;
  items: Item[];
  selected: string[];
  select: (ids: string[]) => void;
}) {
  return (
    <>
      <span {...stylex.props(styles.caption, styles.listTitle)}>{title}</span>
      {items.map(({ id, info }) => (
        <CheckboxRow
          key={id}
          label={id + " · " + info}
          checked={selected.includes(id)}
          onChange={(checked) =>
            select(checked ? [...selected, id] : selected.filter((item) => item !== id))
          }
        />
      ))}
    </>
  );
}

function contributors(scene: ResolvedDocument, shadow: boolean, registry: ComponentRegistry) {
  const models: Item[] = [];
  const lights: Item[] = [];
  const title = (type: string, kind: string) =>
    registry.get(type)?.labels.get("kind")?.enumTitles.get(kind)?.[editorLocale] ?? kind;
  for (const entity of scene.entities.values()) {
    const model = previewComponent(entity, "Model3D");
    const shape = model ?? previewComponent(entity, "Primitive3D");
    if (shape && (!shadow || shape.castShadow))
      models.push({
        id: entity.id,
        info: model ? String(model.source) : title("Primitive3D", String(shape.kind ?? "box")),
      });
    const light = previewComponent(entity, "Light3D");
    if (!shadow && light && ["directional", "point", "spot"].includes(String(light.kind)))
      lights.push({ id: entity.id, info: title("Light3D", String(light.kind)) });
  }
  return { models, lights };
}

function Review({
  kind,
  scene,
  selected,
  view,
  close,
}: Target & { kind: Kind; close: () => void }) {
  const editor = useEditor();
  const { file } = scene;
  const { id: target } = selected;
  const shadow = kind === "shadow";
  const suffix = shadow ? ".layers.png" : ".probes";
  const assets = useSession((s) => s.assets);
  const data = useSession((s) => s.data);
  const revision = useSession((s) => s.status.revision);
  const drafts = useSession((s) => JSON.stringify(s.status.sourceDrafts));
  const connected = useSession((s) => s.connection);
  const [state, set] = useState<State>({ kind: "setup" });
  const [checkedSurfaces, select] = useState<string[]>([]);
  const [checkedEmitters, illuminate] = useState<string[]>([]);
  const [path, setPath] = useState(
    () => freeName(target.replaceAll("/", "-"), (name) => assets.includes(name + suffix)) + suffix,
  );
  const [savedPath, open] = useState("");
  const [size, resize] = useState({ x: 6, y: 4, z: 6 });
  const [resolution, sample] = useState({ x: 4, y: 3, z: 4 });
  const [side, setSide] = useState(512);
  const controller = useRef<AbortController | null>(null);
  const { models, lights } = useMemo(
    () => contributors(scene, shadow, editor.registry),
    [scene, shadow, editor.registry],
  );
  const savedFiles = assets.filter((asset) => asset.endsWith(suffix));
  const saved = savedFiles.includes(savedPath) ? savedPath : "";
  const surfaces = checkedSurfaces.filter((id) => models.some((item) => item.id === id));
  const emitters = checkedEmitters.filter((id) => lights.some((item) => item.id === id));
  const inputs = [
    file,
    ...models.filter((m) => surfaces.includes(m.id)).map((m) => m.id + " (" + m.info + ")"),
    ...emitters,
  ];
  function start() {
    controller.current?.abort();
    const task = new AbortController();
    controller.current = task;
    return task.signal;
  }
  function fail(error: unknown) {
    controller.current?.abort();
    set({ kind: "setup", error: error instanceof Error ? error.message : String(error) });
  }
  function changed(candidate?: LightingCandidate) {
    const signal = start();
    const expire = (paths: readonly string[]) =>
      set({ kind: "setup", error: copy.changed + (paths.length ? paths : inputs).join(", ") });
    expire([]);
    if (candidate?.bake && Object.keys(candidate.bake.sources).length) {
      void changedSources(editor, candidate.bake, signal).then(
        (paths) => {
          if (!signal.aborted && paths.length) expire(paths);
        },
        (error) => {
          if (!signal.aborted) fail(error);
        },
      );
    }
  }
  useLayoutEffect(() => () => controller.current?.abort(), []);
  const candidate =
    state.kind === "compare" || state.kind === "binding" ? state.candidate : undefined;
  useLayoutEffect(() => {
    if (state.kind === "loading" || candidate) changed(candidate);
  }, [scene, data, revision, drafts, connected]);
  // File notifications can arrive after a newer bake has already captured the file.
  // A replacement viewport must recheck the candidate's revision before drawing it.
  useLayoutEffect(() => {
    if (!candidate) return;
    if (!view) {
      set({ kind: "binding", candidate });
      return;
    }
    const task = new AbortController();
    void compareLighting(view, file, target, candidate, task.signal).then(
      (show) => {
        if (task.signal.aborted || editor.view.state.current !== view) return;
        show(true);
        set({ kind: "compare", candidate, shown: true, show });
      },
      (error) => {
        if (task.signal.aborted || editor.view.state.current !== view) return;
        if (error instanceof RequestError && error.code === "CONFLICT") changed(candidate);
        else fail(error);
      },
    );
    return () => task.abort();
  }, [view, candidate]);
  async function bake() {
    if (!view) return;
    const signal = start();
    set({ kind: "loading" });
    try {
      const { revision: expectedRevision } = await editor.connection.request({ type: "list" });
      signal.throwIfAborted();
      const base = { file, target, surfaces, expectedRevision };
      const candidate = await reviewLighting(
        view,
        shadow
          ? { ...base, kind: "shadow", side }
          : { ...base, kind: "probe", size, resolution, emitters },
        saved,
        signal,
      );
      signal.throwIfAborted();
      set({ kind: "binding", candidate });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof RequestError && error.code === "CONFLICT") changed();
      else fail(error);
    }
  }
  async function save() {
    if (state.kind !== "compare") return;
    const signal = start();
    set({ kind: "saving" });
    try {
      const receipt = await saveLighting(editor, state.candidate, path, signal);
      if (!signal.aborted)
        set({ kind: "saved", revision: receipt.revision, name: state.candidate.bake?.name });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof RequestError && error.code === "CONFLICT") changed(state.candidate);
      else fail(error);
    }
  }
  async function assign(expectedRevision: string) {
    const domain =
      selected.domain === "presentation" || selected.presentation?.Light3D
        ? { domain: "presentation" }
        : {};
    const input = {
      file,
      entity: target,
      ...domain,
      component: "Light3D",
      fields: { bakedShadow: saved || path },
    };
    if (await editor.sendAll("component.set", [{ name: "component.set", input }], expectedRevision))
      close();
  }
  function edit() {
    controller.current?.abort();
    set({ kind: "setup" });
  }
  const valid = validLightPath(path, kind);
  const occupied = assets.includes(path);
  const lock = editor.lockOf(target, "Light3D", "bakedShadow");
  const light = previewComponent(selected, "Light3D");
  const value = (key: string) =>
    light && String(componentFieldValue(editor.registry.get("Light3D")!, light, key));
  const source =
    state.kind === "saved" ? state.name : previewComponent(selected, "LightProbeVolume3D")?.source;
  const canReview =
    view && connected === "open" && (saved || (surfaces.length > 0 && valid && !occupied));
  return (
    <>
      <div {...stylex.props(styles.row)}>
        <strong {...stylex.props(styles.heading)}>
          {copy[kind]} · {target}
        </strong>
        <IconButton
          label={copy.close}
          icon="close"
          autoFocus
          small
          disabled={state.kind === "saving"}
          onClick={close}
        />
      </div>
      {state.kind === "setup" && savedFiles.length > 0 && (
        <Select
          label={copy.field}
          value={saved}
          items={[
            { value: "", title: copy.create },
            ...savedFiles.map((value) => ({ value, title: value })),
          ]}
          onChange={(value) => {
            edit();
            open(value);
          }}
        />
      )}
      {state.kind === "setup" && !saved && (
        <>
          {shadow ? (
            <div {...stylex.props(styles.row)}>
              <span {...stylex.props(styles.caption)}>
                {copy.texel} {value("bakedTexelSize")} m · {copy.step} {value("bakedHeightUnit")} m
              </span>
              <Select
                label={copy.page}
                style={styles.compact}
                value={side}
                items={[32, 64, 128, 256, 512, 1024, 2048].map((value) => ({
                  value,
                  title: value + " px",
                }))}
                onChange={setSide}
              />
            </div>
          ) : (
            <>
              <Dimensions label={copy.size} value={size} change={resize} />
              <Dimensions label={copy.grid} value={resolution} change={sample} integer />
            </>
          )}
          <div {...stylex.props(styles.list)}>
            <Inputs
              title={shadow ? copy.casters : copy.surfaces}
              items={models}
              selected={surfaces}
              select={select}
            />
            {!models.length && <span>{shadow ? copy.cast : copy.add}</span>}
            {lights.length > 0 && (
              <Inputs title={copy.lights} items={lights} selected={emitters} select={illuminate} />
            )}
          </div>
        </>
      )}
      {state.kind === "compare" && (
        <>
          <div {...stylex.props(styles.row)}>
            {[false, true].map((shown) => (
              <Button
                key={String(shown)}
                look="quiet"
                pressed={state.shown === shown}
                onClick={() => {
                  state.show(shown);
                  set({ ...state, shown });
                }}
              >
                {shown ? copy.baked : copy.current}
              </Button>
            ))}
            {state.candidate.bake && (
              <span {...stylex.props(styles.caption)}>
                {bytesText(state.candidate.bake.asset.size)}
              </span>
            )}
          </div>
          {!saved && (
            <span {...stylex.props(styles.caption)}>{[...surfaces, ...emitters].join(", ")}</span>
          )}
        </>
      )}
      {(state.kind === "compare" || state.kind === "setup") && !saved && (
        <>
          <div {...stylex.props(styles.row)}>
            <span {...stylex.props(styles.caption)}>{editor.project.assetsFolder}</span>
            <TextInput
              label={copy.output}
              style={styles.fill}
              value={path}
              onChange={setPath}
              invalid={!valid || occupied}
            />
          </div>
          {(!valid || occupied) && (
            <span role="alert" {...stylex.props(styles.error)}>
              {!valid ? copy.invalid + suffix : copy.exists}
            </span>
          )}
        </>
      )}
      {state.kind === "setup" && (
        <>
          {state.error && (
            <span role="alert" {...stylex.props(styles.error)}>
              {state.error}
            </span>
          )}
          <div {...stylex.props(styles.row)}>
            <Button look="quiet" onClick={close}>
              {copy.cancel}
            </Button>
            <Button look="primary" disabled={!canReview} onClick={() => void bake()}>
              {saved ? copy.open : copy.bake}
            </Button>
          </div>
        </>
      )}
      {state.kind === "compare" && !saved && (
        <div {...stylex.props(styles.row)}>
          <Button look="quiet" onClick={edit}>
            {copy.edit}
          </Button>
          <Button look="primary" disabled={!valid || occupied} onClick={() => void save()}>
            {copy.save}
          </Button>
        </div>
      )}
      {(state.kind === "loading" || state.kind === "binding") && (
        <div {...stylex.props(styles.row)}>
          <span role="status">{saved ? copy.loading : copy.baking}</span>
          <Button onClick={close}>{copy.cancel}</Button>
        </div>
      )}
      {state.kind === "saving" && <span role="status">{copy.saving}</span>}
      {(state.kind === "saved" || (state.kind === "compare" && saved)) && (
        <>
          <span role="status" {...stylex.props(styles.path)}>
            {copy.saved} {editor.assetFileOf(saved || path)}
          </span>
          {!shadow && (
            <span {...stylex.props(styles.path)}>
              {copy.source} · {String(source)}
            </span>
          )}
          <div {...stylex.props(styles.row)}>
            <Button look="quiet" onClick={edit}>
              {copy.back}
            </Button>
            {shadow && (
              <Button
                look="primary"
                disabled={!!lock || !assets.includes(saved || path)}
                title={lock ?? undefined}
                onClick={() =>
                  void assign(state.kind === "saved" ? state.revision : state.candidate.revision)
                }
              >
                {copy.assign}
              </Button>
            )}
          </div>
        </>
      )}
    </>
  );
}
