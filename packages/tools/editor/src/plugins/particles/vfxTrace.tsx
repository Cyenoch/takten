import * as stylex from "@stylexjs/stylex";
import type { VfxDoc, VfxTrace } from "@takten/animation/vfx";
import { effectLimits, screenRay3D } from "@takten/render";
import type { RefObject } from "react";
import { useStore } from "../../client/api";
import { vfx as words } from "../../client/messages/vfx";
import { Button, Select } from "../../ui";
import { color, size, space } from "../../ui/tokens.stylex";
import type { VfxRequest } from "../../vfxInspection";
import { defaultFraming } from "../../vfxFraming";
import { NumberEdit } from "./vfxInspector";
import type { Stage, Transport } from "./vfxPreview";
import { frameCoverage, type VfxCamera } from "./vfxRenderer";

const styles = stylex.create({
  panel: {
    width: "100%",
    maxHeight: "55vh",
    boxSizing: "border-box",
    padding: space.m,
    display: "grid",
    gridTemplateColumns: "minmax(0,1fr)",
    gap: space.s,
    overflow: "auto",
    overflowWrap: "anywhere",
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
    userSelect: "text",
  },
  row: { display: "flex", gap: space.xs, flexWrap: "wrap", alignItems: "center" },
  counters: { lineHeight: 1.55, color: color.muted },
  comparison: { maxHeight: "9.3em", overflowY: "auto" },
  path: { maxHeight: 120, overflow: "auto" },
});

export function framing(stage: Stage | undefined): VfxCamera | undefined {
  if (!stage?.orbit) return;
  if ("orthographicHeight" in stage.framing) return stage.framing;
  return {
    position: stage.camera.position.toArray(),
    target: stage.orbit.target.toArray(),
    fov: stage.camera.fov,
  };
}

export function FramingFields({
  value,
  onChange,
}: {
  value: typeof defaultFraming;
  onChange(value: typeof defaultFraming): void;
}) {
  return (
    <>
      <NumberEdit
        label={words.orthoHeight}
        min={0.001}
        value={value.height}
        onChange={(height) => onChange({ ...value, height })}
      />
      <NumberEdit
        label={words.names.pitch}
        min={-Math.PI / 2 + 1e-6}
        max={Math.PI / 2 - 1e-6}
        unit="rad"
        value={value.pitch}
        onChange={(pitch) => onChange({ ...value, pitch })}
      />
    </>
  );
}

export function recordHit(stage: Stage, clock: Transport, u: number, v: number) {
  const { sample, trace, displayed: time, status } = clock.state;
  const view = stage.render.displayedViews[0];
  if (view?.kind !== "3d" || !sample || time === null || status.kind !== "ready") return;
  const ray = screenRay3D(view, u * view.viewport.width, v * view.viewport.height);
  const hit = ray && stage.subject?.hit?.(sample, ray.origin, ray.direction);
  if (!hit) return;
  const events = trace.events ?? [];
  if (events.length >= 128) return;
  const event = {
    ...hit,
    time,
    key: "preview",
    step: Math.floor(time * 60),
    occurrence: events.length,
  };
  clock.set({
    time,
    playing: false,
    trace: { ...trace, events: [...events, event].sort((a, b) => a.time - b.time) },
  });
}

function vector(p: { x: number; y: number; z: number }) {
  return [p.x, p.y, p.z].map((n) => n.toFixed(2)).join(" ");
}

function Anchor({ clock }: { clock: Transport }) {
  const { sample, displayed, trace } = useStore(clock, (s) => s);
  if (!sample || displayed === null) return null;
  const time = displayed;
  const { m03, m13, m23, m02, m22 } = sample.anchor;
  const values = [m03, m13, m23, Math.atan2(m02, m22)] as const;
  function edit(index: number, value: number) {
    const anchors = (trace.anchors ?? []).filter((key) => key.time !== time);
    if (!anchors.length && time) anchors.push({ time: 0, position: [0, 0, 0] });
    if (anchors.length >= 128) return;
    const updated: [number, number, number, number] = [...values];
    updated[index] = value;
    const [x, y, z, yaw] = updated;
    const key: NonNullable<VfxTrace["anchors"]>[number] = {
      time,
      position: [x, y, z],
      rotation: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
    };
    clock.set({
      time,
      playing: false,
      trace: { ...trace, anchors: [...anchors, key].sort((a, b) => a.time - b.time) },
    });
  }
  return (
    <details>
      <summary>
        {words.anchor} · {trace.anchors?.length ?? 0}
      </summary>
      {values.map((value, i) => (
        <NumberEdit
          key={i}
          label={["X", "Y", "Z", words.yaw][i]!}
          value={value}
          onChange={(n) => edit(i, n)}
          unit={i === 3 ? "rad" : ""}
        />
      ))}
      {trace.anchors?.length === 128 && words.traceLimit}
    </details>
  );
}

