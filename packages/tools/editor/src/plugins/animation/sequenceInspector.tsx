import * as stylex from "@stylexjs/stylex";
import {
  timelineCueSound,
  type SpatialSequenceDoc,
  type TimelineCueDoc,
  type TimelineJsonValue,
  type TimelineScalar,
  type TimelineSubClipDoc,
  type TimelineTargetRef,
} from "@takten/animation";
import { TIMELINE_EASES } from "@takten/animation/documents";
import { freeName } from "@takten/commands";
import { isObject } from "@takten/scene";
import { useState, type ReactNode } from "react";

import { useEditor, useSession, useStore } from "../../client/api";
import { sequenceWords as w } from "../../client/messages/sequence";
import {
  AxisField,
  Button,
  Checkbox,
  FieldLabel,
  FieldList,
  FieldRow,
  IconButton,
  Select,
  Subsection,
  Tabs,
  TextArea,
  shared,
} from "../../ui";
import { color, font, size, space } from "../../ui/tokens.stylex";
import {
  NumberEdit,
  SoundEdit,
  TextEdit,
  choices,
  showsPenetration,
  type SequenceEditor,
} from "./sequenceControls";
import {
  cutTo,
  duplicateCamera,
  retimeSequence,
  sameChannel,
  setChannel,
  tickOfItem,
  type SequenceItem,
} from "./sequenceEditing";
import { cueOptions } from "./sequenceRows";

const styles = stylex.create({
  axes: {
    display: "grid",
    gridTemplateColumns: {
      default: "5.5em repeat(3,minmax(0,1fr))",
      "@container (max-width: 278px)": "repeat(3,minmax(0,1fr))",
    },
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
  },
  axesLabel: {
    gridColumn: { default: "auto", "@container (max-width: 278px)": "1 / -1" },
  },
  fullWidth: { gridColumn: "1 / -1" },
  fields: {
    paddingInlineStart: `calc(${size.inset} + ${space.l})`,
    paddingInlineEnd: size.inset,
    paddingBlock: space.s,
    display: "grid",
    gap: space.m,
    minWidth: 0,
  },
  name: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    fontWeight: font.strong,
    minWidth: 0,
  },
  subtitle: { fontSize: size.small, color: color.muted },
  notice: { color: color.warning },
  info: {
    display: "grid",
    gap: space.xs,
    fontVariantNumeric: "tabular-nums",
    overflowWrap: "anywhere",
    userSelect: "text",
  },
  sample: { display: "flex", flexWrap: "wrap", gap: space.s },
  inspector: {
    display: "grid",
    gridTemplateRows: "minmax(0,1fr)",
    minWidth: 0,
    minHeight: 0,
    backgroundColor: color.frame,
  },
});

const dropChannel = (doc: SpatialSequenceDoc, target: TimelineTargetRef) => ({
  ...doc,
  tracks: doc.tracks!.filter((t) => !sameChannel(t.target, target)),
});

function CameraGroup({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <FieldList>
      <Subsection title={title} open={open} onToggle={setOpen} hidden={0}>
        {open && children}
      </Subsection>
    </FieldList>
  );
}

