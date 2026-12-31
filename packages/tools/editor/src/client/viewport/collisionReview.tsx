import * as stylex from "@stylexjs/stylex";
import { planarOverlay, partColor, sourceColor } from "./collisionOverlay";
import { compareKeys, entitiesOf, own } from "@takten/scene";
import { Schema as S } from "effect";
import { useLayoutEffect, useState, useRef } from "react";
import { AxisField, Button, Checkbox, Icon, IconButton, RowButton, Select, shared } from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { useSession, useDocument, useEditor, useUi } from "../hooks";
import type { EditView } from "./editView";

const maxRecipes = 16;
const narrow = "@container (max-width: 310px)";
const styles = stylex.create({
  panel: {
    position: "absolute",
    insetInlineEnd: space.l,
    bottom: space.xl,
    padding: space.s,
    display: "flex",
    flexDirection: "column",
    gap: space.s,
    backgroundColor: color.panel,
    color: color.ink,
    borderRadius: radius.panel,
    boxShadow: color.shadow,
    fontSize: size.small,
    maxHeight: "calc(100% - 92px)",
    fontVariantNumeric: "tabular-nums",
    maxWidth: "calc(100% - 24px)",
    overflow: "auto",
    overflowWrap: "anywhere",
  },
  open: { width: 280, padding: space.l, gap: space.m },
  wide: {
    width: 468,
    containerType: "inline-size",
    padding: { default: space.l, "@media (max-width: 400px)": space.s },
    gap: { default: space.m, "@media (max-width: 400px)": space.xs },
    lineHeight: { default: "inherit", "@media (max-width: 400px)": 1.2 },
    bottom: { default: space.xl, "@media (max-width: 670px)": 42 },
    maxHeight: "calc(100% - 140px)",
  },
  body: {
    display: "flex",
    flexWrap: "wrap-reverse",
    alignItems: "end",
    gap: { default: space.l, [narrow]: space.s },
  },
  list: {
    flex: "1 1 114px",
    minWidth: 0,
    maxHeight: {
      default: `calc(5 * ${size.row})`,
      [narrow]: `calc(3 * max(${size.row}, 2lh))`,
    },
    overflow: "auto",
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr)",
      [narrow]: "repeat(auto-fit, minmax(68px, 1fr))",
    },
  },
  detail: {
    flex: "2 1 188px",
    minWidth: 0,
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    alignContent: "start",
    gap: { default: space.s, [narrow]: space.xs },
  },
  entry: { display: "flex", alignItems: "center", gap: space.s, paddingInlineStart: space.xs },
  recipe: {
    minWidth: 0,
    flex: "1 1 auto",
    flexDirection: { default: "row", [narrow]: "column" },
    alignItems: { default: "center", [narrow]: "stretch" },
    gap: { default: space.s, [narrow]: 0 },
    paddingInline: { default: space.m, [narrow]: space.s },
  },
  owner: { color: color.muted, maxWidth: { default: "44%", [narrow]: "100%" } },
  row: { display: "flex", alignItems: "center", gap: space.s, justifyContent: "space-between" },
  label: { flexShrink: 0 },
  heading: { display: { default: "block", [narrow]: "none" } },
  summary: {
    color: color.muted,
    textAlign: { default: "end", [narrow]: "start" },
    flexGrow: 1,
    textWrap: "balance",
  },
  accept: { paddingInline: space.l },
  grow: { minWidth: 0, flex: "1 1 auto" },
  pivot: {
    display: "grid",
    alignItems: "center",
    gridTemplateColumns: "auto minmax(0,1fr) minmax(0,1fr)",
    gap: space.s,
  },
  align: (right: number) => ({ insetInlineEnd: right, maxWidth: `calc(100% - ${right + 8}px)` }),
  aboveHud: { bottom: 42 },
  issue: { color: color.error, whiteSpace: "pre-wrap", userSelect: "text" },
});
const numbers = S.Array(S.Finite);
const accepted = S.Struct({
  batch: S.Struct({
    label: S.String,
    commands: S.Array(S.Struct({ name: S.String, input: S.Json })),
  }),
});
const mesh = { vertices: numbers, indices: numbers };
const cost = { vertices: S.Int, triangles: S.Int, bytes: S.Int };
const target = S.Struct({ file: S.String, body: S.String });
const recipe = S.Struct({
  kind: S.String,
  placement: S.optionalKey(
    S.Struct({
      ...target.fields,
      children: S.Array(S.Struct({ id: S.String, key: S.String })),
    }),
  ),
});
type Recipe = { file: string; placement?: (typeof recipe.Type)["placement"] };
type Choice = {
  file: string;
  destination?: typeof target.Type;
  remap?: Readonly<Record<string, string>>;
};
const metrics = {
  uses: S.Int,
  issues: S.Array(S.String),
  totals: S.Struct({ ...cost, parts: S.Int }),
};
const detail = S.Struct({
  ...metrics,
  file: S.String,
  destination: target,
  parts: S.Array(
    S.Struct({ ...mesh, key: S.String, name: S.String, child: S.optionalKey(S.String) }),
  ),
  mesh: S.optionalKey(S.Struct(mesh)),
  loops: S.optionalKey(S.Array(numbers)),
  pivot: S.optionalKey(S.Tuple([S.Finite, S.Finite])),
  threshold: S.optionalKey(S.Int),
  area: S.optionalKey(S.Int),
  holes: S.optionalKey(S.Int),
  items: S.Array(S.Struct({ ...cost, name: S.String, kind: S.String, min: numbers, max: numbers })),
});
const receipt = { revision: S.String, candidateHash: S.String, changes: S.Int };
const single = S.Struct({ ...receipt, ...detail.fields });
const combined = S.Struct({ ...receipt, ...metrics, recipes: S.Array(detail) });
type Detail = typeof detail.Type;
type Preview = typeof combined.Type;
type State =
  | { kind: "loading" }
  | { kind: "ready" | "applying"; report: Preview }
  | { kind: "failed"; message: string };