function Particle({
  clock,
  doc,
  layer,
}: {
  clock: Transport;
  doc: VfxDoc;
  layer: string | undefined;
}) {
  const { particle, selected, path, costs } = useStore(clock, (s) => s);
  const source = doc.layers.find((item) => item.id === layer);
  if (!particle && (!source || !("program" in source.source))) return null;
  const active = particle?.layer === layer && particle;
  const compute = costs.find((cost) => cost.id === particle?.layer)?.execution === "compute";
  return (
    <>
      {source && "program" in source.source && (
        <Button
          pressed={!!active}
          look="quiet"
          onClick={() =>
            clock.set({
              particle: active ? undefined : { layer: source.id, copy: 0, cycle: 0, id: 0 },
              playing: false,
            })
          }
        >
          {words.track} · {source.id}
        </Button>
      )}
      {particle && (
        <>
          {!active && (
            <Button look="quiet" pressed onClick={() => clock.set({ particle: undefined })}>
              {words.track} · {particle.layer}
            </Button>
          )}
          {(["id", "copy", "cycle"] as const).map((key) => (
            <NumberEdit
              key={key}
              min={0}
              integer
              max={
                key === "copy"
                  ? (doc.layers.find((item) => item.id === particle.layer)?.placement?.count ?? 1) -
                    1
                  : Number.MAX_SAFE_INTEGER
              }
              label={{ id: words.birth, copy: words.copyIndex, cycle: words.cycle }[key]}
              value={particle[key]}
              onChange={(value) =>
                clock.set({ playing: false, particle: { ...particle, [key]: value } })
              }
            />
          ))}
          {compute ? (
            words.noReadback
          ) : selected ? (
            <div {...stylex.props(styles.counters)}>
              {words.age} {selected.age.toFixed(3)} s<br />
              {words.position} {vector(selected.position)}
              <br />
              {words.velocity} {vector(selected.velocity)}
              {Object.entries(selected.attributes).map(([key, value]) => (
                <div key={key}>
                  {key} {typeof value === "number" ? value.toFixed(3) : vector(value)}
                </div>
              ))}
            </div>
          ) : path.length ? (
            words.expired
          ) : (
            words.absent
          )}
          {path.length > 0 && (
            <details>
              <summary>
                {words.trajectory} · {path.length}
              </summary>
              <div {...stylex.props(styles.path)}>
                {path.map((point) => (
                  <div key={point.time}>
                    {point.time.toFixed(3)} s · {vector(point.position)}
                  </div>
                ))}
              </div>
            </details>
          )}
        </>
      )}
    </>
  );
}