function CameraFields({ editor }: { editor: SequenceEditor }) {
  const { doc, sequence, clock } = editor;
  const tick = useStore(clock.screen, (s) => s.step);
  const { camera, id, time } = sequence.shotAt(tick);
  const index = doc.spatial.shots.findIndex((shot) => shot.time === time);
  const cameras = [
    ...new Set(doc.tracks!.filter((t) => t.target.kind === "camera3d").map((t) => t.target.id)),
  ];
  const target = (property: string) => ({ kind: "camera3d", id: camera, property });
  const sample = (property: string) => sequence.valueAt("camera3d", camera, property, tick);
  const number = (key: string) => sample(key) as number | undefined;
  const channel = (property: string) => (value: TimelineScalar) =>
    setChannel(doc, target(property), tick, value);
  function axes(label: string, keys: readonly string[]) {
    return (
      <div {...stylex.props(styles.axes)}>
        <div {...stylex.props(styles.axesLabel)}>
          <FieldLabel unit="m">{label}</FieldLabel>
        </div>
        {keys.map((key, i) => {
          const axis = "XYZ"[i]!;
          const write = channel(key);
          return (
            <AxisField
              key={key}
              label={label + " " + axis}
              axis={axis}
              value={number(key)}
              min={-Infinity}
              max={Infinity}
              step={0.01}
              unit="m"
              cancelOnCaptureLoss
              onDrag={() => editor.gesture(write)}
              onChange={(n) => void editor.apply(() => write(n))}
            />
          );
        })}
      </div>
    );
  }
  function copy() {
    const name = freeName(camera, (other) => cameras.includes(other));
    void editor.apply(() => cutTo(duplicateCamera(doc, camera, name), time, name), true);
  }
  const lens = number("fovY") === undefined ? "focalLength" : "fovY";
  const role = String(sample("track") ?? "");
  const focus = number("focusDistance");
  const aperture = number("aperture");
  return (
    <>
      <FieldList>
        <FieldRow tools={<IconButton small icon="copy" label={w.duplicate} onClick={copy} />}>
          <FieldLabel>{w.camera}</FieldLabel>
          <Select
            label={w.camera}
            items={choices(cameras)}
            value={camera}
            onChange={(name) => void editor.apply(() => cutTo(doc, time, name))}
          />
        </FieldRow>
        <TextEdit
          label={w.shot}
          value={id}
          onCommit={(name) =>
            void editor.apply(() => ({
              ...doc,
              spatial: {
                ...doc.spatial,
                shots: doc.spatial.shots.map((s, i) => (i === index ? { ...s, id: name } : s)),
              },
            }))
          }
        />
        {index > 0 && (
          <NumberEdit
            editor={editor}
            label={w.start}
            unit={w.frameUnit}
            min={doc.spatial.shots[index - 1]!.time + 1}
            max={(doc.spatial.shots[index + 1]?.time ?? doc.duration) - 1}
            integer
            value={time}
            change={(to) => retimeSequence(doc, [{ kind: "cut", index }], () => to)}
          />
        )}
      </FieldList>
      <CameraGroup title={w.transform}>
        {axes(w.position, ["x", "y", "z"])}
        {axes(role ? w.offset : w.target, ["targetX", "targetY", "targetZ"])}
        <TextEdit
          label={w.track}
          placeholder={w.none}
          value={role}
          onCommit={(name) =>
            void editor.apply(() => {
              const start =
                tick > 0 && sample("track") === undefined
                  ? setChannel(doc, target("track"), 0, "")
                  : doc;
              return setChannel(start, target("track"), tick, name.trim());
            })
          }
        />
      </CameraGroup>
      <CameraGroup title={w.projection}>
        <NumberEdit
          editor={editor}
          label={w[lens]}
          value={number(lens)}
          min={0.01}
          max={lens === "fovY" ? 179.99 : Infinity}
          unit={lens === "fovY" ? "°" : "mm"}
          step={0.1}
          change={channel(lens)}
        />
        <NumberEdit
          editor={editor}
          label={w.sensorHeight}
          value={number("sensorHeight") ?? 24}
          min={0.01}
          step={0.1}
          unit="mm"
          change={channel("sensorHeight")}
        />
        <FieldRow>
          <FieldLabel>{w.depth}</FieldLabel>
          <Checkbox
            label={w.depth}
            checked={aperture !== undefined}
            onChange={(enabled) =>
              void editor.apply(
                () => (enabled ? channel("aperture")(2.8) : dropChannel(doc, target("aperture"))),
                true,
              )
            }
          />
        </FieldRow>
        {aperture !== undefined && (
          <>
            <NumberEdit
              editor={editor}
              label={w.focusDistance}
              value={focus}
              min={0.001}
              step={0.01}
              unit="m"
              change={channel("focusDistance")}
              placeholder={w.auto}
              tools={
                focus !== undefined && (
                  <IconButton
                    small
                    icon="reset"
                    label={w.auto}
                    onClick={() =>
                      void editor.apply(() => dropChannel(doc, target("focusDistance")), true)
                    }
                  />
                )
              }
            />
            <NumberEdit
              editor={editor}
              label={w.aperture}
              value={aperture}
              min={0.01}
              step={0.1}
              unit="ƒ"
              change={channel("aperture")}
            />
            <NumberEdit
              editor={editor}
              label={w.maxBlurRadius}
              value={number("maxBlurRadius") ?? 8}
              min={0}
              step={0.1}
              unit="px"
              change={channel("maxBlurRadius")}
            />
          </>
        )}
      </CameraGroup>
    </>
  );
}

