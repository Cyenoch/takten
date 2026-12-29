import * as stylex from "@stylexjs/stylex";
import { useMemo, useState } from "react";
import {
  LightClusters,
  lightingCandidates,
  lightingTile,
  spatialLightId,
  type RenderFrameDiagnostic,
  type SpatialLightId,
  type SpatialLightingDiagnostic,
  type SpatialLightingPixel,
  type SpatialLightingRequest,
} from "@takten/render";

import { t } from "../../client/api";
import { AxisField, Button, Choice, Select, dragValue, shared } from "../../ui";
import { color, font, radius, space } from "../../ui/tokens.stylex";
import { formatBytes, formatMs } from "./format";
import { QualityView } from "./qualityView";

const labels = t.performance.frameDebugger.lighting;
const { columns, rows, slices } = LightClusters;
const wide = "@container (min-width: 560px)";
const styles = stylex.create({
  section: { display: "grid", gap: space.m, minWidth: 0, flexShrink: 0 },
  title: { fontWeight: font.strong, marginInlineEnd: space.s },
  row: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: space.l,
    rowGap: space.s,
    minWidth: 0,
  },
  view: { width: "auto", minWidth: 160, maxWidth: "100%" },
  band: { width: "auto", minWidth: 88 },
  body: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr)",
      [wide]: "clamp(200px, 26cqw, 250px) minmax(0, 1fr)",
    },
    alignItems: "start",
    columnGap: space.xl,
    rowGap: space.m,
  },
  column: { minWidth: 0, display: "grid", gap: space.m, alignContent: "start" },
  raster: {
    width: "100%",
    display: "grid",
    gridTemplateColumns: "repeat(16, minmax(0, 1fr))",
    gridTemplateRows: "repeat(9, minmax(0, 1fr))",
    gap: 1,
    aspectRatio: "16 / 9",
    position: "relative",
    cursor: "crosshair",
    overflow: "hidden",
    borderRadius: radius.sm,
    backgroundColor: color.panel,
  },
  tile: (opacity: number) => ({ backgroundColor: color.accent, opacity }),
  cursor: (x: number, y: number) => ({
    position: "absolute",
    left: x + "%",
    top: y + "%",
    transform: "translate(-50%, -50%)",
    width: 9,
    height: 9,
    borderRadius: "50%",
    outline: "2px solid currentColor",
    outlineOffset: -2,
    color: color.ink,
    backgroundColor: color.raised,
    pointerEvents: "none",
  }),
  pixel: {
    display: "grid",
    gridTemplateColumns: "minmax(52px, 1fr) minmax(52px, 1fr) auto",
    gap: space.s,
  },
  field: { minWidth: 0, flex: "1 1 190px" },
  line: { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: space.s, minWidth: 0 },
  value: { fontVariantNumeric: "tabular-nums", userSelect: "text", overflowWrap: "anywhere" },
  warning: { color: color.warning },
  result: {
    display: "grid",
    gap: space.s,
    backgroundColor: color.field,
    padding: space.m,
    borderRadius: radius.control,
  },
  probe: { flexShrink: 1, minWidth: 0, overflowWrap: "anywhere" },
  depth: { borderRadius: radius.sm, display: "block" },
  face: { display: "grid", gap: space.s, justifyItems: "center" },
});

type View = NonNullable<RenderFrameDiagnostic["spatial"]>["views"][number];
type Sample = (pixel: NonNullable<SpatialLightingRequest["pixel"]>) => void;
const sourceId = ({ domain, entity, birth }: SpatialLightId) =>
  domain + "/" + entity + (birth === undefined ? "" : "/" + birth);
const sourceTitle = ({ domain, entity, birth }: SpatialLightId) =>
  labels.domain[domain] +
  " #" +
  entity +
  (birth === undefined ? "" : " · " + labels.birth + " " + birth);
const viewId = (view: View) =>
  [view.world, view.camera, view.seat ?? 0, view.target ?? "canvas"].join("/");
