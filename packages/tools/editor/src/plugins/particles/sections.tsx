import { parseTexturePath } from "@takten/assets";
import { neededMax, type EmissionShape, type ParticleEffectDef } from "@takten/particles";
import * as stylex from "@stylexjs/stylex";

import {
  framesOf,
  imageSize,
  sheetOf,
  SheetRows,
  t,
  useEditor,
  useFiles,
  useSession,
} from "../../client/api";
import { Button, FieldRow, Icon, IconButton, NumberField } from "../../ui";
import { color, space } from "../../ui/tokens.stylex";
import {
  AddRow,
  DirectionRow,
  FileRow,
  FlagRow,
  GradientRows,
  Group,
  Items,
  NumberRow,
  OptionalCurve,
  OptionRow,
  PairRow,
  ValueRows,
  VectorRow,
} from "./fields";
import { chainOf, EFFECT_SUFFIX, type EffectEditing, type Path } from "./model";
import { dampingUnit } from "./names";

const words = t.particles;
/** The highest `max` an effect can have. */
const MOST = 16384;
const styles = stylex.create({
  limit: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    columnGap: space.m,
    color: color.warning,
  },
});

interface Props {
  readonly editing: EffectEditing;
}

/** Every setting of an effect. */
export function EffectFields({ editing }: Props) {
  return (
    <>
      <Emission editing={editing} />
      <Shape editing={editing} />
      <Start editing={editing} />
      <Look editing={editing} />
      <Forces editing={editing} />
      <Collision editing={editing} />
      <Trail editing={editing} />
      <OnDeath editing={editing} />
    </>
  );
}

/** Says that `max` leaves out particles, and changes that. */
function Limit({ editing }: Props) {
  const { def } = editing;
  const needed = neededMax(def);
  const next = Math.min(needed, MOST);
  if (next <= def.max) return null;
  return (
    <div {...stylex.props(styles.limit)}>
      <Icon name="problem" />
      <span>{words.needed(needed)}</span>
      <Button look="link" onClick={() => editing.set(["max"], next)}>
        {words.raiseTo(next)}
      </Button>
    </div>
  );
}

function Emission({ editing }: Props) {
  const { def } = editing;
  return (
    <>
      <Group title={words.groups.emission}>
        <NumberRow
          editing={editing}
          path={["max"]}
          label={words.max}
          min={1}
          max={MOST}
          integer
          required
        />
        <Limit editing={editing} />
        <ValueRows
          editing={editing}
          path={["lifetime"]}
          label={words.lifetime}
          fallback={1}
          min={0.01}
          step={0.01}
          curve={false}
          required
        />
        <NumberRow editing={editing} path={["rate"]} label={words.rate} min={0} step={1} />
        <NumberRow
          editing={editing}
          path={["duration"]}
          label={words.duration}
          fallback={1}
          min={0.01}
          step={0.01}
        />
        <FlagRow editing={editing} path={["loop"]} label={words.loop} fallback />
        <NumberRow
          editing={editing}
          path={["prewarm"]}
          label={words.prewarm}
          fallback={0}
          min={0}
          max={60}
        />
        <NumberRow editing={editing} path={["fps"]} label={words.fps} min={1} max={60} step={1} />
        <OptionRow
          label={words.priority}
          value={def.priority ?? "secondary"}
          titles={words.options.priority}
          onChange={(value) => editing.set(["priority"], value)}
        />
        <OptionRow
          label={words.space}
          value={def.space ?? "world"}
          titles={words.options.space}
          onChange={(value) => editing.set(["space"], value)}
        />
      </Group>
      <Group title={words.groups.bursts} startsOpen={(def.bursts?.length ?? 0) > 0}>
        <Items
          editing={editing}
          path={["bursts"]}
          title={words.groups.bursts}
          initial={{ at: 0, count: 10 }}
        >
          {(burst, path) => (
            <>
              <FieldRow>
                <NumberField
                  label={words.count}
                  value={burst.count}
                  min={1}
                  max={16384}
                  step={1}
                  integer
                  onChange={(value) => editing.set([...path, "count"], value)}
                  onDrag={() => editing.drag([...path, "count"])}
                />
              </FieldRow>
              <NumberRow
                editing={editing}
                path={[...path, "at"]}
                label={words.at}
                min={0}
                step={0.01}
                required
              />
              <Repeats editing={editing} path={path} burst={burst} />
            </>
          )}
        </Items>
      </Group>
    </>
  );
}

