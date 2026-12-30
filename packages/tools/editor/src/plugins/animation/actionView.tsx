import type { ActionTrial2D, ActionInput2D } from "@takten/animation";
import * as stylex from "@stylexjs/stylex";
import { useState } from "react";
import { useEditor, useStore, type PlayService } from "../../client/api";
import type { PlayRun } from "../../client/play/run";
import type { ActionSample } from "../../client/play/actionTrial";
import { Button, Icon, IconButton, Popover, Select, Slider, TextInput, shared } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { AnimationPanel } from "./panel";
import type { ClipEditing } from "./editing";

const styles = stylex.create({
  workspace: {
    display: "grid",
    gridTemplateRows: "auto minmax(0,1fr)",
    gridTemplateColumns: "minmax(0,1fr)",
    height: "100%",
    color: color.ink,
    backgroundColor: color.panel,
    fontVariantNumeric: "tabular-nums",
  },
  switcher: {
    display: "flex",
    gap: space.xs,
    backgroundColor: color.rail,
    padding: space.s,
    overflowX: "auto",
  },
  body: {
    overflow: "auto",
    padding: space.l,
    display: "flex",
    flexDirection: "column",
    gap: space.l,
  },
  row: { display: "flex", alignItems: "center", gap: space.l, flexWrap: "wrap" },
  label: { display: "flex", gap: space.m, alignItems: "center", color: color.muted, minWidth: 0 },
  option: { width: "auto", minWidth: 78, maxWidth: 210 },
  number: { width: 93, fontVariantNumeric: "tabular-nums" },
  group: { display: "flex", alignItems: "center", gap: space.s, flexShrink: 0 },
  track: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    overflowX: "auto",
    flexShrink: 0,
    padding: space.s,
    backgroundColor: color.rail,
    borderRadius: radius.panel,
  },
  heading: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
    paddingInline: space.l,
    color: color.muted,
    fontWeight: font.strong,
    fontSize: size.small,
    whiteSpace: "nowrap",
  },
  key: {
    paddingInline: space.l,
    gap: space.m,
    maxWidth: 200,
  },
  at: { color: color.accent, fontWeight: font.strong },
  join: { color: color.disabled, display: "flex", flexShrink: 0 },
  edit: {
    display: "grid",
    gridTemplateColumns: "minmax(90px, 1fr) 70px auto",
    alignItems: "end",
    gap: space.m,
    padding: space.l,
    width: 274,
    maxWidth: "100%",
  },
  field: { display: "grid", gap: space.s, minWidth: 0, color: color.muted, fontSize: size.small },
  feedback: { gridColumn: "1 / -1", color: color.error },
  seek: { flexGrow: 1, maxWidth: 400, minWidth: 95 },
  positive: { color: color.success },
  negative: { color: color.warning },
  observation: {
    display: "grid",
    gap: space.xl,
    gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 225px), 1fr))",
    alignItems: "start",
    padding: space.s,
  },
  phase: { display: "grid", gap: space.s, minWidth: 0 },
  title: { color: color.inkSecondary, fontWeight: font.strong },
  entry: {
    display: "grid",
    gridTemplateColumns: "minmax(70px, 30%) minmax(0,1fr)",
    gap: space.l,
    alignItems: "baseline",
    overflowWrap: "anywhere",
    lineHeight: 1.45,
  },
  muted: { color: color.muted },
  compared: { color: color.accent },
});

function Choice({
  label,
  values,
  value,
  change,
}: {
  label: string;
  values: readonly string[];
  value: string;
  change: (value: string) => void;
}) {
  return (
    <div {...stylex.props(styles.label)}>
      {label}
      {values.length === 1 ? (
        <span {...stylex.props(shared.ellipsis, styles.title)} title={value}>
          {value}
        </span>
      ) : (
        <Select
          label={label}
          style={styles.option}
          value={value}
          items={values.map((v) => ({ value: v, title: v }))}
          onChange={change}
        />
      )}
    </div>
  );
}

