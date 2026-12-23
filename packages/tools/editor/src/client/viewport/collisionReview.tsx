import * as stylex from "@stylexjs/stylex";
import { planarOverlay, partColor, sourceColor } from "./collisionOverlay";
import { entitiesOf } from "@takten/scene";
import { Schema as S } from "effect";
import { useEffect, useState, useRef } from "react";
import { AxisField, Button, Select } from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { useSession, useDocument, useEditor, useUi } from "../hooks";
import type { EditView } from "./editView";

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
    maxHeight: "70%",
    maxWidth: "calc(100% - 24px)",
    overflow: "auto",
    overflowWrap: "anywhere",
  },
  open: { width: 270, padding: space.m },
  row: { display: "flex", alignItems: "center", gap: space.s, justifyContent: "space-between" },
  grow: { minWidth: 0, flex: "1 1 auto" },
  pivot: {
    display: "grid",
    alignItems: "center",
    gridTemplateColumns: "auto minmax(0,1fr) minmax(0,1fr)",
    gap: space.s,
  },
  align: (right: number) => ({ insetInlineEnd: right, maxWidth: `calc(100% - ${right + 8}px)` }),
  aboveHud: { bottom: 42 },
  issue: { color: color.error, whiteSpace: "pre-wrap" },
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
const recipe = S.Struct({
  kind: S.String,
  placement: S.optionalKey(S.Struct({ file: S.String, body: S.String })),
});
const preview = S.Struct({
  revision: S.String,
  candidateHash: S.String,
  changes: S.Int,
  uses: S.Int,
  issues: S.Array(S.String),
  parts: S.Array(S.Struct({ ...mesh, name: S.String, child: S.optionalKey(S.String) })),
  mesh: S.optionalKey(S.Struct(mesh)),
  loops: S.optionalKey(S.Array(numbers)),
  pivot: S.optionalKey(S.Tuple([S.Finite, S.Finite])),
  threshold: S.optionalKey(S.Int),
  area: S.optionalKey(S.Int),
  holes: S.optionalKey(S.Int),
  items: S.Array(S.Struct({ ...cost, name: S.String, kind: S.String, min: numbers, max: numbers })),
  totals: S.Struct({ ...cost, parts: S.Int }),
});
type Preview = typeof preview.Type;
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
  if (
    !body ||
    selection.length !== 1 ||
    open.kind !== "ok" ||
    open.live ||
    !Object.hasOwn(entitiesOf(open.source), body)
  )
    return null;
  const planar = mode === "2d";
  if (!open.resolved.entities.get(body)?.components[planar ? "Transform2D" : "RigidBody3D"])
    return null;
  const files = [...data].flatMap(([file, item]) => {
    if (
      !file.endsWith(".collision.json") ||
      !S.is(recipe)(item) ||
      (item.kind === "mask") !== planar
    )
      return [];
    const p = item.placement;
    return !p || (p.file === open.file && p.body === body) ? [file] : [];
  });
  if (!files.length) return null;
  return (
    <Chooser
      key={JSON.stringify([open.file, body, revision, mode])}
      right={right}
      files={files}
      scene={open.file}
      body={body}
      view={view}
    />
  );
}

type Target = { scene: string; body: string; view: EditView };
function Chooser({ files, right, ...target }: Target & { files: string[]; right: number }) {
  const [file, pick] = useState<string>();
  const active = file && files.includes(file);
  return (
    <div
      {...stylex.props(
        styles.panel,
        styles.align(right),
        target.view.planar && styles.aboveHud,
        active ? styles.open : null,
      )}
    >
      {active ? (
        <>
          <div {...stylex.props(styles.row)}>
            <div {...stylex.props(styles.grow)}>
              <Select
                label="Collision recipe"
                items={files.map((value) => ({ value, title: value }))}
                value={file}
                onChange={pick}
              />
            </div>
            <Button look="quiet" onClick={() => pick(undefined)}>
              Close
            </Button>
          </div>
          <Review {...target} key={file} file={file} close={() => pick(undefined)} />
        </>
      ) : (
        <Button look="quiet" onClick={() => pick(files[0])}>
          Review collision
        </Button>
      )}
    </div>
  );
}