/** More than once needs an interval, so both are written together. */
function Repeats({
  editing,
  path,
  burst,
}: Props & {
  readonly path: Path;
  readonly burst: NonNullable<ParticleEffectDef["bursts"]>[number];
}) {
  const { times = 1, every = 0.1 } = burst;
  const withTimes = (next: number) =>
    next > 1 ? { ...burst, times: next, every } : { at: burst.at, count: burst.count };
  return (
    <>
      <FieldRow>
        <NumberField
          label={words.times}
          value={times}
          min={1}
          max={1000}
          step={1}
          integer
          onChange={(next) => editing.set(path, withTimes(next))}
          onDrag={() => {
            const drag = editing.drag(path);
            return { ...drag, update: (next) => drag.update(withTimes(next)) };
          }}
        />
      </FieldRow>
      {times > 1 && (
        <NumberRow
          editing={editing}
          path={[...path, "every"]}
          label={words.every}
          min={0}
          step={0.01}
          required
        />
      )}
    </>
  );
}

const SHAPES: Readonly<Record<EmissionShape["kind"], EmissionShape>> = {
  point: { kind: "point" },
  circle: { kind: "circle", radius: 32 },
  rect: { kind: "rect", width: 64, height: 64 },
  line: { kind: "line", points: [-32, 0, 32, 0] },
  points: { kind: "points", points: [-32, 0, 32, 0] },
};

function Shape({ editing }: Props) {
  const shape = editing.def.shape ?? SHAPES.point;
  const number = (key: string, label: string, min = 0) => (
    <NumberRow editing={editing} path={["shape", key]} label={label} min={min} step={1} required />
  );
  return (
    <Group title={words.groups.shape}>
      <OptionRow
        label={words.kind}
        value={shape.kind}
        titles={words.options.kind}
        onChange={(kind) => editing.set(["shape"], kind === "point" ? undefined : SHAPES[kind])}
      />
      {shape.kind === "circle" && (
        <>
          {number("radius", words.radius, shape.inner)}
          <NumberRow
            editing={editing}
            path={["shape", "inner"]}
            label={words.inner}
            fallback={0}
            min={0}
            max={shape.radius}
            step={1}
          />
        </>
      )}
      {shape.kind === "rect" && (
        <>
          <PairRow
            editing={editing}
            paths={[
              ["shape", "width"],
              ["shape", "height"],
            ]}
            label={`${words.width} × ${words.height}`}
            axes={[words.width, words.height]}
            least={[shape.height > 0 ? 0 : 1, shape.width > 0 ? 0 : 1]}
          />
          <FlagRow editing={editing} path={["shape", "edge"]} label={words.edge} />
        </>
      )}
      {shape.kind === "line" && (
        <FlagRow editing={editing} path={["shape", "closed"]} label={words.closed} />
      )}
      {(shape.kind === "line" || shape.kind === "points") && (
        <Points editing={editing} shape={shape} />
      )}
    </Group>
  );
}

function Points({
  editing,
  shape,
}: Props & { readonly shape: Extract<EmissionShape, { readonly points: readonly number[] }> }) {
  const { points } = shape;
  const least = shape.kind === "line" ? 2 : 1;
  const count = points.length / 2;
  const name = words.options.kind.point;
  /** Directions belong to the points in their order, so adding or removing one changes both lists. */
  const write = (change: (list: readonly number[]) => readonly number[]) => {
    const normals = shape.kind === "points" ? shape.normals : undefined;
    const next = { ...shape, points: change(points), ...(normals && { normals: change(normals) }) };
    editing.set(["shape"], next);
  };
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <PairRow
          key={i}
          editing={editing}
          paths={[
            ["shape", "points", String(2 * i)],
            ["shape", "points", String(2 * i + 1)],
          ]}
          label={`${name} ${i + 1}`}
          actions={
            count > least && (
              <IconButton
                small
                icon="close"
                label={`${words.remove} ${name} ${i + 1}`}
                onClick={() => write((list) => list.toSpliced(2 * i, 2))}
              />
            )
          }
        />
      ))}
      <AddRow title={name} onClick={() => write((list) => [...list, ...list.slice(-2)])} />
    </>
  );
}

function Start({ editing }: Props) {
  return (
    <Group title={words.groups.start}>
      <ValueRows
        editing={editing}
        path={["speed"]}
        label={words.particleSpeed}
        fallback={0}
        step={1}
        curve={false}
      />
      <NumberRow
        editing={editing}
        path={["direction"]}
        label={words.direction}
        fallback={0}
        angle
      />
      <NumberRow
        editing={editing}
        path={["spread"]}
        label={words.spread}
        fallback={0}
        min={0}
        max={Math.PI}
        angle
      />
      <FlagRow editing={editing} path={["outward"]} label={words.outward} />
      <NumberRow
        editing={editing}
        path={["inheritVelocity"]}
        label={words.inheritVelocity}
        fallback={0}
        step={0.01}
      />
    </Group>
  );
}

