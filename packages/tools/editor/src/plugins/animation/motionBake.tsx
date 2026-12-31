import * as stylex from "@stylexjs/stylex";
import { useEffect, useRef, useState } from "react";
import { useEditor } from "../../client/api";
import { Button, Popover, TextInput } from "../../ui";
import type { TimelineRow } from "../../ui/timeline";
import { Choice, Scalar, styles } from "./motionUi";
import type { Source } from "./motionSource";

interface Contact {
  socket: string;
  support: string;
  from: number;
  to: number;
}
interface Measurement {
  target: string;
  socket: string;
  reason?: string;
  peak: {
    tangential: { value: number; sample: number };
    height: { value: number };
    projected: { value: number };
  };
  suggestion?: { travel: number };
  next?: number;
  samples?: { sample: number; tangential: number; height: number; projected: number }[];
}
interface Preview {
  previous: string | null;
  candidateHash: string;
  revision: string;
  frame: { pixelsPerMeter: number; anchor: [number, number] };
  images: { data: string }[];
  contacts: Measurement[];
  stale?: boolean;
}
type Job =
  | { kind: "idle" | "pending" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; preview: Preview; key: string };
type Publication =
  | { kind: "publishing"; controller: AbortController }
  | { kind: "failed"; key: string; message: string }
  | { kind: "published"; path: string; digest: string };
const headings = [0, 45, 90, 135, 180, 225, 270, 315];