const fixed = (n: number) => Number(n.toFixed(4)).toString();
const rgb = (triple: readonly number[]) => triple.map(fixed).join(" · ");
const time = (value?: number) => (value === undefined ? "—" : formatMs(value) + " ms");

function Value({ label, value }: { label: string; value: string | number }) {
  return (
    <span {...stylex.props(styles.line)}>
      <span {...stylex.props(shared.muted)}>{label}</span>
      <span data-selectable="true" {...stylex.props(styles.value)}>
        {value}
      </span>
    </span>
  );
}

function drawDepth(canvas: HTMLCanvasElement | null, face: readonly number[]) {
  const context = canvas?.getContext("2d");
  if (!canvas || !context) return;
  const image = context.createImageData(canvas.width, canvas.height);
  for (let i = 0; i < face.length; i++) {
    const offset = i * 4;
    image.data[offset] = image.data[offset + 1] = image.data[offset + 2] = face[i]!;
    image.data[offset + 3] = 255;
  }
  context.putImageData(image, 0, 0);
}

function PixelEvidence({ pixel }: { pixel: SpatialLightingPixel }) {
  if (pixel.status === "pending") return <span role="status">{labels.waiting}</span>;
  if (pixel.status === "unavailable")
    return <span {...stylex.props(styles.warning)}>{pixel.reason}</span>;
  const { reference, light } = pixel;
  const owner = reference?.owner;
  const probe = reference?.probe;
  return (
    <div data-lighting-sample="" {...stylex.props(styles.result)}>
      <div {...stylex.props(styles.row)}>
        <strong>
          {labels.pixel} {pixel.x}, {pixel.y}
        </strong>
        {light && <span>{sourceTitle(light)}</span>}
        {pixel.withoutShadow && (
          <Value
            label={labels.visibility}
            value={
              pixel.visibleFraction === undefined ? "—" : fixed(pixel.visibleFraction * 100) + "%"
            }
          />
        )}
      </div>
      <div {...stylex.props(styles.row)}>
        <Value
          label={labels.color + " (" + labels.encoding[pixel.encoding] + ")"}
          value={rgb(pixel.color)}
        />
        {pixel.contribution && <Value label={labels.delta} value={rgb(pixel.contribution)} />}
        {pixel.withoutLight && <Value label={labels.off} value={rgb(pixel.withoutLight)} />}
        {pixel.withoutShadow && <Value label={labels.clear} value={rgb(pixel.withoutShadow)} />}
      </div>
      {reference && (
        <div {...stylex.props(styles.row)}>
          <Value
            label={labels.reference}
            value={labels.material[reference.material] + " · " + fixed(reference.depth) + " m"}
          />
          {owner && (
            <span>
              {labels.domain[owner.world === "game" ? 0 : 1]} #{owner.entity}
            </span>
          )}
          {pixel.region?.slice !== undefined && (
            <Value
              label={labels.inBand}
              value={
                pixel.region.candidates.length +
                " · " +
                labels.depth +
                " " +
                (pixel.region.slice + 1)
              }
            />
          )}
          {reference.range === "outside" && <span>{labels.range}</span>}
          {reference.cone === "outside" && <span>{labels.cone}</span>}
          {reference.facing !== undefined && reference.facing < 0 && <span>{labels.back}</span>}
          {!reference.receiveShadow && (
            <Value label={labels.shadow} value={labels.decision.disabled} />
          )}
          {reference.skyVisibility !== undefined && (
            <Value label={labels.sky} value={fixed(reference.skyVisibility * 100) + "%"} />
          )}
        </div>
      )}
      {probe && (
        <div {...stylex.props(styles.row)}>
          <Value
            label={labels.weights + " #" + probe.entity}
            value={probe.weights.map(fixed).join(" · ")}
          />
          <Value label={labels.irradiance} value={rgb(probe.irradiance)} />
          {probe.skipped && (
            <span {...stylex.props(styles.warning)}>{labels.skipReason[probe.skipped]}</span>
          )}
        </div>
      )}
    </div>
  );
}