function Look({ editing }: Props) {
  const { def } = editing;
  const value = (key: keyof ParticleEffectDef & string, label: string, step: number) => (
    <ValueRows editing={editing} path={[key]} label={label} fallback={1} min={0} step={step} />
  );
  const { frames = "life" } = def;
  const isAnimated = (def.textures?.length ?? 0) > 1;
  return (
    <>
      <Group title={words.groups.look}>
        <Images editing={editing} />
        {isAnimated && (
          <OptionRow
            label={words.frames}
            value={typeof frames === "number" ? "fps" : frames}
            titles={words.options.frames}
            onChange={(next) => editing.set(["frames"], next === "fps" ? 12 : next)}
          />
        )}
        {isAnimated && typeof frames === "number" && (
          <NumberRow
            editing={editing}
            path={["frames"]}
            label={words.framesPerSecond}
            min={0}
            max={60}
            step={1}
            required
          />
        )}
        <OptionRow
          label={words.blend}
          value={def.blend ?? "normal"}
          titles={words.options.blend}
          onChange={(next) => editing.set(["blend"], next)}
        />
        {value("scale", words.scale, 0.01)}
        {value("scaleX", words.scaleX, 0.01)}
        {value("scaleY", words.scaleY, 0.01)}
        {value("alpha", words.alpha, 0.01)}
        <ValueRows
          editing={editing}
          path={["rotation"]}
          label={words.rotation}
          fallback={0}
          curve={false}
          angle
        />
        <ValueRows editing={editing} path={["spin"]} label={words.spin} fallback={0} angle />
        <FlagRow editing={editing} path={["faceVelocity"]} label={words.faceVelocity} />
      </Group>
      <Group title={words.groups.color}>
        <GradientRows editing={editing} path={["color"]} label={words.color} />
        <GradientRows editing={editing} path={["startColor"]} label={words.startColor} />
        <ValueRows editing={editing} path={["hue"]} label={words.hue} fallback={0} step={0.01} />
      </Group>
    </>
  );
}

/** The frames. Without one, particles are white squares. */
function Images({ editing }: Props) {
  const textures = editing.def.textures ?? [];
  const image = textures[0] && parseTexturePath(textures[0]).url;
  const editor = useEditor();
  /** Another image is cut like the one before. */
  const pick = async (path: string | undefined) => {
    if (path === undefined) return editing.set(["textures"], undefined);
    const sheet = textures.length > 1 ? sheetOf(textures) : null;
    const size = sheet && (await imageSize(editor.assetUrl(path)));
    editing.set(["textures"], sheet && size ? framesOf({ ...sheet, image: path }, size) : [path]);
  };
  return (
    <>
      <FileRow
        asset="texture"
        label={words.texture}
        value={image}
        none={words.none}
        onChange={(path) => void pick(path)}
      />
      {image !== undefined && (
        <SheetRows
          textures={textures}
          onChange={(next) => editing.set(["textures"], next)}
          onDrag={() => editing.drag(["textures"])}
        />
      )}
    </>
  );
}

function Forces({ editing }: Props) {
  const { def } = editing;
  const value = (key: keyof ParticleEffectDef & string, label: string, step = 1, min?: number) => (
    <ValueRows
      editing={editing}
      path={[key]}
      label={label}
      fallback={0}
      step={step}
      {...(min !== undefined && { min })}
    />
  );
  return (
    <>
      <Group title={words.groups.forces}>
        <VectorRow editing={editing} path={["gravity"]} label={words.gravity} />
        <OptionRow
          label={words.dampingMode}
          value={def.dampingMode ?? "linear"}
          titles={words.options.dampingMode}
          onChange={editing.setDampingMode}
        />
        <ValueRows
          editing={editing}
          path={["damping"]}
          label={words.damping}
          fallback={0}
          min={0}
          step={def.dampingMode === "exponential" ? 0.1 : 1}
          unit={dampingUnit(def.dampingMode)}
        />
        {value("acceleration", words.acceleration)}
        {value("radial", words.radial)}
        {value("tangential", words.tangential)}
        {value("orbit", words.orbit, 0.01)}
      </Group>
      <Group
        title={words.groups.turbulence}
        toggle={{
          on: def.turbulence !== undefined,
          onChange: (on) => editing.set(["turbulence"], on ? { strength: 40 } : undefined),
        }}
      >
        <ValueRows
          editing={editing}
          path={["turbulence", "strength"]}
          label={words.strength}
          fallback={0}
          step={1}
          required
        />
        <NumberRow
          editing={editing}
          path={["turbulence", "size"]}
          label={words.whirl}
          fallback={100}
          min={1}
          step={1}
        />
        <VectorRow editing={editing} path={["turbulence", "drift"]} label={words.drift} />
      </Group>
      <Group title={words.groups.attractors} startsOpen={(def.attractors?.length ?? 0) > 0}>
        <Items
          editing={editing}
          path={["attractors"]}
          title={words.groups.attractors}
          initial={{ x: 0, y: 0, strength: 400, radius: 100 }}
        >
          {(_, path) => (
            <>
              <Position editing={editing} path={path} />
              <NumberRow
                editing={editing}
                path={[...path, "strength"]}
                label={words.strength}
                step={1}
                required
              />
              <NumberRow
                editing={editing}
                path={[...path, "radius"]}
                label={words.radius}
                min={1}
                step={1}
                required
              />
            </>
          )}
        </Items>
      </Group>
    </>
  );
}