interface Props {
  comparison?: { live: boolean; select(live: boolean): void } | undefined;
  stage: Stage | undefined;
  clock: Transport;
  file: string;
  doc: VfxDoc;
  layer: string | undefined;
  surface: RefObject<HTMLCanvasElement | null>;
}
export function TracePanel({ stage, clock, file, doc, layer, surface, comparison }: Props) {
  const {
    displayed,
    orthographic,
    trace,
    target,
    evidence,
    sample,
    contributions: reported,
    status,
    solo,
    muted,
    costs,
    seed,
    quality,
    particle,
  } = useStore(clock, (s) => s);
  const { subject } = stage ?? {};
  const contributions = subject?.contributions ?? [];
  const ready = status.kind === "ready" && displayed !== null && !!stage;
  const stats = evidence?.stats;
  const view = evidence?.spatial?.views[0] ?? evidence?.planar?.views[0];
  const limits = effectLimits[quality];
  const cost = costs.find((c) => c.id === layer);
  const full = trace.events?.length === 128;
  const canvas = surface.current;
  const limited = !!canvas && (canvas.width > 2048 || canvas.height > 2048);
  const layers = [...doc.layers.map((item) => item.id), ...contributions].filter((id) =>
    solo ? id === solo : !muted.has(id),
  );
  const omitted =
    ready && sample
      ? frameCoverage(layers, sample, stage.render.backend, subject, reported).omitted
      : {};
  function save(png: boolean) {
    if (!canvas || !ready || limited) return;
    const { width, height } = canvas;
    const camera = framing(stage);
    const request: VfxRequest = {
      file,
      width,
      height,
      seed,
      quality,
      trace: clock.recordedTrace(),
      times: [displayed],
      target,
      layers,
      rendered: true,
      ...(camera && { camera }),
      ...(particle && { particle }),
    };
    const link = document.createElement("a");
    link.download =
      (file.split("/").at(-1) ?? "vfx") + "-" + displayed.toFixed(3) + (png ? ".png" : ".json");
    link.href = png
      ? canvas.toDataURL("image/png")
      : "data:application/json;charset=utf-8," +
        encodeURIComponent(JSON.stringify(request, null, 2));
    link.click();
  }
  return (
    <section aria-label={words.inspect} {...stylex.props(styles.panel)}>
      <div {...stylex.props(styles.row)}>
        <Button look="quiet" onClick={() => clock.set({ time: 0, playing: true })}>
          {words.replayTrace}
        </Button>
        <Button look="quiet" onClick={() => clock.set({ trace: {}, playing: false })}>
          {words.clearTrace}
        </Button>
        {subject?.hit && (
          <Button
            look="quiet"
            disabled={!ready || full}
            onClick={() => stage && recordHit(stage, clock, 0.5, 0.5)}
          >
            {full ? words.traceLimit : words.hit}
          </Button>
        )}
      </div>
      {!comparison && contributions.length > 0 && (
        <div {...stylex.props(styles.row)}>
          <Button
            pressed={!solo}
            look="quiet"
            onClick={() => clock.set({ solo: null, muted: new Set() })}
          >
            {words.allOutputs}
          </Button>
          {contributions.map((id) => (
            <Button
              key={id}
              look="quiet"
              pressed={solo === id}
              onClick={() => clock.set({ solo: solo === id ? null : id })}
            >
              {id}
            </Button>
          ))}
        </div>
      )}
      {comparison && (
        <div {...stylex.props(styles.row)}>
          <Button look="quiet" pressed={!comparison.live} onClick={() => comparison.select(false)}>
            {words.bakedLayer}
          </Button>
          <Button look="quiet" pressed={comparison.live} onClick={() => comparison.select(true)}>
            {words.liveSource}
          </Button>
        </div>
      )}
      {doc.space === "spatial" && <Anchor clock={clock} />}
      {doc.space === "spatial" && (
        <>
          <Select
            label={words.projection}
            value={orthographic ? "orthographic" : "perspective"}
            items={[
              { value: "perspective", title: words.perspective },
              { value: "orthographic", title: words.orthographic },
            ]}
            onChange={(value) =>
              clock.set({
                orthographic: value === "orthographic" ? defaultFraming : undefined,
                playing: false,
              })
            }
          />
          {orthographic && (
            <FramingFields
              value={orthographic}
              onChange={(orthographic) => clock.set({ orthographic, playing: false })}
            />
          )}
        </>
      )}
      <Select
        label={words.profileTarget}
        value={target}
        items={[
          { value: "webgl2", title: "WebGL2" },
          { value: "webgpu", title: "WebGPU" },
        ]}
        onChange={(target) => clock.set({ target, playing: false })}
      />
      <div {...stylex.props(styles.row)}>
        <Button look="quiet" disabled={!ready || limited} onClick={() => save(true)}>
          {words.capture}
        </Button>
        <Button look="quiet" disabled={!ready || limited} onClick={() => save(false)}>
          {words.request}
        </Button>
        {limited && "≤ 2048 × 2048"}
      </div>
      <Particle clock={clock} layer={layer} doc={doc} />
      <div {...stylex.props(styles.counters, comparison && styles.comparison)}>
        {Object.entries(omitted).map(([id, reason]) => (
          <div key={id}>
            {id} · {reason}
          </div>
        ))}
        {sample?.events.map((event) => (
          <div key={event.occurrence}>
            {event.name} · {event.age.toFixed(3)} s ·{" "}
            {Array.isArray(event.values.direction) &&
              event.values.direction.map((n) => n.toFixed(2)).join(" ")}
          </div>
        ))}
        {Object.entries(sample?.uniforms ?? {}).map(([name, value]) => (
          <div key={name}>
            {name} {value.toFixed(3)}
          </div>
        ))}
        {cost && (
          <>
            <div>
              {cost.id} · {cost.execution} {words.admitted} {cost.admitted} / {cost.requested}
            </div>
            <div>
              {words.particles} {cost.particles} · {words.triangles}{" "}
              {cost.triangles ?? words.unavailable}
            </div>
            <div>
              {words.dropped} {cost.dropped} {cost.reason}
            </div>
            {cost.workPerTick !== undefined && (
              <div>
                {words.estimate} {cost.workPerTick} / {limits.workPerTick}
              </div>
            )}
            {cost.queries !== undefined && (
              <div>
                {words.queries} {cost.queries}
              </div>
            )}
            {cost.revisionBytes !== undefined && (
              <div>
                {words.revisions} {cost.revisionBytes} B
              </div>
            )}
            {evidence?.spatial?.views.map(({ camera, particleRuns, surfaces }, index) => {
              const runs = particleRuns?.filter((run) => run.emitter === cost.id) ?? [];
              const draws =
                surfaces?.particleDraws?.filter((draw) => draw.emitters.includes(cost.id)) ?? [];
              if (!runs.length && !draws.length) return null;
              return (
                <div key={index}>
                  {camera} · {words.draws} {draws.length} · {words.triangles}{" "}
                  {draws.reduce((total, draw) => total + draw.triangles, 0)}
                  {runs.map((run, i) => (
                    <div key={i}>
                      {run.kind} · {words.culled} {run.culled} · {words.dropped} {run.dropped}{" "}
                      {run.reason}
                    </div>
                  ))}
                </div>
              );
            })}
            {cost.allocatedBytes !== undefined && (
              <div>
                {words.program} {(cost.allocatedBytes / 1024).toFixed(1)} /{" "}
                {limits.programBytes / 1024} KiB
              </div>
            )}
            {evidence?.spatial?.particleOutputs?.layers
              .filter((item) => item.emitter === layer)
              .map((item, i) => (
                <div key={i}>
                  {item.kind} {item.admitted} / {item.requested} {item.reason}
                </div>
              ))}
          </>
        )}
        {stats && (
          <>
            <div>
              {words.timing} {evidence.cpuMs.toFixed(2)} ms
            </div>
            <div>
              {words.draws} {stats.draws} · {words.sharedPasses} {stats.passes}
            </div>
            <div>
              {words.frameMemory}{" "}
              {(
                ((evidence.shared?.totalTargetBytes ?? stats.targetBytes) +
                  stats.textureBytes +
                  (evidence.spatial?.textureBytes ?? 0)) /
                1048576
              ).toFixed(2)}{" "}
              MiB
            </div>
            {sample?.estimatedHistoryBytes !== undefined && (
              <div>
                {words.historyBytes} {sample.estimatedHistoryBytes} B
              </div>
            )}
            {evidence.spatial?.views.map(({ camera, captureBytes }, i) =>
              captureBytes ? (
                <div key={i}>
                  {camera} · {words.captureBytes} {captureBytes} B
                </div>
              ) : null,
            )}
            {evidence.spatial?.views[0] && (
              <div>
                {words.triangles} {evidence.spatial.views[0].triangles ?? words.unavailable}
              </div>
            )}
            <div>
              {words.coverage}{" "}
              {view?.estimatedParticleCoveragePx === undefined
                ? words.unavailable
                : Math.round(view.estimatedParticleCoveragePx) + " px"}
            </div>
            <div>
              GPU ·{" "}
              {evidence.gpuMs === null
                ? words.unavailable
                : evidence.gpuMs.toFixed(2) + " ms (" + evidence.shared?.timing.gpu + ")"}
            </div>
            <div>
              {words.overdraw} · {words.unavailable}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