function KeyFields({
  editor,
  item,
}: {
  editor: SequenceEditor;
  item: Extract<SequenceItem, { kind: "key" }>;
}) {
  const { doc } = editor;
  const track = doc.tracks![item.index]!;
  const raw = track.keys[item.tick]!;
  const frame = typeof raw === "object" ? raw : { value: raw };
  const { value } = frame;
  const write = (next: TimelineScalar) => setChannel(doc, track.target, item.tick, next);
  const numeric = typeof value === "number";
  return (
    <>
      <FieldRow>
        <FieldLabel>{w.channel}</FieldLabel>
        <span
          title={track.target.id + " · " + track.target.property}
          {...stylex.props(shared.ellipsis)}
        >
          {track.target.id + " · " + track.target.property}
        </span>
      </FieldRow>
      {numeric ? (
        <NumberEdit
          editor={editor}
          label={w.value}
          value={value}
          change={write}
          integer={track.valueType === "integer"}
        />
      ) : typeof value === "boolean" ? (
        <FieldRow>
          <FieldLabel>{w.value}</FieldLabel>
          <Checkbox
            label={w.value}
            checked={value}
            onChange={(next) => void editor.apply(() => write(next))}
          />
        </FieldRow>
      ) : (
        <TextEdit
          label={w.value}
          value={value}
          onCommit={(next) => void editor.apply(() => write(next))}
        />
      )}
      {numeric && track.valueType !== "discrete" && (
        <FieldRow>
          <FieldLabel>{w.ease}</FieldLabel>
          <Select
            label={w.ease}
            value={frame.ease ?? track.ease ?? "linear"}
            items={choices(TIMELINE_EASES)}
            onChange={(ease) =>
              void editor.apply(() => setChannel(doc, track.target, item.tick, { ...frame, ease }))
            }
          />
        </FieldRow>
      )}
    </>
  );
}

function ClipFields({ editor, index }: { editor: SequenceEditor; index: number }) {
  const { doc } = editor;
  const clip = doc.subclips![index]!;
  const { kind, id, property } = clip.target;
  const change = (patch: Partial<TimelineSubClipDoc>) => ({
    ...doc,
    subclips: doc.subclips!.map((c, i) => (i === index ? { ...c, ...patch } : c)),
  });
  const source = (name: string) => void editor.apply(() => change({ clip: name }));
  return (
    <>
      <TextEdit
        label={w.subject}
        value={id}
        onCommit={(next) =>
          void editor.apply(() => change({ target: { ...clip.target, id: next } }))
        }
      />
      <TextEdit
        label={w.channel}
        value={property}
        onCommit={(next) =>
          void editor.apply(() => change({ target: { ...clip.target, property: next } }))
        }
      />
      {kind === "audio" ? (
        <SoundEdit value={clip.clip} onChange={source} />
      ) : (
        <TextEdit
          label={kind === "subtitle" ? w.line : w.action}
          value={clip.clip}
          onCommit={source}
        />
      )}
      <NumberEdit
        editor={editor}
        label={w.duration}
        value={clip.duration}
        integer
        min={1}
        max={doc.duration - clip.start}
        unit={w.frameUnit}
        change={(duration) => change({ duration })}
      />
      {kind !== "subtitle" && (
        <>
          <NumberEdit
            editor={editor}
            label={w.clipIn}
            value={clip.clipIn ?? 0}
            integer
            min={0}
            unit={w.frameUnit}
            change={(clipIn) => change({ clipIn })}
          />
          <NumberEdit
            editor={editor}
            label={w.speed}
            value={clip.speed ?? 1}
            min={0.01}
            change={(speed) => change({ speed })}
          />
        </>
      )}
    </>
  );
}

