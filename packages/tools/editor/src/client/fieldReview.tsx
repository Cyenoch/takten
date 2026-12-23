import * as stylex from "@stylexjs/stylex";
import type { CommandCall } from "@takten/commands";
import { jsonEqual, type FieldLocation, type JsonValue } from "@takten/scene";
import { RequestError, type ExplanationPage, type ImpactPage } from "@takten/session/client";
import { Schema } from "effect";
import { useEffect, useState } from "react";

import { Button, Dialog, FieldList, FieldRow, RowButton, shared } from "../ui";
import { color, font, space } from "../ui/tokens.stylex";
import { Field } from "./fields";
import { useEditor } from "./hooks";
import { useStore } from "./store";

const styles = stylex.create({
  body: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: space.l,
    padding: space.xl,
    maxHeight: "calc(70vh - 44px)",
    overflowY: "auto",
    overflowWrap: "anywhere",
  },
  actions: { display: "flex", gap: space.m, flexWrap: "wrap", alignItems: "center" },
  rows: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    maxHeight: "26vh",
    overflowY: "auto",
  },
  path: { fontFamily: font.code },
  status: { fontWeight: font.strong },
  alert: { color: color.error },
  expand: { cursor: "pointer", paddingBlock: space.s },
});

type Review = { target: FieldLocation } | { commands: readonly CommandCall[] };
type Choice = "local" | "shared" | "revert";
type Batch = readonly { name: string; input: Schema.Json }[];
type Stage =
  | { kind: "loading" }
  | { kind: "input" }
  | { kind: "previewing" }
  | { kind: "review"; page: ImpactPage; commands: Batch; choice: Choice }
  | { kind: "applying" }
  | { kind: "error"; message: string; choice?: Choice };

const shown = (value: JsonValue) =>
  typeof value === "string" && value ? value : JSON.stringify(value);

function proposal(trace: ExplanationPage, value: JsonValue, choice: Choice): CommandCall[] {
  const { file, entity, component, field } = trace;
  const input = { file, entity, component, field };
  if (choice === "revert") return [{ name: "override.revert", input }];
  if (choice === "shared" && (!trace.shared || jsonEqual(value, trace.inherited))) {
    throw Error("This value no longer needs a shared edit. Review the current sources.");
  }
  const calls: CommandCall[] = [];
  if (!jsonEqual(value, trace.effective))
    calls.push({
      name: "component.set",
      input: { file, entity, component, fields: { [field]: value } },
    });
  if (choice === "shared") calls.push({ name: "override.apply", input });
  return calls;
}

