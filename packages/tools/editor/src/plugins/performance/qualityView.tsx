import * as stylex from "@stylexjs/stylex";
import type { RenderFrameDiagnostic, SpatialDecalDiagnostic } from "@takten/render";

import { t } from "../../client/api";
import { shared } from "../../ui";
import { color, space } from "../../ui/tokens.stylex";

type Spatial = NonNullable<RenderFrameDiagnostic["spatial"]>;
const { cameraQuality: labels, lighting } = t.performance.frameDebugger;
const styles = stylex.create({
  row: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    columnGap: space.l,
    rowGap: space.s,
    minWidth: 0,
  },
  item: { minWidth: 0, overflowWrap: "anywhere", userSelect: "text" },
  warning: { color: color.warning },
  summary: { cursor: "pointer" },
});

function Field({ label, value, warning }: { label: string; value: string; warning?: boolean }) {
  return (
    <span data-selectable="true" {...stylex.props(styles.item)}>
      <span {...stylex.props(shared.muted)}>{label} </span>
      <span {...stylex.props(warning && styles.warning)}>{value}</span>
    </span>
  );
}

function Decals({ rows }: { rows: readonly SpatialDecalDiagnostic[] }) {
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const reason = row.status === "normal" ? undefined : row.reason;
    const description = labels[row.status] + (reason ? " · " + labels.reasons[reason] : "");
    const owner = lighting.domain[row.world === "game" ? 0 : 1] + " #" + row.entity;
    const group = groups.get(description);
    if (group) group.push(owner);
    else groups.set(description, [owner]);
  }
  return [...groups].map(([description, owners]) => {
    const title = labels.decals + " · " + description;
    if (owners.length <= 2)
      return <Field key={description} label={title} value={owners.join(", ")} />;
    return (
      <details key={description} {...stylex.props(styles.item)}>
        <summary {...stylex.props(styles.summary)}>
          {title} ({owners.length})
        </summary>
        <span data-selectable="true">{owners.join(", ")}</span>
      </details>
    );
  });
}

const aaName = (mode: string) =>
  mode === "off" ? labels.off : mode === "auto" ? labels.auto : mode.toUpperCase();
function sceneInput(name: string) {
  if (name === "softParticles" || name === "ssr" || name === "volume") return labels[name];
  if (name === "dof") return labels.effects.dof;
  return name;
}

export function QualityView({
  view,
  outputs,
}: {
  view: Spatial["views"][number];
  outputs: Spatial["particleOutputs"];
}) {
  const { quality, surfaces, skippedSceneInputs } = view;
  if (!view.refreshed || (!quality && !surfaces && !skippedSceneInputs?.length)) return null;
  const active = quality?.effects
    .filter((e) => e.status === "applied")
    .map((e) => labels.effects[e.kind]);
  const skipped = quality?.effects
    .filter((e) => e.status === "skipped")
    .map((e) => labels.effects[e.kind] + " · " + labels.reasons[e.reason]);
  const inputs = skippedSceneInputs?.filter(
    (name) => name !== "dof" || !quality?.effects.some((e) => e.kind === "dof"),
  );
  const layers = outputs?.layers;
  return (
    <div data-spatial-quality="" {...stylex.props(styles.row)}>
      {quality && (
        <Field
          label={labels.aa}
          value={[
            quality.requestedAA === quality.aa
              ? aaName(quality.aa)
              : aaName(quality.requestedAA) + " → " + aaName(quality.aa),
            quality.samples + "× " + (quality.hdr ? "HDR" : "LDR"),
          ].join(" · ")}
        />
      )}
      {!!active?.length && <Field label={labels.applied} value={active.join(", ")} />}
      {!!skipped?.length && <Field label={labels.skipped} value={skipped.join(", ")} warning />}
      {!!inputs?.length && (
        <Field label={labels.sceneLimit} value={inputs.map(sceneInput).join(", ")} warning />
      )}
      {!!surfaces?.materials.length && (
        <Field
          label={labels.materials}
          value={surfaces.materials.map((path) => labels.paths[path]).join(", ")}
        />
      )}
      {!!surfaces?.decals.length && <Decals rows={surfaces.decals} />}
      {surfaces && (!!surfaces.particles || !!layers?.length) && (
        <Field label={labels.particles} value={String(surfaces.particles)} />
      )}
      {layers?.map((layer, index) => (
        <Field
          key={index}
          label={
            labels.shared +
            " · " +
            [layer.emitter, layer.kind, labels.layer + " " + layer.layer]
              .filter(Boolean)
              .join(" · ")
          }
          value={
            layer.admitted +
            "/" +
            layer.requested +
            (layer.reason ? " · " + labels.reasons[layer.reason] : "")
          }
          warning={!!layer.reason}
        />
      ))}
    </div>
  );
}
