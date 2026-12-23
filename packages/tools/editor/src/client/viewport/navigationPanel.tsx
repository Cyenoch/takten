import * as stylex from "@stylexjs/stylex";
import { perceptionStats3D } from "@takten/ai/spatial";
import { bakeDocumentMaps3D } from "@takten/build/navigation3d";
import { route3D, type Endpoint3D, type MapRecipe3D } from "@takten/navigation/spatial";
import { project, routeFilter } from "@takten/navigation/spatial/map";
import { useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { AxisField, Button, Select } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { useEditor, useSession, useUi } from "../hooks";
import type { PlayRun } from "../play/run";
import { useStore } from "../store";
import {
  inspectAgent,
  navigationMap,
  showNavigation,
  type NavigationMap,
  type Point,
  type Navigation,
} from "./navigationOverlay";
import type { SpatialView } from "./spatialView";

const styles = stylex.create({
  panel: {
    position: "absolute",
    top: 52,
    width: 312,
    maxHeight: "calc(100% - 104px)",
    overflow: "auto",
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    padding: space.l,
    backgroundColor: color.panel,
    color: color.ink,
    borderRadius: radius.panel,
    boxShadow: color.shadow,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
    overflowWrap: "anywhere",
  },
  align: (left: number, right: number) => ({
    insetInlineStart: left,
    maxWidth: `calc(100% - ${left + right}px)`,
  }),
  live: { top: "20%", maxHeight: "calc(80% - 12px)" },
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    justifyContent: "space-between",
    flexShrink: 0,
  },
  caption: { color: color.muted },
  heading: { fontWeight: font.strong },
  small: { minWidth: 0, flex: "1 1 0" },
  endpoint: {
    display: "grid",
    gap: space.xs,
    alignItems: "center",
    gridTemplateColumns: "4.5em repeat(3,minmax(0,1fr))",
  },
  sign: { textAlign: "end" },
  error: { color: color.error },
});

type Insets = { left: number; right: number };
type Inspector = NonNullable<PlayRun["navigationInspector"]>;
const coords = (point: readonly number[]) =>
  point.map((n) => n.toFixed(2).replace(/^-0\.00$/, "0.00")).join(", ");

function Reading({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div {...stylex.props(styles.row)}>
      <span {...stylex.props(styles.caption)}>{label}</span>
      <span {...stylex.props(styles.sign)}>{children}</span>
    </div>
  );
}

function Floors({
  map,
  floor,
  setFloor,
  nav,
}: {
  map: NavigationMap;
  floor: number;
  setFloor: (value: number) => void;
  nav?: Navigation;
}) {
  const { radius, height, climb, slope } = map.surface.profile;
  return (
    <>
      <div {...stylex.props(styles.row)}>
        <div {...stylex.props(styles.small)}>
          <Select
            label="Navigation floor"
            value={floor}
            items={[
              { value: -1, title: "All floors" },
              ...map.floors.map((value) => ({ value, title: "Floor " + value })),
            ]}
            onChange={setFloor}
          />
        </div>
        <span title="Agent radius and height">
          R {radius} m · H {height} m
        </span>
      </div>
      <Reading label="Climb / slope">
        {climb} m · {slope}°
      </Reading>
      {map.links
        .filter((link) => floor === -1 || link.start.floor === floor || link.end.floor === floor)
        .map((link) => (
          <Reading key={link.name} label={link.name}>
            {link.action} · {link.start.floor} → {link.end.floor}
            {nav && (nav.isLinkOpen(link.name) ? " · open" : " · closed")}
          </Reading>
        ))}
    </>
  );
}