function CueFields({ editor, index }: { editor: SequenceEditor; index: number }) {
  const { doc } = editor;
  const cue = doc.cues![index]!;
  const change = (patch: Partial<TimelineCueDoc>) => ({
    ...doc,
    cues: doc.cues!.map((c, i) => (i === index ? { ...c, ...patch } : c)),
  });
  if (cue.target.kind !== "audio")
    return (
      <>
        <TextEdit
          label={w.subject}
          value={cue.target.id}
          onCommit={(id) => void editor.apply(() => change({ target: { ...cue.target, id } }))}
        />
        <TextEdit
          label={w.channel}
          value={cue.target.property}
          onCommit={(property) =>
            void editor.apply(() => change({ target: { ...cue.target, property } }))
          }
        />
        <TextEdit
          label={w.payload}
          value={JSON.stringify(cue.payload) ?? ""}
          onCommit={(value) => void editor.apply(() => change({ payload: JSON.parse(value) }))}
        />
      </>
    );
  const sound = timelineCueSound(cue);
  const payload = isObject(cue.payload)
    ? cue.payload
    : typeof cue.payload === "string"
      ? { sound }
      : {};
  const options = cueOptions(cue);
  return (
    <>
      <SoundEdit
        value={sound}
        onChange={(path) =>
          void editor.apply(() => {
            if (typeof cue.payload === "string") return change({ payload: path });
            if (typeof payload["sound"] === "string")
              return change({ payload: { ...payload, sound: path } });
            return change({ target: { ...cue.target, id: path } });
          })
        }
      />
      {(["volume", "pitch", "from", "duration", "priority"] as const).map((key) => (
        <NumberEdit
          key={key}
          editor={editor}
          label={w[key]}
          value={options[key]}
          min={key === "pitch" ? 0.01 : key === "priority" ? -Infinity : 0}
          integer={key === "priority"}
          unit={key === "duration" || key === "from" ? w.seconds : ""}
          change={(next) => change({ payload: { ...payload, [key]: next } })}
        />
      ))}
    </>
  );
}

function SelectedFields({ editor, item }: { editor: SequenceEditor; item: SequenceItem }) {
  const { doc } = editor;
  if (item.kind === "cut") return <CameraFields editor={editor} />;
  const marker = item.kind === "marker" ? doc.markers![item.index] : undefined;
  function updateMarker(name: string, payload?: TimelineJsonValue) {
    return {
      ...doc,
      markers: doc.markers!.map((m, i) =>
        i === item.index ? { time: m.time, name, ...(payload !== undefined && { payload }) } : m,
      ),
    };
  }
  return (
    <FieldList>
      <NumberEdit
        editor={editor}
        label={w.start}
        min={0}
        integer
        value={tickOfItem(doc, item)}
        max={
          item.kind === "key"
            ? doc.duration
            : doc.duration - (item.kind === "clip" ? doc.subclips![item.index]!.duration! : 1)
        }
        change={(to) => retimeSequence(doc, [item], () => to)}
      />
      {item.kind === "key" && <KeyFields editor={editor} item={item} />}
      {item.kind === "clip" && <ClipFields editor={editor} index={item.index} />}
      {item.kind === "cue" && <CueFields editor={editor} index={item.index} />}
      {marker && (
        <>
          <TextEdit
            label={w.event}
            value={marker.name}
            onCommit={(name) => void editor.apply(() => updateMarker(name, marker.payload))}
          />
          <TextEdit
            label={w.payload}
            value={JSON.stringify(marker.payload) ?? ""}
            onCommit={(text) =>
              void editor.apply(() =>
                updateMarker(marker.name, text.trim() ? JSON.parse(text) : undefined),
              )
            }
          />
        </>
      )}
    </FieldList>
  );
}

function SequenceSettings({ editor }: { editor: SequenceEditor }) {
  const host = useEditor();
  const scenes = useSession((s) => s.documents);
  const { doc } = editor;
  const { scene, stepRate } = doc.spatial;
  const names = [
    ...(host.project.modes ?? []).map((m) => m.id),
    ...[...scenes.keys()].filter((f) => f.endsWith(".scene")),
  ];
  const name = typeof scene === "string" ? scene : scene.id;
  if (!names.includes(name)) names.push(name);
  const target = (id: string) => (host.project.modes?.some((m) => m.id === id) ? { id } : id);
  return (
    <FieldList>
      <FieldRow>
        <FieldLabel>{w.scene}</FieldLabel>
        <Select
          label={w.scene}
          value={name}
          items={choices(names)}
          onChange={(id) =>
            void editor.apply(() => ({ ...doc, spatial: { ...doc.spatial, scene: target(id) } }))
          }
        />
      </FieldRow>
      {typeof scene !== "string" && (
        <FieldRow stacked>
          <FieldLabel>{w.params}</FieldLabel>
          <TextArea
            style={styles.fullWidth}
            label={w.params}
            value={JSON.stringify(scene.params, null, 2) ?? ""}
            onCommit={(text) =>
              void editor.apply(() => ({
                ...doc,
                spatial: {
                  ...doc.spatial,
                  scene: {
                    id: scene.id,
                    ...(text.trim() && { params: JSON.parse(text) }),
                  },
                },
              }))
            }
          />
        </FieldRow>
      )}
      <NumberEdit
        editor={editor}
        label={w.stepRate}
        value={stepRate}
        min={1}
        integer
        unit="Hz"
        change={(stepRate) => ({ ...doc, spatial: { ...doc.spatial, stepRate } })}
        clear
      />
      <NumberEdit
        editor={editor}
        label={w.duration}
        value={doc.duration}
        min={1}
        integer
        unit={w.frameUnit}
        change={(duration) => ({ ...doc, duration })}
      />
    </FieldList>
  );
}