export function useMotionBake(
  source: Source,
  id: string,
  time: number,
  duration: number,
  loop: boolean,
  review: boolean,
  seek: (target: string, at: number) => void,
) {
  const editor = useEditor();
  const [view, setView] = useState<"model" | "source" | "sprite" | "previous">("model");
  const [direction, setDirection] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [light, setLight] = useState(false);
  const [width, setWidth] = useState(128);
  const [count, setCount] = useState(18);
  const [plants, setPlants] = useState<Record<string, Contact[]>>({});
  const [detail, setDetail] = useState(0);
  const [offset, setOffset] = useState(0);
  const [travel, setTravel] = useState(0);
  const [straight, setStraight] = useState(false);
  const [name, setName] = useState(
    source.doc.model
      .replace(/\.[^.]+$/, "")
      .replace(/[^A-Za-z0-9_-]/g, "-")
      .slice(0, 64),
  );
  const [lock, setLock] = useState<Preview["frame"] | undefined>();
  const [include, setInclude] = useState(false);
  const [job, setJob] = useState<Job>({ kind: "idle" });
  const [publication, setPublication] = useState<Publication>();
  const publishing = publication?.kind === "publishing";
  const pages = useRef(new Map<string, Preview>());
  const height = (width * 3) / 4;
  const step = duration / (loop ? count : count - 1);
  const sample = Math.min(count - 1, Math.floor(time / step + 1e-7));
  const open = editor.document;
  const selected = editor.selected[0];
  const actor =
    selected?.components["Model3D"]?.["source"] === source.doc.model ? selected.id : undefined;
  const attachments: string[] = [];
  if (review && actor && open.kind === "ok") {
    const seen = new Set([actor]);
    for (const parent of seen)
      for (const [key, entity] of open.resolved.entities) {
        if (entity.components["SocketAttachment3D"]?.["actor"] === parent && !seen.has(key)) {
          seen.add(key);
          attachments.push(key);
        }
      }
  }
  const placement =
    include && actor && open.kind === "ok" ? { file: open.file, actor, attachments } : undefined;
  const contacts = plants[id] ?? [];
  const active = review && view !== "model" && !!id;
  const page = view === "previous" ? sample : sample - (sample % 4);
  const limit = view === "previous" ? 1 : Math.min(count - page, 4);
  const request = active
    ? JSON.stringify({
        source: "session",
        model: source.doc.model,
        expectedRevision: source.revision,
        name,
        placement,
        view,
        start: direction * count + page,
        limit,
        ...(contacts[detail] && { contactPage: { index: detail, start: offset } }),
        recipe: {
          actions: [
            {
              id,
              loop,
              samples: count,
              ...(!loop && { terminalHold: step }),
              contacts: contacts.map((c) => ({
                ...c,
                trialTravel: travel,
                condition: straight ? "straight" : "unknown",
                axis: [1, 0, 0],
                tolerance: 0.01,
              })),
            },
          ],
          headings,
          width,
          height,
          camera: "front",
          padding: 2,
          lock,
        },
      })
    : "";
  const preview = job.kind === "ready" && job.key === request ? job.preview : undefined;
  useEffect(() => {
    if (publication?.kind !== "publishing") return;
    return () => publication.controller.abort();
  }, [publication]);
  useEffect(() => {
    if (!active) return;
    const cached = pages.current.get(request);
    if (cached) {
      setJob({ kind: "ready", key: request, preview: cached });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setJob({ kind: "pending" });
    void editor.service.post("/api/models/motion/bake", JSON.parse(request), signal).then(
      (data) => {
        if (signal.aborted) return;
        const preview = data as Preview;
        if (pages.current.size >= 32) pages.current.delete(pages.current.keys().next().value!);
        pages.current.set(request, preview);
        setJob({ kind: "ready", key: request, preview });
      },
      (error) => {
        if (!signal.aborted) setJob({ kind: "failed", message: String(error) });
      },
    );
    return () => controller.abort();
  }, [editor, active, request]);
  function update(next: Contact[]) {
    setOffset(0);
    setPlants({ ...plants, [id]: next });
    setDetail(Math.max(0, Math.min(detail, next.length - 1)));
  }
  function resizeSamples(value: number) {
    const next = Math.round(value);
    setCount(next);
    if (next >= count) return;
    setOffset(0);
    setPlants(
      Object.fromEntries(
        Object.entries(plants).map(([action, intervals]) => [
          action,
          intervals.map((plant) => ({
            ...plant,
            from: Math.min(plant.from, next - 1),
            to: Math.min(plant.to, next - 1),
          })),
        ]),
      ),
    );
  }
  async function publish() {
    if (!preview || publishing) return;
    const controller = new AbortController();
    const { signal } = controller;
    setPublication({ kind: "publishing", controller });
    try {
      const { published } = (await editor.service.post(
        "/api/models/motion/bake",
        {
          ...JSON.parse(request),
          publish: { candidateHash: preview.candidateHash, previous: preview.previous },
        },
        signal,
      )) as { published: { path: string; digest: string } };
      if (signal.aborted) return;
      pages.current.clear();
      setJob((current) =>
        current.kind === "ready" && current.key === request
          ? { ...current, preview: { ...current.preview, previous: published.digest } }
          : current,
      );
      setPublication({ kind: "published", path: published.path, digest: published.digest });
    } catch (error) {
      if (!signal.aborted) setPublication({ kind: "failed", key: request, message: String(error) });
    }
  }
  const problem =
    job.kind === "failed"
      ? job.message
      : publication?.kind === "failed" && publication.key === request
        ? publication.message
        : undefined;
  const markers: (TimelineRow & { plantIndex?: number })[] = [];
  if (active)
    contacts.forEach((plant, index) => {
      const { from, to, socket } = plant;
      const spans = (
        from <= to
          ? [[from, to]]
          : [
              [0, to],
              [from, count - 1],
            ]
      ).map(([a, b]) => ({
        start: a! * step,
        end: Math.min(duration, (b! + 1) * step),
        label: socket,
      }));
      markers.push({
        id: "Plant " + (index + 1) + " · " + socket,
        times: spans.map((s) => s.start),
        spans,
        readOnly: true,
      });
      const peak = preview?.contacts[index]?.peak.tangential;
      if (peak)
        markers.push({
          plantIndex: index,
          id: "Peak " + (index + 1) + " · " + socket,
          times: [peak.sample * step],
          moments: true,
          readOnly: true,
        });
    });
  const sockets = Object.keys(source.doc.sockets);
  function selectPeak(index: number) {
    const row = preview?.contacts[index];
    if (row) seek(row.target, row.peak.tangential.sample * step);
  }
  return {
    markers,
    active,
    waiting: active && (!preview || publishing),
    selectPeak,
    picture: active && (
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: light ? "#f3f1eb" : "#171b20",
          display: "grid",
          overflow: "auto",
          placeItems: "safe center",
        }}
      >
        {preview && (
          <img
            alt={view + " · " + headings[direction] + "° · " + sample}
            width={width * zoom}
            height={height * zoom}
            style={{
              imageRendering: view === "source" ? "auto" : "pixelated",
              maxWidth: "none",
              objectFit: "cover",
              objectPosition:
                (limit === 1 ? 0 : ((sample - page) * 100) / (limit - 1)) + "% center",
            }}
            src={"data:image/png;base64," + preview.images[0]!.data}
          />
        )}
      </div>
    ),
    inspector: (
      <>
        <div {...stylex.props(styles.strip)}>
          <strong>Directional sprites</strong>
          <Popover
            label="Sprite bake help"
            trigger={<Button aria-label="Sprite bake help">?</Button>}
          >
            {() => (
              <div style={{ maxWidth: 240, padding: 10 }}>
                Scrub the timeline or use the arrow keys. Positive angles turn +Z toward +X. Lock
                framing before editing. Contact samples include both ends. A lower end crosses the
                loop seam. Travel is measured along +X in meters per cycle.
              </div>
            )}
          </Popover>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4 }}>
          {(["model", "source", "sprite", "previous"] as const).map((key) => (
            <Button key={key} pressed={view === key} onClick={() => setView(key)}>
              {key === "model"
                ? "3D"
                : key === "source"
                  ? "Source"
                  : key === "sprite"
                    ? "Sprite"
                    : "Previous"}
            </Button>
          ))}
        </div>
        {active && (
          <>
            <div {...stylex.props(styles.strip)}>
              <Choice
                label="Direction"
                options={headings.map((h, i) => ({ value: String(i), title: h + "°" }))}
                value={String(direction)}
                change={(v) => setDirection(Number(v))}
              />
              <Choice
                label="Zoom"
                value={String(zoom)}
                options={[1, 2, 3, 4].map((z) => ({ value: String(z), title: z + "×" }))}
                change={(v) => setZoom(Number(v))}
              />
              <Button pressed={light} onClick={() => setLight(!light)}>
                Light
              </Button>
            </div>
            <div {...stylex.props(styles.strip)}>
              <Choice
                label="Canvas"
                options={[128, 224].map((w) => ({
                  value: String(w),
                  title: w + " × " + (w * 3) / 4,
                }))}
                value={String(width)}
                change={(v) => {
                  setWidth(Number(v));
                  setLock(undefined);
                }}
              />
              <Scalar
                label="Samples"
                min={2}
                max={128}
                step={1}
                value={count}
                change={resizeSamples}
              />
            </div>
            <div {...stylex.props(styles.strip)}>
              <span {...stylex.props(styles.copy)}>
                Sample {sample} · {loop ? "Loop" : "Once"}
              </span>
              <Button
                pressed={!!lock}
                disabled={!preview && !lock}
                onClick={() =>
                  setLock(
                    lock
                      ? undefined
                      : preview && {
                          pixelsPerMeter: preview.frame.pixelsPerMeter,
                          anchor: preview.frame.anchor,
                        },
                  )
                }
              >
                Lock framing
              </Button>
            </div>
            {actor && (
              <Button pressed={include} onClick={() => setInclude(!include)}>
                Placement · {[actor, ...attachments].join(", ")}
              </Button>
            )}
            <label {...stylex.props(styles.copy)}>
              Sprite set
              <TextInput label="Sprite set" value={name} onChange={setName} />
            </label>
            {problem && (
              <span role="alert" {...stylex.props(styles.error)}>
                {problem}
              </span>
            )}
            {preview?.stale && <span role="status">Previous generation · source changed</span>}
            {publication?.kind === "published" && publication.digest === preview?.previous && (
              <span role="status" {...stylex.props(styles.copy)}>
                {publication.path}
              </span>
            )}
            <Button
              disabled={!preview || publishing || view !== "sprite"}
              onClick={() => void publish()}
            >
              {publishing
                ? "Publishing…"
                : job.kind === "pending"
                  ? "Sampling…"
                  : "Publish " + count * headings.length + " frames"}
            </Button>
            {sockets.length > 0 && (
              <>
                <Button
                  disabled={contacts.length >= 16}
                  onClick={() => {
                    update([
                      ...contacts,
                      { socket: sockets[0]!, support: "floor", from: sample, to: sample },
                    ]);
                    setDetail(contacts.length);
                  }}
                >
                  Add plant
                </Button>
                {contacts.length > 0 && (
                  <div {...stylex.props(styles.strip)}>
                    <Button pressed={straight} onClick={() => setStraight(!straight)}>
                      Steady +X
                    </Button>
                    <Scalar label="Travel (m)" value={travel} change={setTravel} />
                  </div>
                )}
                {contacts.map((plant, i) => {
                  const row = preview?.contacts[i];
                  const edit = (patch: Partial<Contact>) =>
                    update(contacts.map((p, j) => (j === i ? { ...p, ...patch } : p)));
                  return (
                    <div key={i} {...stylex.props(styles.plant)}>
                      <div {...stylex.props(styles.strip)}>
                        <Choice
                          label="Socket"
                          value={plant.socket}
                          options={sockets}
                          change={(socket) => edit({ socket })}
                        />
                        <Button onClick={() => update(contacts.filter((_, j) => j !== i))}>
                          Remove
                        </Button>
                      </div>
                      <label {...stylex.props(styles.copy)}>
                        Support
                        <TextInput
                          label="Support"
                          value={plant.support}
                          onChange={(support) => edit({ support })}
                        />
                      </label>
                      <div {...stylex.props(styles.strip)}>
                        <Scalar
                          label="From"
                          max={count - 1}
                          step={1}
                          value={plant.from}
                          change={(n) => edit({ from: Math.round(n) })}
                        />
                        <Scalar
                          label="To"
                          max={count - 1}
                          step={1}
                          value={plant.to}
                          change={(n) => edit({ to: Math.round(n) })}
                        />
                      </div>
                      {row && (
                        <>
                          <Button onClick={() => selectPeak(i)}>
                            Peak {row.peak.tangential.value.toFixed(3)} m · sample{" "}
                            {row.peak.tangential.sample}
                          </Button>
                          <span {...stylex.props(styles.copy)}>
                            Height {row.peak.height.value.toFixed(3)} m ·{" "}
                            {row.peak.projected.value.toFixed(2)} px
                            <br />
                            {row.suggestion
                              ? "Suggested travel " + row.suggestion.travel.toFixed(3) + " m"
                              : "Travel unavailable · " + row.reason}
                          </span>
                          <details
                            onToggle={(event) => {
                              if (event.currentTarget.open && detail !== i) {
                                setDetail(i);
                                setOffset(0);
                              }
                            }}
                          >
                            <summary>Samples</summary>
                            {row.samples?.map((s) => (
                              <div key={s.sample} {...stylex.props(styles.copy)}>
                                {s.sample} · {s.tangential.toFixed(3)} m · {s.projected.toFixed(2)}{" "}
                                px
                              </div>
                            ))}
                            {detail === i && (offset > 0 || row.next !== undefined) && (
                              <div {...stylex.props(styles.strip)}>
                                <Button
                                  disabled={offset === 0}
                                  onClick={() => setOffset(offset - 32)}
                                >
                                  Earlier
                                </Button>
                                <Button
                                  disabled={row.next === undefined}
                                  onClick={() => setOffset(row.next!)}
                                >
                                  Later
                                </Button>
                              </div>
                            )}
                          </details>
                        </>
                      )}
                    </div>
                  );
                })}
              </>
            )}
          </>
        )}
      </>
    ),
  };
}