function IntegerField({
  label,
  value,
  min,
  max,
  onChange,
  onFocus,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (n: number) => void;
  onFocus?: () => void;
}) {
  const [draft, setDraft] = useState<string>();
  const valid =
    draft === undefined || (/^\d+$/.test(draft) && Number(draft) >= min && Number(draft) <= max);
  return (
    <TextInput
      style={styles.number}
      label={label}
      inputMode="numeric"
      value={draft ?? String(value)}
      invalid={!valid}
      onChange={setDraft}
      onFocus={(event) => {
        onFocus?.();
        event.currentTarget.select();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          setDraft(undefined);
          event.stopPropagation();
        }
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          const next = Number(draft ?? value) + (event.key === "ArrowUp" ? 1 : -1);
          if (next >= min && next <= max) {
            setDraft(undefined);
            onChange(next);
          }
        }
      }}
      onBlur={() => {
        if (valid && draft !== undefined) onChange(Number(draft));
        setDraft(undefined);
      }}
    />
  );
}

function InputEditor({
  initial,
  actions,
  inputs,
  save,
  remove,
  close,
}: {
  initial: ActionInput2D;
  actions: readonly string[];
  inputs: readonly ActionInput2D[];
  save: (input: ActionInput2D) => void;
  remove?: () => void;
  close: () => void;
}) {
  const [action, setAction] = useState(initial.action);
  const [text, setText] = useState(String(initial.step));
  const step = Number(text);
  const error =
    !/^\d+$/.test(text) || !Number.isSafeInteger(step) || step < 1
      ? "Enter a step from 1 onward"
      : inputs.some((i) => i !== initial && i.step === step)
        ? "Step " + step + " already has an input"
        : undefined;
  return (
    <form
      {...stylex.props(styles.edit)}
      onSubmit={(event) => {
        event.preventDefault();
        if (!error) {
          save({ action, step });
          close();
        }
      }}
    >
      <div {...stylex.props(styles.field)}>
        Action
        <Select
          label="Action"
          value={action}
          items={actions.map((value) => ({ value, title: value }))}
          onChange={setAction}
        />
      </div>
      <div {...stylex.props(styles.field)}>
        Step
        <TextInput
          autoFocus
          label="Input step"
          inputMode="numeric"
          value={text}
          onFocus={(e) => e.currentTarget.select()}
          onChange={setText}
          invalid={!!error}
        />
      </div>
      <div {...stylex.props(styles.group)}>
        {remove && (
          <IconButton
            type="button"
            icon="trash"
            label="Delete input"
            onClick={() => {
              remove();
              close();
            }}
          />
        )}
        <IconButton type="submit" icon="check" label="Apply input" disabled={!!error} />
      </div>
      {error && (
        <span role="alert" {...stylex.props(styles.feedback)}>
          {error}
        </span>
      )}
    </form>
  );
}

function InputTrack({
  fixture,
  inputs,
  setInputs,
  run,
  disabled,
}: {
  fixture: ActionTrial2D;
  inputs: readonly ActionInput2D[];
  setInputs: (inputs: readonly ActionInput2D[]) => void;
  run?: PlayRun;
  disabled: boolean;
}) {
  const sorted = [...inputs].sort((a, b) => a.step - b.step);
  const nextStep = (sorted.at(-1)?.step ?? 0) + 1;
  return (
    <div role="group" aria-label="Trial inputs" {...stylex.props(styles.track)}>
      <span {...stylex.props(styles.heading)}>
        <Icon name="timeline" />
        Inputs
      </span>
      {sorted.map((input, i) => {
        const marker = (
          <Button
            aria-label={input.action + " at step " + input.step}
            style={styles.key}
            disabled={!run && disabled}
            onClick={disabled && run ? () => run.requestSeek(input.step) : undefined}
          >
            <span {...stylex.props(styles.at)}>{input.step}</span>
            <span {...stylex.props(shared.ellipsis)}>{input.action}</span>
          </Button>
        );
        return (
          <div key={input.step} {...stylex.props(styles.group)}>
            {i > 0 && (
              <span {...stylex.props(styles.join)}>
                <Icon name="chevron" size={12} />
              </span>
            )}
            {disabled ? (
              marker
            ) : (
              <Popover
                label="Edit input"
                onOpenChange={(open) => {
                  if (open && run) run.requestSeek(input.step);
                }}
                trigger={marker}
              >
                {(close) => (
                  <InputEditor
                    initial={input}
                    actions={fixture.actions}
                    inputs={inputs}
                    close={close}
                    save={(next) => setInputs(inputs.map((item) => (item === input ? next : item)))}
                    remove={() => setInputs(inputs.filter((item) => item !== input))}
                  />
                )}
              </Popover>
            )}
          </div>
        );
      })}
      {!disabled && (
        <Popover label="Add input" trigger={<IconButton icon="plus" label="Add input" />}>
          {(close) => (
            <InputEditor
              initial={{ step: nextStep, action: fixture.actions[0]! }}
              actions={fixture.actions}
              inputs={inputs}
              save={(input) => setInputs([...inputs, input])}
              close={close}
            />
          )}
        </Popover>
      )}
    </div>
  );
}