const coordinates = (values: readonly number[]) =>
  values.map((value) => Number(value.toPrecision(5))).join(", ");
function overlay(view: EditView, body: string, result: Preview, selected: string, source: boolean) {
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

function Review({ view, file, scene, body, close }: Target & { file: string; close(): void }) {
  const editor = useEditor();
  const [pivot, setPivot] = useState<readonly [number, number]>();
  const [state, set] = useState<State>({ kind: "loading" });
  const [selected, select] = useState("");
  const [showSource, show] = useState(true);
  const applying = useRef<AbortController | null>(null);
  useEffect(() => () => applying.current?.abort(), []);
  async function request(action: string, input: object, signal: AbortSignal) {
    const response = await editor.service.requestJson(
      "POST",
      "/api/models/collision/" + action,
      { source: "session", file, destination: { file: scene, body }, pivot, ...input },
      signal,
    );
    if (response.ok) return response.data;
    const error = response.data;
    throw new Error(S.is(S.Struct({ message: S.String }))(error) ? error.message : response.text);
  }
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    set({ kind: "loading" });
    void request("preview", { topic: "geometry" }, signal)
      .then((raw) => {
        if (!signal.aborted) set({ kind: "ready", report: S.decodeUnknownSync(preview)(raw) });
      })
      .catch((error) => {
        if (!signal.aborted) set({ kind: "failed", message: String(error) });
      });
    return () => controller.abort();
  }, [editor, scene, file, body, pivot]);
  const report = "report" in state ? state.report : undefined;
  const part = report?.items.find((item) => item.name === selected) ?? report?.items[0];
  useEffect(() => {
    return report && part ? overlay(view, body, report, part.name, showSource) : undefined;
  }, [view, body, report, part, showSource]);
  if (state.kind === "failed")
    return (
      <span role="alert" {...stylex.props(styles.issue)}>
        {state.message}
      </span>
    );
  if (!report || !part) return <span>Computing collision…</span>;
  const { totals, issues } = report;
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
  return (
    <>
      {totals.parts > 1 ? (
        <>
          <span>
            {totals.parts} parts · {totals.vertices} vertices · {totals.triangles} triangles ·{" "}
            {totals.bytes} B
          </span>
          <Select
            label="Part"
            items={report.items.map((item) => ({ title: item.name, value: item.name }))}
            value={part.name}
            onChange={select}
          />
        </>
      ) : (
        <strong>{part.name}</strong>
      )}
      <span>
        {part.kind} · {part.vertices} vertices · {part.triangles} triangles · {part.bytes} B
      </span>
      <span>
        [{coordinates(part.min)}] → [{coordinates(part.max)}]{report.mesh ? " m" : ""}
      </span>
      {report.pivot && (
        <>
          <span>
            Alpha &gt; {report.threshold} · {report.area} px² · {report.holes}{" "}
            {report.holes === 1 ? "hole" : "holes"}
          </span>
          <div {...stylex.props(styles.pivot)}>
            Pivot
            {report.pivot.map((value, i) => (
              <PivotField
                key={i}
                label={i ? "Y" : "X"}
                value={value}
                onChange={(next) =>
                  setPivot(i ? [report.pivot![0], next] : [next, report.pivot![1]])
                }
              />
            ))}
          </div>
        </>
      )}
      <span>
        {report.uses} affected {report.uses === 1 ? "collider" : "colliders"}
      </span>
      {issues.length > 0 && (
        <span role="alert" {...stylex.props(styles.issue)}>
          {issues.join("\n")}
        </span>
      )}
      <div {...stylex.props(styles.row)}>
        <Button look="quiet" onClick={() => show(!showSource)}>
          {showSource ? "Hide source" : "Show source"}
        </Button>
        {!issues.length && (
          <Button
            disabled={!report.changes || state.kind === "applying"}
            onClick={() => void accept(report)}
          >
            {report.changes ? "Accept" : "Up to date"}
          </Button>
        )}
      </div>
    </>
  );
}

function PivotField({
  value,
  label,
  onChange,
}: {
  value: number;
  label: string;
  onChange: (next: number) => void;
}) {
  const [draft, setDraft] = useState<number>();
  return (
    <AxisField
      axis={label}
      label={"Pivot " + label}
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