export function NavigationPreview({
  spatial,
  maps,
  left,
  right,
}: Insets & { spatial: SpatialView; maps: MapRecipe3D[] }) {
  const editor = useEditor();
  const documents = useSession((s) => s.documents);
  const registry = editor.registry;
  const revision = useSession((s) => s.status.revision);
  const names = maps.map((m) => m.name ?? m.scene);
  const [selected, setName] = useState(names[0]!);
  const recipe = maps[names.indexOf(selected)] ?? maps[0]!;
  const name = recipe.name ?? recipe.scene;
  const result = useMemo(() => {
    try {
      const asset = bakeDocumentMaps3D([recipe], documents, registry)[name]!;
      return { map: navigationMap(asset), digest: asset.digest };
    } catch (error) {
      return { error: String(error) };
    }
  }, [registry, documents, name, recipe]);
  return (
    <section
      aria-label="Navigation preview"
      {...stylex.props(styles.panel, styles.align(left, right))}
    >
      <div {...stylex.props(styles.row)}>
        {names.length > 1 ? (
          <div {...stylex.props(styles.small)}>
            <Select
              label="Navigation map"
              items={names.map((value) => ({ value, title: value }))}
              value={name}
              onChange={setName}
            />
          </div>
        ) : (
          <strong {...stylex.props(styles.heading)}>{name}</strong>
        )}
        <span {...stylex.props(styles.caption)} title={result.digest}>
          Revision {revision}
        </span>
      </div>
      {result.map ? (
        <PathQuery key={result.digest} map={result.map} spatial={spatial} />
      ) : (
        <div role="alert" {...stylex.props(styles.error)}>
          {result.error}
        </div>
      )}
    </section>
  );
}

function Coordinates({
  label,
  point,
  onChange,
}: {
  label: string;
  point: Point;
  onChange: (v: Point) => void;
}) {
  return (
    <div {...stylex.props(styles.endpoint)}>
      <span {...stylex.props(styles.caption)}>{label}</span>
      {point.map((value, i) => {
        const axis = "XYZ"[i]!;
        function change(next: number) {
          const moved: Point = [...point];
          moved[i] = next;
          onChange(moved);
        }
        return (
          <AxisField
            key={axis}
            label={label + " " + axis}
            axis={axis}
            min={-Infinity}
            max={Infinity}
            step={0.05}
            value={value}
            onChange={change}
            onDrag={() => ({ update: change, commit() {}, bail: () => onChange(point) })}
          />
        );
      })}
    </div>
  );
}

function PathQuery({ map, spatial }: { map: NavigationMap; spatial: SpatialView }) {
  const { surface, links } = map;
  const [floor, setFloor] = useState(-1);
  const [from, setFrom] = useState<Point>(() => links[0]?.start.point ?? map.first);
  const [to, setTo] = useState<Point>(() => links[0]?.end.point ?? map.last);
  const { route, trace } = useMemo(() => {
    const { radius, climb, cellHeight } = surface.profile;
    const endpoint = (point: Point): Endpoint3D => ({
      point,
      horizontal: radius,
      vertical: climb + 2 * cellHeight,
    });
    const start = endpoint(from);
    const route = route3D(surface, { from: start, to: endpoint(to), partial: true });
    const origin = project(surface, start, routeFilter(surface, new Set()));
    const trace =
      "path" in route && origin.status === "located"
        ? { origin: origin.point, floor: origin.floor, polygons: route.polygons, path: route.path }
        : undefined;
    return { route, trace };
  }, [surface, from, to]);
  useLayoutEffect(() => {
    const close = showNavigation(spatial.render, map, floor === -1 ? undefined : floor, {
      kind: "query",
      trace,
    });
    spatial.redraw();
    return () => {
      close();
      spatial.redraw();
    };
  }, [spatial, map, floor, trace]);
  return (
    <>
      <Floors map={map} floor={floor} setFloor={setFloor} />
      <Coordinates label="From" point={from} onChange={setFrom} />
      <Coordinates label="To" point={to} onChange={setTo} />
      <div {...stylex.props(styles.row)}>
        <Button
          look="quiet"
          onClick={() => {
            setFrom(to);
            setTo(from);
          }}
        >
          Reverse
        </Button>
        <strong {...stylex.props(styles.heading)}>
          {route.status === "endpoint"
            ? route.end + " · " + route.reason.status
            : route.status === "capacity"
              ? "Capacity · " + route.resource
              : "path" in route
                ? route.status + " · cost " + route.cost.toFixed(2)
                : route.status}
        </strong>
      </div>
      {"path" in route && (
        <Reading label={route.status === "partial" ? "Partial end" : "Reachable"}>
          {coords(route.path.at(-1)!.point)}
        </Reading>
      )}
    </>
  );
}

