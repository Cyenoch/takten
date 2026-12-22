import * as stylex from "@stylexjs/stylex";
import { authoringScriptName, type ScriptPlan } from "@takten/session/client";
import { useState } from "react";

import { Button, Checkbox, Dialog, Select, TextInput, shared } from "../ui";
import { color, font, space } from "../ui/tokens.stylex";
import { useCodeBridge } from "./code/context";
import { useEditor } from "./hooks";
import { useStore } from "./store";

const styles = stylex.create({
  body: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: space.xl,
    padding: space.xl,
    maxHeight: "calc(70vh - 44px)",
    overflowY: "auto",
  },
  fields: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) 112px", gap: space.l },
  field: { display: "grid", gap: space.s, minWidth: 0 },
  row: { display: "flex", alignItems: "center", gap: space.l, flexWrap: "wrap" },
  report: {
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    fontFamily: font.code,
    userSelect: "text",
    maxHeight: "25vh",
    overflowY: "auto",
    marginBlock: space.l,
  },
  error: { color: color.error, overflowWrap: "anywhere" },
  summary: { cursor: "pointer", overflowWrap: "anywhere" },
});

type State =
  | { kind: "input" }
  | { kind: "previewing" }
  | { kind: "applying" }
  | { kind: "review"; plan: ScriptPlan }
  | { kind: "error"; message: string }
  | { kind: "done"; files: readonly string[] };

function ScriptForm() {
  const editor = useEditor();
  const bridge = useCodeBridge();
  const scripts = bridge.store.state.tree
    .filter((entry) => entry.kind === "file" && authoringScriptName.test(entry.path))
    .map(({ path }) => ({ value: path, title: path }));
  const [script, setScript] = useState(scripts[0]?.value ?? "");
  const [seed, setSeed] = useState("0");
  const [args, setArgs] = useState("{}");
  const [state, setState] = useState<State>({ kind: "input" });
  const busy = state.kind === "applying" || state.kind === "previewing";
  const plan = state.kind === "review" ? state.plan : undefined;
  const close = () => editor.scriptDialog.set({ open: false });
  const edit = (update: (value: string) => void) => (value: string) => {
    update(value);
    setState({ kind: "input" });
  };
  const fail = (error: unknown) =>
    setState({ kind: "error", message: error instanceof Error ? error.message : String(error) });
  async function preview(replace: ScriptPlan["input"]["replace"] = []) {
    setState({ kind: "previewing" });
    try {
      const value = Number(seed);
      if (!seed.trim() || !Number.isInteger(value) || value < 0 || value > 0xffffffff)
        throw Error("Seed must be an integer from 0 to 4294967295.");
      const input = { script, seed: value, args: JSON.parse(args), replace };
      const next = await editor.connection.request({ type: "scriptPreview", input });
      setState({ kind: "review", plan: next });
    } catch (error) {
      fail(error);
    }
  }
  async function apply(reviewed: ScriptPlan) {
    setState({ kind: "applying" });
    try {
      const receipt = await editor.connection.request({ type: "scriptApply", plan: reviewed });
      setState({ kind: "done", files: receipt.changed });
    } catch (error) {
      fail(error);
    }
  }
  return (
    <Dialog label="Preview Authoring Script" open titled onClose={close} closeDisabled={busy}>
      <div {...stylex.props(styles.body)}>
        <div {...stylex.props(styles.fields)}>
          <label {...stylex.props(styles.field)}>
            Script
            {scripts.length ? (
              <Select
                label="Script"
                value={script}
                items={scripts}
                disabled={busy}
                onChange={edit(setScript)}
              />
            ) : (
              <TextInput
                label="Script"
                value={script}
                placeholder="scripts/place.author.ts"
                disabled={busy}
                onChange={edit(setScript)}
              />
            )}
          </label>
          <label {...stylex.props(styles.field)}>
            Seed
            <TextInput
              label="Seed"
              value={seed}
              inputMode="numeric"
              disabled={busy}
              onChange={edit(setSeed)}
            />
          </label>
        </div>
        <label {...stylex.props(styles.field)}>
          Arguments (JSON)
          <TextInput
            label="Arguments (JSON)"
            value={args}
            disabled={busy}
            onChange={edit(setArgs)}
          />
        </label>
        {state.kind === "error" && (
          <div role="alert" {...stylex.props(styles.error)}>
            {state.message}
          </div>
        )}
        {state.kind === "done" && (
          <div role="status">
            {state.files.length ? `Updated ${state.files.join(", ")}` : "No changes"}
          </div>
        )}
        {plan && (
          <>
            <div role="status">
              {plan.commands.length} {plan.commands.length === 1 ? "command" : "commands"} ·{" "}
              {plan.skipped.length} {plan.skipped.length === 1 ? "match" : "matches"} ·{" "}
              {plan.conflicts.length} {plan.conflicts.length === 1 ? "conflict" : "conflicts"}
            </div>
            {plan.conflicts.map(({ file, entity, replace, current, proposed }) => {
              const other = plan.conflicts
                .filter((item) => item.replace && (item.file !== file || item.entity !== entity))
                .map((item) => ({ file: item.file, entity: item.entity }));
              const label = `Replace ${file}#${entity}`;
              return (
                <div key={label}>
                  <label {...stylex.props(styles.row)}>
                    <Checkbox
                      label={label}
                      checked={replace}
                      onChange={(on) => void preview(on ? [...other, { file, entity }] : other)}
                    />
                    {label}
                  </label>
                  <details>
                    <summary {...stylex.props(styles.summary)}>Compare values</summary>
                    <pre {...stylex.props(styles.report)}>
                      {JSON.stringify({ current, proposed }, null, 2)}
                    </pre>
                  </details>
                </div>
              );
            })}
            <details>
              <summary {...stylex.props(styles.summary)}>
                Reviewed plan
                {plan.affectedFiles.length ? ` · ${plan.affectedFiles.join(", ")}` : ""}
              </summary>
              <pre {...stylex.props(styles.report)}>{JSON.stringify(plan, null, 2)}</pre>
            </details>
          </>
        )}
        <div {...stylex.props(styles.row)}>
          <span {...stylex.props(shared.grow)} />
          <Button
            disabled={busy || !script}
            look={plan ? "plain" : "primary"}
            onClick={() => void preview(plan?.input.replace)}
          >
            {state.kind === "previewing" ? "Previewing…" : "Preview"}
          </Button>
          {plan && plan.commands.length > 0 && (
            <Button look="primary" onClick={() => void apply(plan)}>
              Apply
            </Button>
          )}
          {state.kind === "done" && (
            <Button look="primary" onClick={close}>
              Done
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

export function ScriptDialog() {
  const editor = useEditor();
  const open = useStore(editor.scriptDialog, (state) => state.open);
  return open ? <ScriptForm /> : null;
}