export function AnimationWorkspace({ editing, play }: { editing: ClipEditing; play: PlayService }) {
  const trials = editing.editor.project.actionTrials ?? [];
  const [index, pick] = useState(-1);
  const run = useStore(play.state, (s) => s.run);
  const starting = useStore(play.state, (s) => s.starting);
  const active = run?.trial?.selection.fixture ?? trials[index];
  if (!trials.length) return <AnimationPanel editing={editing} />;
  return (
    <div {...stylex.props(styles.workspace)}>
      <div {...stylex.props(styles.switcher)}>
        <Button
          look="quiet"
          disabled={starting || !!run?.trial}
          pressed={!active}
          onClick={() => pick(-1)}
        >
          Pose
        </Button>
        {trials.map((fixture, i) => (
          <Button
            look="quiet"
            key={fixture.title}
            disabled={starting || !!run}
            pressed={active === fixture}
            onClick={() => {
              editing.state.set({ playing: false });
              pick(i);
            }}
          >
            {fixture.title}
          </Button>
        ))}
      </div>
      {active ? (
        <TrialControls key={active.title} fixture={active} play={play} close={() => pick(-1)} />
      ) : (
        <AnimationPanel editing={editing} />
      )}
    </div>
  );
}

function TrialControls({
  fixture,
  play,
  close,
}: {
  fixture: ActionTrial2D;
  play: PlayService;
  close: () => void;
}) {
  const editor = useEditor();
  const { run, starting } = useStore(play.state, (s) => s);
  const [actor, setActor] = useState(run?.trial?.selection.actor ?? fixture.actors[0]!);
  const [target, setTarget] = useState(run?.trial?.selection.target ?? fixture.targets[0]!);
  const [scene, setScene] = useState(run?.trial?.selection.scene ?? fixture.scenes[0]!);
  const [seed, setSeed] = useState(run?.trial?.selection.seed ?? 1);
  const [inputs, setInputs] = useState<readonly ActionInput2D[]>(
    run?.trial?.selection.inputs ?? fixture.inputs,
  );

  return (
    <div {...stylex.props(styles.body)}>
      {run?.trial ? (
        <Playback run={run} play={play} close={close} />
      ) : (
        <>
          <div {...stylex.props(styles.row)}>
            <Choice label="Scene" values={fixture.scenes} value={scene} change={setScene} />
            <Choice label="Actor" values={fixture.actors} value={actor} change={setActor} />
            <Choice label="Target" values={fixture.targets} value={target} change={setTarget} />
            <div {...stylex.props(styles.label)}>
              Seed
              <IntegerField label="Seed" value={seed} min={0} max={0xffffffff} onChange={setSeed} />
            </div>
            <span {...stylex.props(shared.grow)} />
            {starting ? (
              <Button onClick={() => play.stop()}>Cancel launch</Button>
            ) : (
              <Button
                disabled={!!run}
                icon="play"
                look="primary"
                onClick={() =>
                  void editor.attempt(
                    play.start(scene, { trial: { fixture, scene, actor, target, seed, inputs } }),
                  )
                }
              >
                Run trial
              </Button>
            )}
          </div>
          <InputTrack fixture={fixture} inputs={inputs} setInputs={setInputs} disabled={starting} />
        </>
      )}
    </div>
  );
}

function Playback({ run, play, close }: { run: PlayRun; play: PlayService; close: () => void }) {
  const source = useStore(run.state, (s) => s.playback.source);
  return (
    <PlaybackTrack
      key={source}
      run={run}
      branch={source === "attempt"}
      exit={() => {
        play.stop();
        close();
      }}
    />
  );
}

