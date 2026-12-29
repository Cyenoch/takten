import * as stylex from "@stylexjs/stylex";
import { useState } from "react";

import { sequenceWords as w } from "../../client/messages/sequence";
import {
  Button,
  Checkbox,
  FieldLabel,
  FieldList,
  FieldRow,
  NumberField,
  Popover,
  Select,
  TextInput,
  dragValue,
} from "../../ui";
import { size, space } from "../../ui/tokens.stylex";
import { SoundEdit, type SequenceEditor } from "./sequenceControls";
import { setChannel } from "./sequenceEditing";

const styles = stylex.create({
  form: { display: "grid", width: "min(320px, 80vw)", padding: size.inset, gap: space.m },
  add: { justifySelf: "end" },
});
const kinds = ["addPath", "addActor", "addProp", "subtitle", "audio", "cue", "marker"] as const;
const categories = ["actor", "prop"] as const;
const types = ["number", "text", "boolean"] as const;
const options = <T extends keyof typeof w>(names: readonly T[]) =>
  names.map((value) => ({ value, title: String(w[value]) }));

function InsertForm({ editor, close }: { editor: SequenceEditor; close: () => void }) {
  const { doc, clock } = editor;
  const [kind, choose] = useState<(typeof kinds)[number]>("addPath");
  const [subject, setSubject] = useState("");
  const [category, setCategory] = useState<(typeof categories)[number]>("actor");
  const [property, setProperty] = useState("x");
  const [source, setSource] = useState("");
  const [sound, setSound] = useState("");
  const [type, setType] = useState<(typeof types)[number]>("number");
  const [number, setNumber] = useState(0);
  const [text, setText] = useState("");
  const [checked, setChecked] = useState(true);
  const needsSubject = kind !== "cue" && kind !== "marker";
  const audio = kind === "audio" || kind === "cue";
  const name = kind === "marker" ? w.event : kind === "subtitle" ? w.line : w.action;
  const valid =
    (!needsSubject || subject.trim()) &&
    (kind === "addPath" ? property.trim() : audio ? sound : source.trim());
  function insert() {
    const time = clock.screen.state.step;
    const id = subject.trim();
    if (kind === "marker")
      return { ...doc, markers: [...(doc.markers ?? []), { time, name: source.trim() }] };
    if (kind === "cue")
      return {
        ...doc,
        cues: [
          ...(doc.cues ?? []),
          { time, target: { kind: "audio", id: sound, property: "play" } },
        ],
      };
    if (kind === "addPath")
      return setChannel(
        doc,
        { kind: category, id, property: property.trim() },
        time,
        type === "text" ? text : type === "boolean" ? checked : number,
      );
    const role = kind === "addActor" ? "actor" : kind === "addProp" ? "prop" : kind;
    const target = {
      kind: role,
      id,
      property: kind === "subtitle" ? "line" : kind === "audio" ? "sound" : "action",
    };
    const duration = Math.min(doc.spatial.stepRate, doc.duration - time);
    return {
      ...doc,
      subclips: [
        ...(doc.subclips ?? []),
        { target, start: time, clip: audio ? sound : source.trim(), duration },
      ],
    };
  }
  return (
    <form
      {...stylex.props(styles.form)}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid)
          void editor.apply(insert, true).then((ok) => {
            if (ok) close();
          });
      }}
    >
      <FieldList>
        <FieldRow>
          <FieldLabel>{w.type}</FieldLabel>
          <Select label={w.type} value={kind} items={options(kinds)} onChange={choose} />
        </FieldRow>
        {kind === "addPath" && (
          <FieldRow>
            <FieldLabel>{w.binding}</FieldLabel>
            <Select
              label={w.binding}
              value={category}
              items={options(categories)}
              onChange={setCategory}
            />
          </FieldRow>
        )}
        {needsSubject && (
          <FieldRow>
            <FieldLabel>{w.subject}</FieldLabel>
            <TextInput label={w.subject} value={subject} onChange={setSubject} />
          </FieldRow>
        )}
        {kind === "addPath" ? (
          <>
            <FieldRow>
              <FieldLabel>{w.channel}</FieldLabel>
              <TextInput label={w.channel} value={property} onChange={setProperty} />
            </FieldRow>
            <FieldRow>
              <FieldLabel>{w.valueType}</FieldLabel>
              <Select label={w.valueType} value={type} items={options(types)} onChange={setType} />
            </FieldRow>
            {type === "number" ? (
              <FieldRow>
                <NumberField
                  label={w.value}
                  min={-Infinity}
                  max={Infinity}
                  value={number}
                  step={0.01}
                  onChange={setNumber}
                  onDrag={() => dragValue(number, setNumber)}
                />
              </FieldRow>
            ) : (
              <FieldRow>
                <FieldLabel>{w.value}</FieldLabel>
                {type === "boolean" ? (
                  <Checkbox label={w.value} checked={checked} onChange={setChecked} />
                ) : (
                  <TextInput label={w.value} value={text} onChange={setText} />
                )}
              </FieldRow>
            )}
          </>
        ) : audio ? (
          <SoundEdit value={sound} onChange={setSound} />
        ) : (
          <FieldRow>
            <FieldLabel>{name}</FieldLabel>
            <TextInput label={name} value={source} onChange={setSource} />
          </FieldRow>
        )}
      </FieldList>
      <Button style={styles.add} look="primary" type="submit" disabled={!valid}>
        {w.add}
      </Button>
    </form>
  );
}

export function InsertMenu({ editor }: { editor: SequenceEditor }) {
  return (
    <Popover
      label={w.add}
      trigger={
        <Button icon="plus" look="quiet">
          {w.add}
        </Button>
      }
      onOpenChange={(open) => {
        if (open) editor.clock.pause();
      }}
    >
      {(close) => <InsertForm editor={editor} close={close} />}
    </Popover>
  );
}