function Position({ editing, path }: Props & { readonly path: Path }) {
  return (
    <PairRow
      editing={editing}
      paths={[
        [...path, "x"],
        [...path, "y"],
      ]}
      label={words.position}
    />
  );
}

function Collision({ editing }: Props) {
  const { collision, space } = editing.def;
  const share = (key: string, label: string, fallback: number) => (
    <NumberRow
      editing={editing}
      path={["collision", key]}
      label={label}
      fallback={fallback}
      min={0}
      max={1}
      step={0.01}
    />
  );
  return (
    <Group
      title={words.groups.collision}
      toggle={{
        on: collision !== undefined,
        onChange: (on) =>
          editing.set(
            ["collision"],
            on ? { planes: [{ x: 0, y: 100, normal: [0, -1] }] } : undefined,
          ),
      }}
    >
      {space !== "local" && (
        <FlagRow editing={editing} path={["collision", "walls"]} label={words.walls} />
      )}
      {share("bounce", words.bounce, 0.5)}
      {share("friction", words.friction, 0)}
      <FlagRow editing={editing} path={["collision", "kill"]} label={words.kill} />
      <Items
        editing={editing}
        path={["collision", "planes"]}
        title={words.groups.planes}
        initial={{ x: 0, y: 100, normal: [0, -1] }}
      >
        {(_, path) => (
          <>
            <Position editing={editing} path={path} />
            <DirectionRow editing={editing} path={[...path, "normal"]} label={words.normal} />
          </>
        )}
      </Items>
    </Group>
  );
}

function Trail({ editing }: Props) {
  return (
    <Group
      title={words.groups.trail}
      toggle={{
        on: editing.def.trail !== undefined,
        onChange: (on) => editing.set(["trail"], on ? { seconds: 0.2, width: 4 } : undefined),
      }}
    >
      <NumberRow
        editing={editing}
        path={["trail", "seconds"]}
        label={words.seconds}
        min={0.01}
        step={0.01}
        required
      />
      <NumberRow editing={editing} path={["trail", "width"]} label={words.width} min={0} required />
      <NumberRow
        editing={editing}
        path={["trail", "points"]}
        label={words.points}
        fallback={8}
        min={1}
        max={64}
        integer
      />
      <OptionalCurve editing={editing} path={["trail", "widthCurve"]} label={words.widthCurve} />
      <GradientRows editing={editing} path={["trail", "color"]} label={words.trailColor} />
    </Group>
  );
}

function OnDeath({ editing }: Props) {
  const { onDeath } = editing.def;
  const editor = useEditor();
  const data = useSession((state) => state.data);
  const own = editor.assetPathOf(editing.file) ?? "";
  // Without those that lead back here: effects that start each other never end.
  const others = useFiles(EFFECT_SUFFIX).filter(
    (path) => !chainOf(data, (name) => editor.assetFileOf(name), path).has(own),
  );
  const [first] = others;
  if (!onDeath && first === undefined) return null;
  const effect = onDeath?.effect;
  return (
    <Group
      title={words.groups.onDeath}
      toggle={{
        on: onDeath !== undefined,
        onChange: (on) => editing.set(["onDeath"], on ? { effect: first, count: 1 } : undefined),
      }}
    >
      <FileRow
        asset="particle"
        label={words.effect}
        value={typeof effect === "string" ? effect : words.own}
        files={others}
        onChange={(path) => editing.set(["onDeath", "effect"], path)}
      />
      <NumberRow
        editing={editing}
        path={["onDeath", "count"]}
        label={words.count}
        min={1}
        integer
        required
      />
      <NumberRow
        editing={editing}
        path={["onDeath", "inheritVelocity"]}
        label={words.inheritVelocity}
        fallback={0}
        step={0.01}
      />
    </Group>
  );
}