function PlaybackTrack({ run, branch, exit }: { run: PlayRun; branch: boolean; exit: () => void }) {
  const editor = useEditor();
  const [busy, setBusy] = useState(false);
  const [inputs, setInputs] = useState(() => run.trial!.scheduledInputs);
  const canReturn = useStore(run.state, (s) => s.playback.canReturnOriginal);
  const recorded = run.trial!.selection.inputs;
  const changed =
    recorded.length !== inputs.length ||
    inputs.some(
      (input) =>
        !recorded.some(
          (original) => input.step === original.step && input.action === original.action,
        ),
    );
  return (
    <>
      <div {...stylex.props(styles.row)}>
        <ObservationControls run={run} />
        <span {...stylex.props(shared.grow)} />
        {branch ? (
          <Button icon="undo" disabled={!canReturn} onClick={() => run.returnToOriginal()}>
            Original
          </Button>
        ) : (
          <Button
            look="primary"
            icon="git"
            disabled={busy || !changed}
            onClick={() => {
              setBusy(true);
              void editor.attempt(run.branchTrial(inputs)).finally(() => setBusy(false));
            }}
          >
            Branch inputs
          </Button>
        )}
        <Button icon="stop" look="quiet" onClick={exit}>
          Exit trial
        </Button>
      </div>
      <InputTrack
        fixture={run.trial!.selection.fixture}
        inputs={inputs}
        setInputs={setInputs}
        run={run}
        disabled={branch || busy}
      />
      <Observation run={run} />
    </>
  );
}

const tracks = [
  ["Before contact", "input", "colliders", "damage", "canCancel"],
  ["Resolution", "contacts", "cancel", "events"],
  ["After step", "motion", "knockback", "animationStep", "pose", "stopSteps"],
  ["Feedback", "camera", "audio"],
] as const;

function display(sample: ActionSample | undefined, key: keyof ActionSample) {
  const value = sample?.[key];
  if (value === undefined) return key === "input" ? "—" : "Unavailable";
  if (Array.isArray(value))
    return (
      value
        .map((v) =>
          typeof v === "string"
            ? v
            : Object.entries(v)
                .map(([k, x]) => k + " " + (typeof x === "number" ? +x.toFixed(2) : x))
                .join(" · "),
        )
        .join(" / ") || "—"
    );
  return typeof value === "object"
    ? Object.entries(value)
        .map(([name, n]) => name + " " + Number(n.toFixed(2)))
        .join(" · ")
    : String(value);
}

function ObservationControls({ run }: { run: PlayRun }) {
  const { step, first, end } = useStore(run.state, (s) => s);
  const trial = run.trial!;
  const sample = trial.get(step);
  const seek = (value: number) => run.requestSeek(value);
  const change = trial.firstChange;
  return (
    <>
      <div {...stylex.props(styles.label)}>
        Step
        <IntegerField
          label="Action step"
          value={step}
          min={first}
          max={end}
          onFocus={() => run.pause()}
          onChange={seek}
        />
      </div>
      <div {...stylex.props(styles.seek)}>
        <Slider
          label="Inspect step"
          min={first}
          max={Math.max(first + 1, end)}
          value={step}
          disabled={end === first}
          onChange={seek}
          onDragStart={() => run.pause()}
        />
      </div>
      {sample?.cancel && (
        <strong {...stylex.props(sample.cancel === "accepted" ? styles.positive : styles.negative)}>
          Interrupt {sample.cancel}
        </strong>
      )}
      {change !== undefined && (
        <Button look="quiet" onClick={() => seek(change)}>
          First change · {change}
        </Button>
      )}
    </>
  );
}

function Observation({ run }: { run: PlayRun }) {
  const step = useStore(run.state, (s) => s.step);
  const trial = run.trial!;
  const sample = trial.get(step);
  const original = trial.source(step);
  return (
    <div {...stylex.props(styles.observation)}>
      {tracks.map(([phase, ...keys]) => (
        <section key={phase} {...stylex.props(styles.phase)}>
          <strong {...stylex.props(styles.title)}>{phase}</strong>
          {keys.map((key) => {
            const value = display(sample, key);
            const old = original && display(original, key);
            const changed = old !== undefined && old !== value;
            return (
              <div key={key} {...stylex.props(styles.entry)}>
                <span {...stylex.props(styles.muted)}>
                  {key.replace(/[A-Z]/g, (letter) => " " + letter.toLowerCase())}
                </span>
                <div {...stylex.props(changed && styles.compared)}>
                  {value}
                  {changed && <div {...stylex.props(styles.muted)}>Original · {old}</div>}
                </div>
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}
