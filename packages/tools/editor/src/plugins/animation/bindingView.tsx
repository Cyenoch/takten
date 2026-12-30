import { resolveAttachment2D } from "@takten/animation";
import { normalizeSkin, type SkinDoc, type ClipDoc } from "@takten/animation/documents";
import {
  bindingBones,
  bindingPose,
  bindLayer,
  paintWeights,
  remapLayer,
  trackCurve,
  type Binding2D,
} from "@takten/animation/editing";
import { mat2d } from "@takten/math";
import { useId, useMemo, useRef, useState, type PointerEvent } from "react";
import { documentRevision, useEditor, useSession, useImageSize } from "../../client/api";
import { Button, Choice, Select, TextInput } from "../../ui";
import { createRig, updatedRig, fitRig, rigTarget } from "./rig";

const armTemplate = bindLayer(
  {
    texture: "arm.png",
    width: 240,
    height: 96,
    bones: {
      shoulder: { x: 20, y: 48, endX: 120, endY: 48 },
      elbow: { parent: "shoulder", x: 120, y: 48, endX: 220, endY: 48 },
    },
  },
  [0, 0, 100, 0, 120, 0, 140, 0, 240, 0, 240, 96, 140, 96, 120, 96, 100, 96, 0, 96],
);

export const newSkin = { vertices: armTemplate.vertices, triangles: armTemplate.triangles };

type Point = { x: number; y: number };
function basis([a, b, c]: Point[]) {
  return { a: b!.x - a!.x, b: b!.y - a!.y, c: c!.x - a!.x, d: c!.y - a!.y, tx: a!.x, ty: a!.y };
}

export function BindingView({ file }: { file: string }) {
  const raw = useSession((s) => s.data.get(file));
  return raw ? <Workspace key={file} file={file} raw={raw} /> : null;
}

type Tool = "Paint" | "Smooth" | "Outline" | "Hole" | "Bone" | "IK";
type Pose = {
  angle: number;
  tip?: Point;
  spring: boolean;
  clip: string;
  step: number;
};
const rest: Pose = { angle: 0, spring: false, clip: "", step: 0 };
type Candidate = {
  pose: Pose;
  base: object;
  revision: number;
  doc: SkinDoc;
  message: string;
  changed?: readonly string[];
};
const tools: Tool[] = ["Paint", "Smooth", "Outline", "Hole", "Bone", "IK"];
const row = { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } as const;