function Costs({ report }: { report: SpatialLightingDiagnostic }) {
  const { cost } = report;
  return (
    <div {...stylex.props(styles.row)}>
      <Value label={labels.build} value={time(cost.buildCpuMs)} />
      <Value
        label={labels.upload}
        value={cost.uploadBytes === undefined ? "—" : formatBytes(cost.uploadBytes)}
      />
      {cost.tableBytes !== undefined && (
        <Value label={labels.storage} value={formatBytes(cost.tableBytes)} />
      )}
      {cost.shadowBytes !== undefined && (
        <Value label={labels.memory} value={formatBytes(cost.shadowBytes)} />
      )}
      {cost.shadowDraws !== undefined && <Value label={labels.draws} value={cost.shadowDraws} />}
      {cost.shadowTriangles !== undefined && (
        <Value label={labels.triangles} value={cost.shadowTriangles} />
      )}
      {cost.shadowUploadBytes !== undefined && (
        <Value label={labels.shadowUpload} value={formatBytes(cost.shadowUploadBytes)} />
      )}
      {cost.compositeBytes !== undefined && (
        <Value label={labels.copied} value={formatBytes(cost.compositeBytes)} />
      )}
      {cost.compilations !== undefined && (
        <Value label={labels.viewCompiles} value={cost.compilations} />
      )}
      <Value label={labels.shadowGpu} value={time(cost.shadowGpuMs)} />
      <Value label={labels.composeGpu} value={time(cost.compositeGpuMs)} />
      {report.probes.length > 0 && cost.probeBytes !== undefined && (
        <Value label={labels.probeTable} value={formatBytes(cost.probeBytes)} />
      )}
      {report.probes.length > 0 && cost.probeUploadBytes !== undefined && (
        <Value label={labels.probeUpload} value={formatBytes(cost.probeUploadBytes)} />
      )}
      {report.skippedProbeMaterials !== undefined && (
        <Value label={labels.skipped} value={report.skippedProbeMaterials} />
      )}
      {report.nativeMaterialLightLimit !== undefined && (
        <Value label={labels.cap} value={report.nativeMaterialLightLimit} />
      )}
    </div>
  );
}