type Props = { view: EditView; mode: "2d" | "3d"; right: number };

export function CollisionReview({ view, mode, right }: Props) {
  const open = useDocument();
  const selection = useUi((s) => s.selection);
  const data = useSession((s) => s.data);
  const revision = useSession((s) => s.status.revision);
  const [body] = selection;
  if (!body || selection.length !== 1 || open.kind !== "ok" || open.live) return null;
  const planar = mode === "2d";
  const entities = entitiesOf(open.source);
  if (
    !Object.hasOwn(entities, body) ||
    !open.resolved.entities.get(body)?.components[planar ? "Transform2D" : "RigidBody3D"]
  )
    return null;
  const files: Recipe[] = [];
  for (const [file, item] of data) {
    if (
      !file.endsWith(".collision.json") ||
      !S.is(recipe)(item) ||
      (item.kind === "mask") !== planar
    )
      continue;
    const { placement } = item;
    if (placement && (placement.file !== open.file || (planar && placement.body !== body)))
      continue;
    files.push({ file, placement });
  }
  files.sort((a, b) => compareKeys(a.file, b.file));
  const first =
    files.find((item) => item.placement?.body === body) ?? files.find((item) => !item.placement);
  if (!first) return null;
  const bodies = planar
    ? []
    : Object.keys(entities).filter((id) => open.resolved.entities.get(id)?.components.RigidBody3D);
  return (
    <Chooser
      key={JSON.stringify([open.file, body, revision, mode])}
      right={right}
      files={files}
      first={first}
      scene={open.file}
      body={body}
      bodies={bodies}
      view={view}
    />
  );
}

type Target = {
  scene: string;
  body: string;
  view: EditView;
  bodies: string[];
  files: Recipe[];
  first: Recipe;
};
function Chooser({ right, ...target }: Target & { right: number }) {
  const [open, show] = useState(false);
  return (
    <div
      aria-label="Collision review"
      role="region"
      {...stylex.props(
        styles.panel,
        styles.align(right),
        target.view.planar && styles.aboveHud,
        open && styles.open,
        open && !target.view.planar && target.files.length > 1 && styles.wide,
      )}
    >
      {open ? (
        <Review {...target} close={() => show(false)} />
      ) : (
        <Button look="quiet" onClick={() => show(true)}>
          Review collision
        </Button>
      )}
    </div>
  );
}