function Workspace({ file, raw }: { file: string; raw: object }) {
  const host = useEditor();
  const revision = useSession((s) => s.status.revision);
  const data = useSession((s) => s.data);
  const assets = useSession((s) => s.assets);
  const images = useMemo(
    () => assets.filter((path) => /\.(png|webp|jpe?g)$/i.test(path)),
    [assets],
  );
  const base = useMemo(() => normalizeSkin(raw, file), [raw, file]);
  const [candidate, review] = useState<Candidate>();
  const [error, report] = useState("");
  const [tool, choose] = useState<Tool>("Paint");
  const [stroke, setStroke] = useState<Set<string>>(new Set());
  const [strength, weight] = useState(0.65);
  const [radius, brush] = useState(12);
  const [selected, select] = useState("");
  const [pose, setPose] = useState<Pose>(rest);
  const [layerSizes, setLayerSizes] = useState<Record<string, { width: number; height: number }>>(
    {},
  );
  const [rings, draw] = useState<number[][]>([[]]);
  const [layer, pickLayer] = useState("");
  const [name, rename] = useState("");
  const [behind, compare] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const gesture = useRef<{
    base: object;
    revision: number;
    start: Point;
    ids: Set<string>;
    pointer: number;
  } | null>(null);
  const prefix = useId();
  const current =
    candidate?.base === raw && candidate.revision === revision ? candidate : undefined;
  // A remap owns its own controls. Discarding it leaves the original pose available on undo.
  const { angle, tip, spring, clip, step } = current?.pose ?? pose;
  function adjust(change: Partial<Pose>) {
    if (current) review({ ...current, pose: { ...current.pose, ...change } });
    else setPose({ ...pose, ...change });
  }
  const doc = current?.doc ?? base;
  const binding = doc.binding;
  const bones = binding?.bones ?? {};
  const bone = Object.hasOwn(bones, selected) ? selected : (Object.keys(bones)[0] ?? "");
  const active = bones[bone];
  const texture = binding?.texture ?? "";
  const source = layer || base.binding?.texture || "";
  const sourceSize = useImageSize(source);
  const tracing = !current && !!source && (layer !== "" || tool === "Outline" || tool === "Hole");
  const width = tracing ? (sourceSize?.width ?? 240) : (binding?.width ?? 240);
  const height = tracing ? (sourceSize?.height ?? 96) : (binding?.height ?? 96);
  const stepDt = host.view.state.current?.app.stepDt ?? 1 / 60;
  const preview = useMemo(() => {
    if (!doc.binding)
      return { vertices: doc.vertices, frames: {} as ReturnType<typeof bindingPose>["frames"] };
    const source = data.get(clip) as ClipDoc | undefined;
    const curves = new Map(
      Object.keys(doc.binding.bones).map((id) => {
        const path = id + ":Transform2D.rotation";
        return [
          id,
          source?.tracks?.[path]
            ? trackCurve(
                source,
                path,
                { registry: host.registry, events: host.project.animationEvents },
                stepDt,
              )
            : undefined,
        ];
      }),
    );
    return bindingPose(
      doc,
      { [bone]: (angle * Math.PI) / 180 },
      {
        ...(tip && active?.parent ? { target: { tip: bone, ...tip } } : {}),
        ...(spring ? { spring: bone } : {}),
        steps: step,
        stepDt,
        keyed: (name, seconds) => curves.get(name)?.(seconds),
      },
    );
  }, [doc, bone, angle, tip, active, spring, step, stepDt, clip, data, host]);
  const points = preview.vertices;
  const segments = binding
    ? bindingBones(binding).map((b) => {
        const matrix = preview.frames[b.name]!;
        const end = resolveAttachment2D(
          { matrix, sockets: { tip: { x: b.length, y: 0 } } },
          { id: b.name, socket: "tip", order: 0 },
        ).matrix;
        return {
          name: b.name,
          start: { x: matrix.tx, y: matrix.ty },
          end: { x: end.tx, y: end.ty },
        };
      })
    : [];
  const scale = Math.max(width, height) / 320;
  const layerList = Object.entries(binding?.layers ?? {}).sort((a, b) => a[1].order - b[1].order);
  const bounds = fitRig(
    width,
    height,
    tracing ? [] : Object.values(points),
    tracing ? [] : segments.flatMap(({ start, end }) => [start, end]),
    tracing
      ? []
      : layerList.map(([, l]) => ({
          x: l.x,
          y: l.y,
          ...(layerSizes[l.texture] ?? { width: 0, height: 0 }),
        })),
  );
  const art = (front: boolean) =>
    layerList
      .filter(([, l]) => l.order >= 0 === front)
      .map(([id, l]) => (
        <image
          key={id}
          href={host.assetUrl(l.texture)}
          x={l.x}
          y={l.y}
          onLoad={(event) => {
            const { width, height } = event.currentTarget.getBBox();
            setLayerSizes((sizes) => ({ ...sizes, [l.texture]: { width, height } }));
          }}
        />
      ));
  const missing = [
    ...layerList.filter(([, l]) => !images.includes(l.texture)).map(([id]) => id),
    ...(texture && !images.includes(texture) ? [texture] : []),
  ];
  function cancel() {
    gesture.current = null;
    pickLayer("");
    if (tool === "Outline" || tool === "Hole") choose("Paint");
    setStroke(new Set());
    draw([[]]);
    review(undefined);
    report("");
  }
  async function write(document: SkinDoc, output?: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const normalized = normalizeSkin(document, file);
      const sync =
        !output && base.binding && normalized.binding
          ? updatedRig(target, host.registry, skin, base.binding, normalized.binding)
          : undefined;
      if (sync && !current) {
        review({
          base: raw,
          revision,
          pose,
          doc: normalized,
          message: "Review bone and layer changes",
        });
        return;
      }
      const expected = documentRevision(
        host,
        file,
        raw,
        revision,
        "The skin changed. Start the gesture again.",
      );
      const changes = output
        ? [
            {
              name: "document.write",
              input: {
                file: output,
                document: createRig(skin, document.binding!, preview.frames),
              },
            },
          ]
        : [
            { name: "document.write", input: { file, document: normalized } },
            ...(sync ? [{ name: "document.write", input: { file: rigPath, document: sync } }] : []),
          ];
      if (await host.sendAll("document.write", changes, expected)) cancel();
    } catch (e) {
      report(String(e));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function point(e: PointerEvent<SVGSVGElement>) {
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(
      e.currentTarget.getScreenCTM()!.inverse(),
    );
    return { x: Math.round(p.x), y: Math.round(p.y) };
  }
  function mark(p: Point) {
    const drag = gesture.current;
    if (!drag) return;
    for (const [id, v] of Object.entries(points))
      if ((v.x - p.x) ** 2 + (v.y - p.y) ** 2 <= radius * radius) drag.ids.add(id);
    setStroke(new Set(drag.ids));
  }
  function down(e: PointerEvent<SVGSVGElement>) {
    if (busy || e.button !== 0 || gesture.current || (current && tool !== "IK")) return;
    if (tracing && (!sourceSize || (tool !== "Outline" && tool !== "Hole"))) return;
    if (!tracing && !binding) return;
    report("");
    const p = point(e);
    e.currentTarget.focus();
    if (tool === "IK") {
      adjust({ tip: p });
      return;
    }
    if (tool === "Outline" || tool === "Hole") {
      draw([...rings.slice(0, -1), [...rings.at(-1)!, p.x, p.y]]);
      return;
    }
    gesture.current = { base: raw, revision, start: p, ids: new Set(), pointer: e.pointerId };
    e.currentTarget.setPointerCapture(e.pointerId);
    if (tool !== "Bone") mark(p);
  }
  function up(e: PointerEvent<SVGSVGElement>) {
    const drag = gesture.current;
    if (!drag || !binding || drag.pointer !== e.pointerId) return;
    gesture.current = null;
    setStroke(new Set());
    if (drag.base !== raw || drag.revision !== revision) {
      report("Skin changed during stroke");
      return;
    }
    try {
      if (tool === "Bone") {
        const end = point(e);
        const id = name || bone;
        const parent = bones[id]?.parent ?? (!bones[id] && active ? bone : undefined);
        const next = {
          ...bones,
          [id]: { ...drag.start, endX: end.x, endY: end.y, ...(parent ? { parent } : {}) },
        };
        const change = normalizeSkin({ ...doc, binding: { ...binding, bones: next } }, file);
        if (!existing) select(id);
        rename("");
        void write(change);
      } else if (drag.ids.size)
        void write(paintWeights(doc, drag.ids, bone, tool === "Smooth" ? "smooth" : strength));
    } catch (e) {
      report(String(e));
    }
  }
  function replace(rebind: boolean) {
    if (!sourceSize) return;
    try {
      const { width: w, height: h } = sourceSize;
      const sourceBinding = binding ?? armTemplate.binding!;
      const sx = w / sourceBinding.width,
        sy = h / sourceBinding.height;
      const scaled = Object.fromEntries(
        Object.entries(sourceBinding.bones).map(([id, b]) => [
          id,
          { ...b, x: b.x * sx, y: b.y * sy, endX: b.endX * sx, endY: b.endY * sy },
        ]),
      );
      const next: Binding2D = {
        ...sourceBinding,
        bones: scaled,
        texture: source,
        width: w,
        height: h,
      };
      const outline = rings[0]!.length
        ? rings[0]!
        : [
            0,
            0,
            w * 0.4,
            0,
            w / 2,
            0,
            w * 0.6,
            0,
            w,
            0,
            w,
            h,
            w * 0.6,
            h,
            w / 2,
            h,
            w * 0.4,
            h,
            0,
            h,
          ];
      const fresh =
        !rebind && !rings[0]!.length && binding
          ? normalizeSkin(
              {
                ...base,
                binding: next,
                vertices: Object.fromEntries(
                  Object.entries(base.vertices).map(([id, v]) => [
                    id,
                    { ...v, x: v.x * sx, y: v.y * sy },
                  ]),
                ),
              },
              file,
            )
          : bindLayer(next, outline, rings.slice(1));
      const result = remapLayer(base, fresh);
      const dropped = Object.entries(next.layers ?? {})
        .filter(([, l]) => !images.includes(l.texture))
        .map(([id]) => id);
      review({
        pose,
        base: raw,
        revision,
        doc: rebind ? fresh : result.doc,
        changed: result.changed,
        message: [
          rebind ? "Reset all weights" : "Keep matching weights",
          "Removed vertices " + (result.removed.join(", ") || "none"),
          "Remapped " + (result.changed.join(", ") || "none"),
          "Missing parts " + ([...result.missing, ...dropped].join(", ") || "none"),
        ].join(" · "),
      });
    } catch (e) {
      report(String(e));
    }
  }
  const skin = host.assetPathOf(file)!;
  const documents = useSession((s) => s.documents);
  const target = useMemo(() => rigTarget(documents, skin), [documents, skin]);
  const { file: rigPath, existing } = target;
  const style = { width: "100%", minWidth: 0 };
  return (
    <div
      style={{
        display: "flex",
        height: "100%",
        minHeight: 0,
        overflow: "auto",
        flexWrap: "wrap",
        alignContent: "stretch",
        gap: 10,
        padding: 10,
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") cancel();
      }}
    >
      <svg
        style={{
          flex: "3 1 280px",
          minHeight: 220,
          maxHeight: "100%",
          background: "rgba(120,130,145,.08)",
          touchAction: "none",
          cursor: "crosshair",
        }}
        viewBox={[bounds.x, bounds.y, bounds.width, bounds.height].join(" ")}
        role="img"
        aria-label="Skin pose"
        tabIndex={0}
        onPointerDown={down}
        onPointerMove={(e) => {
          if (gesture.current?.pointer === e.pointerId && (tool === "Paint" || tool === "Smooth"))
            mark(point(e));
        }}
        onLostPointerCapture={() => {
          if (gesture.current) cancel();
        }}
        onPointerUp={up}
        onPointerCancel={cancel}
      >
        {tracing ? (
          sourceSize && <image href={host.assetUrl(source)} width={width} height={height} />
        ) : (
          <>
            {art(false)}
            {behind && texture && (
              <image href={host.assetUrl(texture)} width={width} height={height} opacity={0.4} />
            )}
            {Object.entries(doc.triangles).map(([id, tri]) => {
              const ids = tri.split(" ");
              const dest = ids.map((key) => points[key]!);
              const src = ids.map((key) => ({
                x: doc.vertices[key]!.u * width,
                y: doc.vertices[key]!.v * height,
              }));
              const local = basis(src);
              if (mat2d.isFlat(local)) return null;
              const m = mat2d.multiply(mat2d.identity(), basis(dest), mat2d.invert(local, local));
              const corners = dest.map((p) => p.x + "," + p.y).join(" ");
              return (
                <g key={id}>
                  <clipPath id={prefix + id}>
                    <polygon points={corners} />
                  </clipPath>
                  {texture && images.includes(texture) && (
                    <g clipPath={"url(#" + prefix + id + ")"}>
                      <image
                        href={host.assetUrl(texture)}
                        width={width}
                        height={height}
                        transform={`matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.tx} ${m.ty})`}
                      />
                    </g>
                  )}
                  <polygon
                    points={corners}
                    stroke="currentColor"
                    strokeOpacity=".38"
                    fill="none"
                    strokeWidth={scale}
                  />
                </g>
              );
            })}
            {art(true)}
            {Object.entries(points).map(([id, v]) => (
              <circle
                key={id}
                cx={v.x}
                cy={v.y}
                r={4 * scale}
                stroke="currentColor"
                strokeWidth={scale}
                fill={
                  stroke.has(id)
                    ? "#ffb96c"
                    : current?.changed?.includes(id)
                      ? "#ff8075"
                      : "#46c6db"
                }
                fillOpacity={stroke.has(id) ? 1 : (doc.vertices[id]!.bones[bone] ?? 0)}
              >
                <title>{id + " · " + JSON.stringify(doc.vertices[id]!.bones)}</title>
              </circle>
            ))}
            {segments.map(({ name, start, end }) => (
              <g key={name} stroke={name === bone ? "#ffb96c" : "#63cdd6"} strokeWidth={3 * scale}>
                <line x1={start.x} y1={start.y} x2={end.x} y2={end.y} />
                <circle cx={start.x} cy={start.y} r={4 * scale} fill="#252a30" />
              </g>
            ))}
          </>
        )}
        {tracing &&
          rings.map((ring, i) => (
            <polyline
              key={i}
              points={ring.join(" ")}
              fill="none"
              stroke="#f4aa5c"
              strokeWidth={2 * scale}
            />
          ))}
      </svg>
      <div
        style={{
          flex: "1 1 205px",
          maxWidth: 320,
          display: "flex",
          flexDirection: "column",
          gap: 10,
          minWidth: 180,
          overflowY: "auto",
        }}
      >
        {error && <div role="alert">{error}</div>}
        {missing.length > 0 && <div role="status">Missing art · {missing.join(", ")}</div>}
        {current ? (
          <>
            <div>{current.message}</div>
            {existing && <div>Check changes to {rigPath} before applying.</div>}
            <div style={row}>
              <Button onClick={() => void write(doc)}>Apply</Button>
              <Button onClick={cancel}>Cancel</Button>
            </div>
          </>
        ) : (
          <fieldset
            disabled={busy}
            style={{ display: "grid", gap: 8, minWidth: 0, border: 0, padding: 0 }}
          >
            <Choice
              label="Layer"
              shown={layer || texture || "Choose art"}
              isPath
              items={images.map((path) => ({
                id: path,
                title: path.split("/").at(-1)!,
                hint: path,
                picture: host.assetUrl(path),
              }))}
              empty="No matching textures"
              onPick={(path) => {
                pickLayer(path);
                draw([[]]);
                choose("Outline");
              }}
            />
            <div style={row}>
              <Button disabled={!binding || !sourceSize} onClick={() => replace(false)}>
                Remap
              </Button>
              <Button disabled={!sourceSize} onClick={() => replace(true)}>
                Bind
              </Button>
            </div>
            <label>
              <input type="checkbox" checked={behind} onChange={(e) => compare(e.target.checked)} />{" "}
              Show source
            </label>
            {binding && (
              <>
                <TextInput
                  label="Part name"
                  value={name}
                  placeholder="New part name"
                  onChange={rename}
                />
                <Button
                  disabled={!name || !layer}
                  onClick={() =>
                    void write({
                      ...doc,
                      binding: {
                        ...binding,
                        layers: {
                          ...binding.layers,
                          [name]: { texture: layer, x: 0, y: 0, order: 1 },
                        },
                      },
                    })
                  }
                >
                  Add art layer
                </Button>
                {layerList.map(([id, l]) => (
                  <div key={id} style={row}>
                    {id}
                    {(["x", "y", "order"] as const).map((field) => (
                      <label key={field}>
                        {field}
                        <input
                          key={l[field]}
                          style={{ width: 50 }}
                          type="number"
                          defaultValue={l[field]}
                          onBlur={(e) =>
                            void write({
                              ...doc,
                              binding: {
                                ...binding,
                                layers: {
                                  ...binding.layers,
                                  [id]: { ...l, [field]: e.target.valueAsNumber },
                                },
                              },
                            })
                          }
                        />
                      </label>
                    ))}
                    <Button
                      onClick={() => {
                        const layers = { ...binding.layers };
                        delete layers[id];
                        review({
                          pose,
                          base: raw,
                          revision,
                          doc: { ...doc, binding: { ...binding, layers } },
                          message: "Remove layer " + id,
                        });
                      }}
                    >
                      Remove
                    </Button>
                  </div>
                ))}
                <Select
                  label="Bone"
                  value={bone}
                  items={Object.keys(bones).map((value) => ({ value, title: value }))}
                  onChange={(value) => {
                    select(value);
                    adjust({ tip: undefined });
                  }}
                />
                <Button
                  disabled={
                    Object.keys(bones).length === 1 ||
                    Object.values(bones).some((b) => b.parent === bone)
                  }
                  onClick={() => {
                    const remaining = { ...bones },
                      locks = { ...binding.locks };
                    delete remaining[bone];
                    delete locks[bone];
                    const next = { ...binding, bones: remaining, locks };
                    try {
                      const result = remapLayer(doc, { ...doc, binding: next });
                      review({
                        pose,
                        base: raw,
                        revision,
                        doc: result.doc,
                        message:
                          "Remove " + bone + " · Review vertices " + result.changed.join(", "),
                        changed: result.changed,
                      });
                    } catch (error) {
                      report(String(error));
                    }
                  }}
                >
                  Remove bone
                </Button>
                <label>
                  <input
                    type="checkbox"
                    checked={!!binding.locks?.[bone]}
                    onChange={(e) => {
                      const locks = { ...binding.locks };
                      if (e.target.checked) locks[bone] = true;
                      else delete locks[bone];
                      void write({ ...doc, binding: { ...binding, locks } });
                    }}
                  />{" "}
                  Lock weight
                </label>
                <div style={row}>
                  {tools.map((id) => (
                    <Button
                      key={id}
                      pressed={tool === id}
                      disabled={id === "IK" && !active?.parent}
                      onClick={() => {
                        choose(id);
                        if (id === "Hole") draw([...rings, []]);
                        else if (id === "Outline") draw([[]]);
                        else {
                          draw([[]]);
                          pickLayer("");
                        }
                      }}
                    >
                      {id}
                    </Button>
                  ))}
                </div>
                <label>
                  Weight · {strength}
                  <input
                    style={style}
                    type="range"
                    min="0"
                    max="1"
                    step=".01"
                    value={strength}
                    onChange={(e) => weight(e.target.valueAsNumber)}
                  />
                </label>
                <label>
                  Brush · {radius}px
                  <input
                    style={style}
                    type="range"
                    min="1"
                    max={width / 2}
                    value={radius}
                    onChange={(e) => brush(e.target.valueAsNumber)}
                  />
                </label>
                <Button onClick={cancel}>Cancel gesture</Button>
              </>
            )}
          </fieldset>
        )}
        <label>
          Bend · {angle}°
          <input
            style={style}
            type="range"
            min="-160"
            max="160"
            value={angle}
            onChange={(e) => {
              adjust({ tip: undefined, angle: e.target.valueAsNumber });
            }}
          />
        </label>
        <Choice
          label="Preview clip"
          shown={clip || "Manual pose"}
          isPath
          items={[
            { id: "", title: "Manual pose" },
            ...[...data.keys()]
              .filter((id) => id.endsWith(".clip.json"))
              .map((id) => ({ id, title: id })),
          ]}
          empty="No matching clips"
          onPick={(clip) => adjust({ clip })}
        />
        <label>
          <input
            type="checkbox"
            checked={spring}
            onChange={(e) => adjust({ spring: e.target.checked })}
          />{" "}
          Spring
        </label>
        <label>
          Step · {step}
          <input
            style={style}
            type="range"
            min="0"
            max="240"
            value={step}
            onChange={(e) => adjust({ step: e.target.valueAsNumber })}
          />
        </label>
        <Button
          onClick={() => {
            adjust({ ...rest, tip: undefined });
          }}
        >
          Rest pose
        </Button>
        {binding && !tracing && !current && !existing && (
          <Button disabled={!!missing.length} onClick={() => void write(doc, rigPath)}>
            Create rig prefab
          </Button>
        )}
      </div>
    </div>
  );
}