function CameraLighting({
  view,
  report,
  sample,
  busy,
}: {
  view: View;
  report: SpatialLightingDiagnostic;
  sample: Sample;
  busy: boolean;
}) {
  const { width, height, lights, shadows, probes, pixel, clusters } = report;
  const [point, setPoint] = useState({
    x: pixel?.x ?? Math.floor(width / 2),
    y: pixel?.y ?? Math.floor(height / 2),
  });
  const x = Math.min(point.x, width - 1);
  const y = Math.min(point.y, height - 1);
  const [slice, setSlice] = useState(-1);
  const [source, setSource] = useState(pixel?.light && sourceId(pixel.light));
  const band = slice >= 0 && clusters ? slice : undefined;
  const tiles = useMemo(() => {
    if (!clusters) return Array<number[]>(columns * rows).fill(lightingCandidates(report, 0, 0));
    return Array.from({ length: columns * rows }, (_, i) =>
      lightingCandidates(report, i % columns, Math.floor(i / columns), band),
    );
  }, [report, band, clusters]);
  const peak = Math.max(1, ...tiles.map((tile) => tile.length));
  const { row, column } = lightingTile(report, x, y);
  const tile = tiles[row * columns + column]!;
  const candidates = new Set(tile);
  const local = lights.filter((l) => l.kind === "point" || l.kind === "spot");
  const admitted = local.filter((l) => l.decision === "admitted");
  const exclusions = new Map<string, number>();
  const items = lights.map((light, index) => {
    const reason = labels.decision[light.decision];
    const global = light.kind !== "point" && light.kind !== "spot";
    const excluded = light.decision !== "admitted";
    if (excluded) exclusions.set(reason, (exclusions.get(reason) ?? 0) + 1);
    const group = excluded
      ? labels.excluded
      : global
        ? labels.globals
        : candidates.has(index)
          ? labels.candidates
          : labels.outside;
    return {
      id: sourceId(light),
      title: [labels.kind[light.kind], light.emitter, sourceTitle(light)]
        .filter(Boolean)
        .join(" · "),
      group,
      hint: group === labels.outside ? labels.outside : reason,
      keywords: [group, reason, light.decision, light.shadow, light.occlusion].join(" "),
    };
  });
  const projected = tile.find((index) => lights[index]?.shadow === "mapped");
  const selected =
    source ?? items[projected ?? tile[0] ?? lights.findIndex((l) => l.decision === "admitted")]?.id;
  const groups = [labels.candidates, labels.globals, labels.outside, labels.excluded];
  items.sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group));
  const item = items.find((item) => item.id === selected);
  const lamp = lights.find((light) => sourceId(light) === selected);
  const temporary = lamp?.domain === 2 && lamp.birth === undefined;
  const shadow = shadows.find((entry) => sourceId(entry) === selected);
  const evidence =
    pixel && pixel.x === x && pixel.y === y && (!pixel.light || selected === sourceId(pixel.light))
      ? pixel
      : undefined;
  const shadowMap = evidence?.status === "measured" ? evidence.shadowMap : undefined;
  const depthOptions = [
    { value: -1, title: labels.allDepths },
    ...Array.from({ length: slices }, (_, value) => ({
      value,
      title: labels.depth + " " + (value + 1),
    })),
  ];
  return (
    <div {...stylex.props(styles.body)}>
      <div {...stylex.props(styles.column)}>
        <button
          type="button"
          aria-label={labels.tile}
          data-lighting-grid=""
          {...stylex.props(styles.raster, shared.focus)}
          onClick={(event) => {
            if (!event.detail) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            setPoint({
              x: Math.max(
                0,
                Math.min(
                  width - 1,
                  Math.floor(((event.clientX - bounds.left) * width) / bounds.width),
                ),
              ),
              y: Math.max(
                0,
                Math.min(
                  height - 1,
                  Math.floor(((event.clientY - bounds.top) * height) / bounds.height),
                ),
              ),
            });
          }}
          onKeyDown={(event) => {
            const step = event.shiftKey ? 10 : 1;
            const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
            const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
            if (!dx && !dy) return;
            event.preventDefault();
            setPoint({
              x: Math.min(width - 1, Math.max(0, x + dx)),
              y: Math.min(height - 1, Math.max(0, y + dy)),
            });
          }}
        >
          {tiles.map((tile, i) => (
            <span
              key={i}
              title={labels.candidates + " " + tile.length}
              {...stylex.props(styles.tile(0.08 + (0.72 * tile.length) / peak))}
            />
          ))}
          <span
            {...stylex.props(styles.cursor(((x + 0.5) * 100) / width, ((y + 0.5) * 100) / height))}
          />
        </button>
        <div {...stylex.props(styles.pixel)}>
          {(["x", "y"] as const).map((axis) => {
            const value = axis === "x" ? x : y;
            const change = (next: number) => setPoint({ x, y, [axis]: next });
            return (
              <AxisField
                key={axis}
                label={labels.pixel + " " + axis.toUpperCase()}
                axis={axis.toUpperCase()}
                value={value}
                min={0}
                max={(axis === "x" ? width : height) - 1}
                step={1}
                integer
                onChange={change}
                onDrag={() => dragValue(value, change)}
              />
            );
          })}
          <Button
            disabled={
              busy || temporary || (!!items.length && !!selected && lamp?.decision !== "admitted")
            }
            onClick={() => {
              setSource(item?.id);
              sample({
                x,
                y,
                camera: view.camera,
                world: view.world,
                target: view.target,
                seat: view.seat,
                light: lamp && spatialLightId(lamp),
                shadowMap:
                  lamp?.shadow === "mapped" && (lamp.kind === "spot" || lamp.kind === "point"),
              });
            }}
          >
            {labels.measure}
          </Button>
        </div>
        {shadowMap && (
          <div {...stylex.props(styles.row)}>
            <span {...stylex.props(shared.muted)}>{labels.preview}</span>
            {shadowMap.faces.map((face, index) => {
              const axis =
                shadowMap.faces.length === 6 ? ["+X", "−X", "+Y", "−Y", "+Z", "−Z"][index] : "";
              return (
                <div key={index} {...stylex.props(styles.face)}>
                  <canvas
                    width={shadowMap.size}
                    height={shadowMap.size}
                    aria-label={labels.maps + " " + axis}
                    ref={(canvas) => drawDepth(canvas, face)}
                    {...stylex.props(styles.depth)}
                  />
                  {axis}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <div {...stylex.props(styles.column)}>
        <div {...stylex.props(styles.row)}>
          <Value label={labels.local} value={admitted.length + "/" + local.length} />
          <Value label={labels.capacity} value={report.lightLimit ?? "—"} />
          <Value
            label={labels.slots}
            value={
              admitted.filter((l) => l.shadow === "mapped").length +
              "/" +
              (report.shadowLimit ?? "—")
            }
          />
          <Value label={labels.candidates} value={tile.length} />
          {clusters ? (
            <Select
              label={labels.depth}
              value={slice}
              items={depthOptions}
              onChange={setSlice}
              style={styles.band}
            />
          ) : (
            <span {...stylex.props(shared.muted)}>
              {report.directReason ? labels[report.directReason] : labels.direct}
            </span>
          )}
        </div>
        {items.length > 0 && (
          <div {...stylex.props(styles.row)}>
            <div {...stylex.props(styles.field)}>
              <Choice
                label={labels.lamp}
                shown={item?.title ?? (selected ? labels.missing : labels.excluded)}
                items={items}
                current={selected}
                empty={labels.noLight}
                onPick={setSource}
              />
            </div>
            {item && <span>{item.hint}</span>}
            {temporary && <span>{labels.temporary}</span>}
            {lamp?.intensity !== undefined && (
              <Value label={labels.intensity} value={fixed(lamp.intensity)} />
            )}
            {lamp && <Value label={labels.tier} value={lamp.priority} />}
            {lamp?.range !== undefined && (
              <Value
                label={labels.radius}
                value={
                  lamp.range === 0 ? labels.projectionState.unbounded : fixed(lamp.range) + " m"
                }
              />
            )}
            {lamp?.shadow && (
              <Value label={labels.shadow} value={labels.projectionState[lamp.shadow]} />
            )}
            {lamp?.occlusion === "required" && <span>{labels.required}</span>}
          </div>
        )}
        {exclusions.size > 0 && (
          <div {...stylex.props(styles.row)}>
            {Array.from(exclusions, ([reason, count]) => (
              <Value key={reason} label={reason} value={count} />
            ))}
          </div>
        )}
        {shadow && (
          <div {...stylex.props(styles.row)}>
            <Value label={labels.maps} value={shadow.faces + " × " + shadow.size + " px"} />
            {shadow.near !== undefined && shadow.far !== undefined && (
              <Value
                label={labels.clip}
                value={fixed(shadow.near) + "–" + fixed(shadow.far) + " m"}
              />
            )}
            <Value
              label={labels.static}
              value={
                labels.status[shadow.static] +
                (shadow.staticCasters === undefined ? "" : " · " + shadow.staticCasters)
              }
            />
            <Value
              label={labels.dynamic}
              value={
                labels.status[shadow.dynamic] +
                (shadow.dynamicCasters === undefined ? "" : " · " + shadow.dynamicCasters)
              }
            />
            {shadow.draws !== undefined && <Value label={labels.mapDraws} value={shadow.draws} />}
            {shadow.composites !== undefined && (
              <Value label={labels.composites} value={shadow.composites} />
            )}
            {shadows.length > 1 && shadow.bytes !== undefined && (
              <span>{formatBytes(shadow.bytes)}</span>
            )}
            {shadow.reason && (
              <span {...stylex.props(styles.value)}>
                {labels.reason[shadow.reason as keyof typeof labels.reason] ?? shadow.reason}
              </span>
            )}
          </div>
        )}
        {evidence && <PixelEvidence pixel={evidence} />}
        {probes.length > 0 && (
          <div {...stylex.props(styles.row)}>
            <span {...stylex.props(shared.muted)}>{labels.probes}</span>
            {probes.map((probe) => (
              <span key={probe.entity} {...stylex.props(styles.probe)}>
                {probe.source && probe.source + " "}#{probe.entity} ·{" "}
                {labels.decision[probe.decision]}{" "}
                {probe.count !== undefined && (probe.validCount ?? "—") + "/" + probe.count}
              </span>
            ))}
          </div>
        )}
        <Costs report={report} />
      </div>
    </div>
  );
}

export function LightingView({
  diagnostic,
  sample,
  busy,
}: {
  diagnostic: RenderFrameDiagnostic;
  sample: Sample;
  busy: boolean;
}) {
  const views = diagnostic.spatial?.views ?? [];
  const [selected, setSelected] = useState<string>();
  if (!views.length) return null;
  const initial =
    views.find((v) => v.lighting?.pixel) ??
    views.find((v) => v.lighting && v.target === undefined) ??
    views.find((v) => v.lighting) ??
    views[0]!;
  const id = selected ?? viewId(initial);
  const view = views.find((v) => viewId(v) === id);
  const items = views.map((v) => ({
    value: viewId(v),
    title: [
      labels.domain[v.world === "game" ? 0 : 1],
      "#" + v.camera,
      labels.seat + " " + (v.seat ?? 0),
      v.target === undefined ? labels.canvas : labels.target + " " + v.target,
    ].join(" · "),
  }));
  return (
    <section
      aria-label={labels.title}
      data-lighting=""
      {...stylex.props(styles.section, shared.small, shared.number)}
    >
      <div {...stylex.props(styles.row)}>
        <span {...stylex.props(styles.title)}>{labels.title}</span>
        <Select
          label={labels.view}
          value={id}
          items={items}
          onChange={setSelected}
          style={styles.view}
        />
        {view?.lighting && (
          <span>
            {view.lighting.width} × {view.lighting.height} ·{" "}
            {labels.projection[view.lighting.projection.kind]}
          </span>
        )}
        {view?.lighting?.exposure !== undefined && (
          <Value label={labels.exposure} value={fixed(view.lighting.exposure)} />
        )}
        {diagnostic.frame !== undefined && <Value label={labels.frame} value={diagnostic.frame} />}
        {diagnostic.deviceGeneration !== undefined && (
          <Value label={labels.device} value={diagnostic.deviceGeneration} />
        )}
        <Value label={labels.links} value={diagnostic.stats.programsCompiled} />
        <Value
          label={labels.frameGpu}
          value={
            diagnostic.gpuUnavailable
              ? labels.gpuUnavailable[diagnostic.gpuUnavailable]
              : time(diagnostic.gpuMs)
          }
        />
        {diagnostic.resources?.estimatedPeakBytes !== undefined && (
          <Value label={labels.peak} value={formatBytes(diagnostic.resources.estimatedPeakBytes)} />
        )}
      </div>
      {view && <QualityView view={view} outputs={diagnostic.spatial?.particleOutputs} />}
      {view?.refreshed && view.lighting ? (
        <CameraLighting
          key={id}
          view={view}
          report={view.lighting}
          sample={(pixel) => {
            setSelected(id);
            sample(pixel);
          }}
          busy={busy}
        />
      ) : !view || !view.refreshed ? (
        <span>{view ? labels.held : labels.noView}</span>
      ) : null}
    </section>
  );
}