function Contacts({ editor }: { editor: SequenceEditor }) {
  const shown = useStore(editor.clock.screen, (s) => s.shown);
  if (!shown?.contacts.length)
    return <span {...stylex.props(styles.subtitle)}>{w.noContacts}</span>;
  return (
    <>
      {shown.contacts.map((c, i) => (
        <div key={i} {...stylex.props(styles.info)}>
          <span title={c.source + " · " + c.world + "/" + c.entity} {...stylex.props(styles.name)}>
            {i + 1 + " · " + c.id}
          </span>
          <span>{c.joint + " · " + c.kind}</span>
          <div {...stylex.props(styles.sample)}>
            {(c.kind === "plant" || c.kind === "clearance") && !c.normal ? (
              <span {...stylex.props(styles.notice)}>{w.noSurface}</span>
            ) : (
              <>
                <span>{w.error + " " + (c.residual * 1000).toFixed(2) + " mm"}</span>
                {c.normal && (
                  <span {...stylex.props(showsPenetration(c.penetration) && styles.notice)}>
                    {w.penetration + " " + (c.penetration * 1000).toFixed(2) + " mm"}
                  </span>
                )}
                {!c.reachable && <span {...stylex.props(styles.notice)}>{w.unreachable}</span>}
              </>
            )}
          </div>
          {(
            [
              ["point", c.position],
              ["contactTarget", c.target],
            ] as const
          ).map(([field, p]) => (
            <span key={field} {...stylex.props(styles.subtitle)}>
              {w[field] + " · " + [p.x, p.y, p.z].map((n) => n.toFixed(3)).join(", ") + " m"}
            </span>
          ))}
        </div>
      ))}
    </>
  );
}

export function SequenceInspector({
  editor,
  items,
  tab,
  show,
  remove,
}: {
  editor: SequenceEditor;
  items: readonly SequenceItem[];
  tab: string;
  show: (tab: string) => void;
  remove: () => void;
}) {
  const first = items[0];
  const [camera, setCamera] = useState(false);
  return (
    <div {...stylex.props(styles.inspector)}>
      <Tabs
        label={w.title}
        shown={tab}
        onShow={show}
        tabs={[
          { id: "edit", title: w.properties, icon: "settings" },
          { id: "contacts", title: w.contacts, icon: "bone" },
          { id: "settings", title: w.settings, icon: "timeline" },
        ]}
      >
        <div {...stylex.props(styles.fields)}>
          {tab === "settings" ? (
            <SequenceSettings editor={editor} />
          ) : tab === "contacts" ? (
            <Contacts editor={editor} />
          ) : (
            <>
              {first && (
                <div {...stylex.props(styles.name)}>
                  <span {...stylex.props(shared.grow, shared.ellipsis)}>
                    {w.accepted(items.length)}
                  </span>
                  {first.kind !== "cut" && (
                    <Button
                      look="quiet"
                      icon="camera"
                      pressed={camera}
                      onClick={() => setCamera(!camera)}
                    >
                      {w.camera}
                    </Button>
                  )}
                  <IconButton
                    small
                    icon="trash"
                    label={w.remove}
                    disabled={items.some((i) => i.kind === "cut" && i.index === 0)}
                    onClick={remove}
                  />
                </div>
              )}
              {first && items.length === 1 && (!camera || first.kind === "cut") ? (
                <SelectedFields editor={editor} item={first} />
              ) : (
                <CameraFields editor={editor} />
              )}
            </>
          )}
        </div>
      </Tabs>
    </div>
  );
}