export function PlayNavigation({
  run,
  inspector,
  ...insets
}: Insets & { run: PlayRun; inspector: Inspector }) {
  const { enabled, nav, render } = useStore(inspector, (s) => s);
  return enabled ? (
    <LiveNavigation key={nav.digest} run={run} nav={nav} render={render} {...insets} />
  ) : null;
}

function LiveNavigation({
  run,
  nav,
  render,
  left,
  right,
}: Insets & { run: PlayRun } & Pick<Inspector["state"], "nav" | "render">) {
  const editor = useEditor();
  const live = useStore(editor.running, (s) => s.resolved);
  const selected = useUi((s) => s.selection[0]);
  const map = useMemo(() => navigationMap(nav.asset), [nav]);
  const [floor, setFloor] = useState(-1);
  const { app } = run;
  const agents = Array.from(live?.entities.values() ?? []).filter((e) => e.components.NavAgent3D);
  const selection = agents.find((e) => e.id === selected);
  const key = selection?.id;
  const id = key === undefined ? undefined : run.liveEntity(key);
  const actor = inspectAgent(app, nav, id);
  const { agent, senses } = actor ?? {};
  const { stats, limits } = nav;
  const perception = senses && perceptionStats3D(app.world);
  useLayoutEffect(
    () =>
      showNavigation(render, map, floor === -1 ? undefined : floor, { kind: "play", app, nav, id }),
    [render, map, floor, app, nav, id],
  );
  return (
    <section
      aria-label="Navigation inspector"
      {...stylex.props(styles.panel, styles.live, styles.align(left, right))}
    >
      <div {...stylex.props(styles.row)}>
        <div {...stylex.props(styles.small)}>
          <Select
            label="Navigation agent"
            value={key ?? ""}
            disabled={!agents.length}
            items={[
              {
                value: "",
                title: agents.length ? "Select agent (" + agents.length + ")" : "No agents",
              },
              ...agents.map(({ id }) => ({ value: id, title: id })),
            ]}
            onChange={(value) => editor.select(value ? [value] : [])}
          />
        </div>
        <span {...stylex.props(styles.caption)}>Step {app.stepIndex}</span>
      </div>
      <Floors map={map} floor={floor} setFloor={setFloor} nav={nav} />
      <Reading label="Routes">
        {stats.waiting} pending · {stats.expanded}/{limits.expansions} nodes
      </Reading>
      {agent && (
        <>
          <Reading label={agent.floor < 0 ? "Unlocated" : "Floor " + agent.floor}>
            {agent.status}
            {agent.action && " · " + agent.action}
            {agent.resource !== "none" && " · " + agent.resource}
          </Reading>
          {agent.count > 0 && (
            <Reading label={agent.incomplete ? "Partial end" : "Reachable"}>
              {coords([
                agent.xs[agent.count - 1]!,
                agent.ys[agent.count - 1]!,
                agent.zs[agent.count - 1]!,
              ])}
            </Reading>
          )}
          <Reading label="Requested XZ">{coords([agent.vx, agent.vz])} m/s</Reading>
          {agent.solved && <Reading label="Solved XZ">{coords(agent.solved)} m/s</Reading>}
          {(agent.stalled > 0 || agent.retries > 0) && (
            <Reading label="Stalled steps / retries">
              {agent.stalled} / {agent.retries}
            </Reading>
          )}
        </>
      )}
      {senses && perception && (
        <>
          <Reading label={senses.sampled ? "Sight · step " + senses.sampled : "Sight"}>
            {senses.pending
              ? "Pending · " + senses.deferred
              : senses.visible
                ? "Visible"
                : senses.sampled
                  ? "No sighting"
                  : "Awaiting sample"}
          </Reading>
          {!!senses.blocker && (
            <Reading label="Blocking body">
              {String(selection?.components.Senses3D?.blocker ?? "#" + senses.blocker)}
            </Reading>
          )}
          {senses.known && (
            <Reading
              label={
                senses.visible
                  ? "Target XYZ"
                  : (senses.evidence === "noise" ? "Heard" : "Last seen") +
                    " · step " +
                    senses.lastStep
              }
            >
              {coords([senses.lastX, senses.lastY, senses.lastZ])}
            </Reading>
          )}
          <Reading label="Perception">
            {perception.rays}/{perception.limits.rays} rays · {perception.count} queued
          </Reading>
        </>
      )}
    </section>
  );
}