const coordinates = (values: readonly number[]) =>
  values.map((value) => Number(value.toPrecision(5))).join(", ");
function overlay(view: EditView, body: string, result: Detail, selected: string, source: boolean) {
  if (result.mesh) {
    const parts = result.parts.map((part) => ({
      ...part,
      color: partColor(selected === part.name),
    }));
    return view.spatial?.reviewCollision(body, [
      ...(source ? [{ ...result.mesh, color: sourceColor }] : []),
      ...parts,
    ]);
  }
  return planarOverlay(view, body, result, selected, source);
}

function Review({ view, files, scene, body, bodies, first, close }: Target & { close(): void }) {
  const editor = useEditor();
  const planar = view.planar;
  const choice = ({ file, placement }: Recipe): Choice =>
    placement ? { file } : { file, destination: { file: scene, body } };
  const [choices, setChoices] = useState(() => [choice(first)]);
  const [focus, inspect] = useState(first.file);
  const [pivot, setPivot] = useState<readonly [number, number]>();
  const [state, set] = useState<State>({ kind: "loading" });
  const [selected, select] = useState("");
  const [showSource, show] = useState(true);
  const applying = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => applying.current?.abort(), []);
  const active = choices.find((item) => item.file === focus) ?? choices[0]!;
  const file = active.file;
  const placement = files.find((item) => item.file === file)?.placement;
  const busy = state.kind === "applying";
  const list = !planar && files.length > 1;
  const multiple = choices.length > 1;
  const atLimit = choices.length >= maxRecipes;
  function change(next: Choice[]) {
    set({ kind: "loading" });
    setChoices(next);
  }
  function update(patch: Partial<Choice>) {
    change(choices.map((item) => (item === active ? { ...item, ...patch } : item)));
  }
  function toggle(item: Recipe, checked: boolean) {
    if (checked) {
      inspect(item.file);
      change([...choices, choice(item)]);
    } else {
      change(choices.filter((entry) => entry.file !== item.file));
    }
  }
  async function request(action: string, input: object, signal: AbortSignal) {
    const selection = multiple ? { recipes: choices } : { ...choices[0], pivot };
    const response = await editor.service.requestJson(
      "POST",
      "/api/models/collision/" + action,
      { source: "session", ...selection, ...input },
      signal,
    );
    if (response.ok) return response.data;
    const error = response.data;
    throw new Error(S.is(S.Struct({ message: S.String }))(error) ? error.message : response.text);
  }
  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void request("preview", { topic: "geometry" }, signal)
      .then((raw) => {
        if (signal.aborted) return;
        if (!multiple) {
          const item = S.decodeUnknownSync(single)(raw);
          set({ kind: "ready", report: { ...item, recipes: [item] } });
        } else {
          set({ kind: "ready", report: S.decodeUnknownSync(combined)(raw) });
        }
      })
      .catch((error) => {
        if (!signal.aborted) set({ kind: "failed", message: String(error) });
      });
    return () => controller.abort();
  }, [editor, choices, pivot]);
  const report = "report" in state ? state.report : undefined;
  const current = report?.recipes.find((item) => item.file === file);
  const part = current?.items.find((item) => item.name === selected) ?? current?.items[0];
  useLayoutEffect(() => {
    if (current && part)
      return overlay(view, current.destination.body, current, part.name, showSource);
    return undefined;
  }, [view, current, part, showSource]);
  async function accept(result: Preview) {
    set({ kind: "applying", report: result });
    applying.current = new AbortController();
    const { signal } = applying.current;
    try {
      const response = await request(
        "accept",
        { expectedRevision: result.revision, expectedCandidateHash: result.candidateHash },
        signal,
      );
      if (signal.aborted) return;
      const { batch } = S.decodeUnknownSync(accepted)(response);
      const applied = await editor.sendAll(batch.label, batch.commands, result.revision);
      if (!signal.aborted) {
        if (applied) close();
        else set({ kind: "ready", report: result });
      }
    } catch (error) {
      if (!signal.aborted) set({ kind: "failed", message: String(error) });
    }
  }
  const partKey = current?.parts.find((item) => item.name === part?.name)?.key;
  const previous = placement?.children;
  const needsRemap =
    !planar && previous?.length && !previous.some((child) => child.key === partKey);
  const acceptLabel = multiple ? "Accept " + choices.length : "Accept";
  const button = (
    <Button
      look="primary"
      style={styles.accept}
      disabled={!report?.changes || busy || !!report.issues.length}
      onClick={() => report && void accept(report)}
    >
      {report && !report.issues.length && !report.changes ? "Up to date" : acceptLabel}
    </Button>
  );
  return (
    <>
      <div {...stylex.props(styles.row)}>
        {planar ? (
          <div {...stylex.props(styles.grow)}>
            <Select
              label="Collision recipe"
              items={files.map(({ file }) => ({ value: file, title: file }))}
              value={file}
              disabled={busy}
              onChange={(file) => {
                setPivot(undefined);
                change([{ file, destination: { file: scene, body } }]);
              }}
            />
          </div>
        ) : (
          <>
            <strong
              {...stylex.props(
                shared.grow,
                list ? styles.label : shared.ellipsis,
                report && multiple && styles.heading,
              )}
              title={list ? scene : file}
            >
              {list ? "Collision" : file}
            </strong>
            {!list && placement && (
              <span {...stylex.props(styles.owner, shared.ellipsis)}>{placement.body}</span>
            )}
            {report && multiple && (
              <span {...stylex.props(styles.summary)}>
                {report.totals.parts}&nbsp;parts ·{" "}
                {!report.issues.length && report.uses + "\u00a0uses · "}
                {report.totals.bytes}&nbsp;B
              </span>
            )}
          </>
        )}
        {list && (
          <>
            <IconButton
              icon="visibility"
              label={showSource ? "Hide source" : "Show source"}
              pressed={showSource}
              disabled={!report}
              onClick={() => show(!showSource)}
            />
            {button}
          </>
        )}
        <IconButton icon="close" label="Close collision review" disabled={busy} onClick={close} />
      </div>
      {atLimit && files.length > choices.length && (
        <span role="status" {...stylex.props(shared.muted)}>
          {maxRecipes}-recipe limit reached
        </span>
      )}
      {report && report.issues.length > 0 && (
        <span role="alert" {...stylex.props(styles.issue)}>
          {report.issues.join("\n")}
        </span>
      )}
      <div {...stylex.props(styles.body)}>
        {list && (
          <div role="group" aria-label="Collision recipes" {...stylex.props(styles.list)}>
            {files.map((item) => {
              const path = item.file;
              const checked = choices.find((entry) => entry.file === path);
              const disabled = busy || (atLimit && !checked);
              const status = report?.recipes.find((entry) => entry.file === path);
              const target = item.placement ?? checked?.destination;
              return (
                <div key={path} {...stylex.props(styles.entry)}>
                  <Checkbox
                    label={"Include " + path}
                    checked={!!checked}
                    disabled={disabled || (!!checked && !multiple)}
                    onChange={(checked) => toggle(item, checked)}
                  />
                  <RowButton
                    label={(checked ? "Inspect " : "Add ") + path}
                    title={target ? path + " → " + target.body : path}
                    selected={path === file}
                    disabled={disabled}
                    style={styles.recipe}
                    onPress={() => (checked ? inspect(path) : toggle(item, true))}
                  >
                    <span {...stylex.props(styles.row, styles.grow)}>
                      <span {...stylex.props(shared.grow, shared.ellipsis)}>
                        {path.slice(path.lastIndexOf("/") + 1, -".collision.json".length)}
                      </span>
                      {!!status?.issues.length && <Icon name="problem" style={styles.issue} />}
                    </span>
                    {target && (
                      <span {...stylex.props(styles.owner, shared.ellipsis)}>{target.body}</span>
                    )}
                  </RowButton>
                </div>
              );
            })}
          </div>
        )}
        <div {...stylex.props(styles.detail)}>
          {!planar && !placement && active.destination && (
            <div {...stylex.props(styles.row)}>
              <span {...stylex.props(styles.label)}>Destination</span>
              <div {...stylex.props(styles.grow)}>
                <Select
                  label="Destination body"
                  items={bodies.map((value) => ({ value, title: value }))}
                  value={active.destination.body}
                  disabled={busy}
                  onChange={(body) => update({ destination: { file: scene, body } })}
                />
              </div>
            </div>
          )}
          {state.kind === "loading" && <span role="status">Computing collision…</span>}
          {state.kind === "failed" && (
            <span role="alert" {...stylex.props(styles.issue)}>
              {state.message}
            </span>
          )}
          {current && part && (
            <>
              {current.totals.parts > 1 ? (
                <>
                  <span>
                    {current.totals.parts} parts · {current.totals.vertices} vertices ·{" "}
                    {current.totals.triangles} triangles · {current.totals.bytes} B
                  </span>
                  <Select
                    label="Part"
                    items={current.items.map((item) => ({ title: item.name, value: item.name }))}
                    value={part.name}
                    onChange={select}
                  />
                </>
              ) : (
                <div {...stylex.props(styles.row)}>
                  <strong>{part.name}</strong>
                  {list && (
                    <span {...stylex.props(shared.muted, styles.label)}>
                      {current.uses} {report?.issues.length ? "current " : ""}
                      {current.uses === 1 ? "use" : "uses"}
                    </span>
                  )}
                </div>
              )}
              <span>
                {part.kind} · {part.vertices} vertices · {part.triangles} triangles · {part.bytes}
                &nbsp;B
              </span>
              <span>
                [{coordinates(part.min)}] → [{coordinates(part.max)}]{current.mesh ? " m" : ""}
              </span>
              {!!needsRemap && (
                <div {...stylex.props(styles.row)}>
                  <span {...stylex.props(styles.label)}>Keep child</span>
                  <div {...stylex.props(styles.grow)} title={own(active.remap, part.name)}>
                    <Select
                      label="Keep child"
                      value={own(active.remap, part.name) ?? ""}
                      items={[
                        { value: "", title: "Automatic" },
                        ...previous.map(({ id }) => ({ value: id, title: id })),
                      ]}
                      disabled={busy}
                      onChange={(id) => {
                        const remap = { ...active.remap };
                        if (id) remap[part.name] = id;
                        else delete remap[part.name];
                        update({ remap });
                      }}
                    />
                  </div>
                </div>
              )}
              {current.pivot && (
                <>
                  <span>
                    Alpha &gt; {current.threshold} · {current.area} px² · {current.holes}{" "}
                    {current.holes === 1 ? "hole" : "holes"}
                  </span>
                  <div {...stylex.props(styles.pivot)}>
                    Pivot
                    {current.pivot.map((value, i) => (
                      <PivotField
                        key={i}
                        label={i ? "Y" : "X"}
                        value={value}
                        readOnly={busy}
                        onChange={(next) => {
                          set({ kind: "loading" });
                          setPivot(i ? [current.pivot![0], next] : [next, current.pivot![1]]);
                        }}
                      />
                    ))}
                  </div>
                </>
              )}
              {(!list || current.totals.parts > 1) && (
                <span {...stylex.props(shared.muted)}>
                  {current.uses} {report?.issues.length ? "current" : "affected"}{" "}
                  {current.uses === 1 ? "collider" : "colliders"}
                </span>
              )}
            </>
          )}
        </div>
      </div>
      {!list && (
        <div {...stylex.props(styles.row)}>
          <Button look="quiet" disabled={!report} onClick={() => show(!showSource)}>
            {showSource ? "Hide source" : "Show source"}
          </Button>
          {button}
        </div>
      )}
    </>
  );
}

function PivotField({
  value,
  label,
  readOnly,
  onChange,
}: {
  value: number;
  label: string;
  readOnly: boolean;
  onChange: (next: number) => void;
}) {
  const [draft, setDraft] = useState<number>();
  return (
    <AxisField
      axis={label}
      label={"Pivot " + label}
      readOnly={readOnly}
      value={draft ?? value}
      min={-Infinity}
      max={Infinity}
      step={0.5}
      onChange={onChange}
      onDrag={() => {
        let final = value;
        return {
          update(next) {
            final = next;
            setDraft(next);
          },
          commit() {
            setDraft(undefined);
            onChange(final);
          },
          bail() {
            setDraft(undefined);
          },
        };
      }}
    />
  );
}