function ReviewForm({ request }: { request: Review }) {
  const editor = useEditor();
  const [origin] = useState(() => editor.ui.state);
  const [trace, setTrace] = useState<ExplanationPage>();
  const [draft, setDraft] = useState<JsonValue>();
  const [stage, setStage] = useState<Stage>({ kind: "loading" });
  const target = "target" in request ? request.target : undefined;
  const type = target && editor.registry.get(target.component);
  const field = target && type?.fields.get(target.field);
  const value = draft === undefined ? trace?.effective : draft;
  const busy = stage.kind === "loading" || stage.kind === "applying" || stage.kind === "previewing";
  const review = stage.kind === "review" ? stage : undefined;
  const close = () => editor.fieldReview.set({ request: null });
  const cancel = () => {
    if (
      origin.file &&
      (editor.ui.state.file !== origin.file || editor.ui.state.selection !== origin.selection)
    ) {
      editor.goTo(origin.file, origin.selection, origin.focus, { recordHistory: false });
      editor.ui.set({ propertySearch: origin.propertySearch });
    }
    close();
  };
  const fail = (error: unknown, choice?: Choice) =>
    setStage({
      kind: "error",
      ...(choice && { choice }),
      message:
        error instanceof RequestError && error.code === "CONFLICT"
          ? "The project changed. Refresh to check the new impact."
          : error instanceof Error
            ? error.message
            : String(error),
    });

  async function preview(choice: Choice, current = trace, page?: ImpactPage) {
    setStage({ kind: "previewing" });
    try {
      const calls =
        "commands" in request
          ? request.commands
          : current
            ? proposal(current, draft === undefined ? current.effective : draft, choice)
            : [];
      if (!calls.length) throw Error("The proposed value already matches this target.");
      const commands = calls.map(({ name, input }) => ({
        name,
        input: Schema.decodeUnknownSync(Schema.Json)(input),
      }));
      const expectedRevision = page?.revision ?? current?.revision;
      const next = await editor.connection.request({
        type: "impact",
        commands,
        ...(expectedRevision && { expectedRevision }),
        ...(page?.nextCursor && { cursor: page.nextCursor }),
      });
      setStage({ kind: "review", page: next, commands, choice });
    } catch (error) {
      fail(error, choice);
    }
  }
  async function load(choice?: Choice) {
    if (!target) return preview("shared");
    setStage({ kind: "loading" });
    try {
      let result = await editor.connection.request({ type: "explain", ...target, limit: 100 });
      while (result.nextCursor) {
        const next = await editor.connection.request({
          type: "explain",
          ...target,
          limit: 100,
          cursor: result.nextCursor,
        });
        result = { ...next, sources: [...result.sources, ...next.sources] };
      }
      setTrace(result);
      if (draft === undefined) setDraft(result.effective);
      if (choice) await preview(choice, result);
      else setStage({ kind: "input" });
    } catch (error) {
      fail(error, choice);
    }
  }
  useEffect(() => {
    void load();
  }, [request]);
  async function apply() {
    if (!review) return;
    setStage({ kind: "applying" });
    try {
      await editor.connection.request({
        type: "edit",
        label: review.commands.at(-1)!.name,
        commands: review.commands,
        expectedRevision: review.page.revision,
      });
      close();
    } catch (error) {
      fail(error, review.choice);
    }
  }
  function change(next: JsonValue) {
    setDraft(next);
    setStage({ kind: "input" });
  }
  const locked =
    trace &&
    (trace.state === "read-only" ||
      editor.lockOf(trace.entity, trace.component, trace.field) !== null);
  const modified = trace && !jsonEqual(trace.effective, value);
  const page = review?.page;
  const label = target ? `${target.component}.${target.field}` : "Apply overrides to prefab";
  return (
    <Dialog open titled label={label} closeDisabled={stage.kind === "applying"} onClose={cancel}>
      <div {...stylex.props(styles.body)}>
        {trace && field && value !== undefined && (
          <>
            <div {...stylex.props(styles.actions)}>
              <span {...stylex.props(shared.grow, shared.ellipsis, styles.path)} title={trace.file}>
                {trace.entity}
              </span>
              {trace.state === "overridden" && trace.inherited !== undefined && (
                <span {...stylex.props(shared.muted)}>Inherited {shown(trace.inherited)}</span>
              )}
              <span {...stylex.props(styles.status)}>
                {trace.state[0]!.toUpperCase() + trace.state.slice(1)} · {shown(trace.effective)}
              </span>
            </div>
            <div {...stylex.props(styles.rows)}>
              {trace.sources.map((entry, index) => {
                const at = entry.kind === "default" ? trace.declaration : entry;
                return (
                  <RowButton
                    key={index}
                    icon={entry.kind === "default" ? "info" : "prefab"}
                    title={entry.kind === "default" ? label : entry.path}
                    onPress={() =>
                      editor.goTo(at.file, [at.entity], {
                        component: at.component,
                        field: at.field,
                      })
                    }
                  >
                    <span {...stylex.props(shared.grow, shared.ellipsis)}>
                      {entry.kind === "default"
                        ? "Component default"
                        : `${entry.file} · ${entry.entity}`}
                    </span>
                    <span {...stylex.props(shared.ellipsis, styles.path)}>
                      {shown(entry.value)}
                    </span>
                  </RowButton>
                );
              })}
            </div>
            {!locked && (
              <>
                <FieldList>
                  <FieldRow>
                    <Field
                      type={field}
                      field={{
                        label: "Proposed value",
                        value,
                        readOnly: busy,
                        set: change,
                        drag: () => ({
                          update: change,
                          commit: () => {},
                          bail: () => change(value),
                        }),
                      }}
                    />
                  </FieldRow>
                </FieldList>
                <div {...stylex.props(styles.actions)}>
                  <Button
                    pressed={review?.choice === "local"}
                    disabled={busy || !modified}
                    onClick={() => void preview("local")}
                  >
                    {trace.shared ? "Preview local" : "Preview edit"}
                  </Button>
                  {trace.shared && (modified || trace.actions.includes("override.apply")) && (
                    <Button
                      pressed={review?.choice === "shared"}
                      disabled={busy || jsonEqual(value, trace.inherited)}
                      onClick={() => void preview("shared")}
                    >
                      Preview shared
                    </Button>
                  )}
                  {trace.actions.includes("override.revert") && (
                    <Button
                      pressed={review?.choice === "revert"}
                      disabled={busy}
                      onClick={() => void preview("revert")}
                    >
                      Preview revert
                    </Button>
                  )}
                </div>
              </>
            )}
            {Object.values(trace.reasons).map((reason) => (
              <div key={reason} {...stylex.props(shared.muted)}>
                {reason}
              </div>
            ))}
          </>
        )}
        {busy && <div role="status">{stage.kind === "applying" ? "Applying…" : "Checking…"}</div>}
        {page && (
          <>
            <div role="status" {...stylex.props(styles.status)}>
              {!page.complete && "Partial · "}
              {page.totals.changed} changed · {page.totals.protected} protected
              {page.totals.ownership > 0 && ` · ${page.totals.ownership} ownership changes`}
              {page.totals.added > 0 && ` · ${page.totals.added} added`}
              {page.totals.removed > 0 && ` · ${page.totals.removed} removed`}
            </div>
            <div {...stylex.props(styles.path)}>{page.affectedFiles.join(", ") || "No writes"}</div>
            <details>
              <summary {...stylex.props(styles.expand)}>Occurrences</summary>
              <div {...stylex.props(styles.rows)}>
                {page.items.map((item, index) => {
                  if ("dependency" in item)
                    return (
                      <div key={index} {...stylex.props(styles.path)}>
                        {item.file} · {item.dependency} · {item.definitions.join(", ")}
                      </div>
                    );
                  const { file, entity, component, field, kind, before, after } = item;
                  return (
                    <RowButton
                      key={index}
                      title={`${file} · ${entity} · ${component ?? ""}.${field ?? ""}`}
                      onPress={() =>
                        editor.goTo(
                          file,
                          [entity],
                          component ? { component, ...(field && { field }) } : null,
                        )
                      }
                    >
                      <span {...stylex.props(shared.grow, shared.ellipsis)}>
                        {file} · {entity}
                        {field && ` · ${field}`}
                      </span>
                      <span {...stylex.props(shared.ellipsis, styles.path)}>
                        {kind === "changed" && before !== undefined
                          ? `${shown(before)} → `
                          : kind + " "}
                        {after !== undefined && shown(after)}
                      </span>
                    </RowButton>
                  );
                })}
              </div>
            </details>
          </>
        )}
        {stage.kind === "error" && (
          <div role="alert" {...stylex.props(styles.alert)}>
            {stage.message}
          </div>
        )}
        <div {...stylex.props(styles.actions)}>
          {page?.nextCursor && review && (
            <Button onClick={() => void preview(review.choice, trace, page)}>
              {page.complete ? "Next page" : "Continue scan"}
            </Button>
          )}
          <span {...stylex.props(shared.grow)} />
          <Button disabled={stage.kind === "applying"} onClick={cancel}>
            Cancel
          </Button>
          {stage.kind === "error" && (
            <Button onClick={() => void load(stage.choice)}>Refresh preview</Button>
          )}
          {review && (
            <Button
              look="primary"
              disabled={!review.page.complete || !review.page.affectedFiles.length}
              onClick={() => void apply()}
            >
              {review.choice === "shared"
                ? "Apply to prefab"
                : review.choice === "revert"
                  ? "Revert"
                  : trace?.shared
                    ? "Apply locally"
                    : "Apply edit"}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

export function FieldReviewDialog() {
  const editor = useEditor();
  const request = useStore(editor.fieldReview, (state) => state.request);
  return request ? <ReviewForm request={request} /> : null;
}
