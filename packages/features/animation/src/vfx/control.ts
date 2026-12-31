import { DataReader } from "@takten/assets";
import type { App } from "@takten/core";
import { affine3D, mat2d, type Affine3D } from "@takten/math";
import { effectLimits, Render } from "@takten/render";
import { Transform2D, worldMatrixNow } from "@takten/transform";
import { readValues } from "./document";
import { reached, type Composition, type createPlayer } from "./player";
import type {
  SpatialOutput,
  VfxEventSample,
  VfxInstance,
  VfxSample,
  VfxStartOptions,
  VfxState,
  VfxValues,
  VfxTrace,
  VfxInspection,
} from "./types";

type Checkpoint = Omit<VfxSample, "events" | "uniforms">;
type Contact = Omit<VfxEventSample, "age">;
type Player = ReturnType<typeof createPlayer>;

function interpolateAnchor(a: Readonly<Affine3D>, b: Readonly<Affine3D>, t: number) {
  if (a === b) return a;
  const start = affine3D.decompose(a);
  const end = affine3D.decompose(b);
  const pose = affine3D.interpolate({ ...start }, start, end, t);
  return Object.freeze(affine3D.fromTRS(affine3D.identity(), pose));
}

function sampleBetween(a: Checkpoint, b: Checkpoint, age: number): Checkpoint {
  const t = (age - a.age) / (b.age - a.age);
  return {
    ...a,
    age,
    real: a.real + (b.real - a.real) * t,
    scaled: a.scaled + (b.scaled - a.scaled) * t,
    anchor: interpolateAnchor(a.anchor, b.anchor, t),
  };
}

function order(a: Contact, b: Contact) {
  if (a.time !== b.time) return a.time - b.time;
  if (a.step !== b.step) return a.step - b.step;
  if (a.key !== b.key) {
    if (typeof a.key !== typeof b.key) return typeof a.key === "number" ? -1 : 1;
    return a.key < b.key ? -1 : 1;
  }
  return a.occurrence - b.occurrence;
}

export function createControl(
  app: App,
  composition: Composition,
  options: VfxStartOptions,
  spatial: SpatialOutput | undefined,
  player: Player,
) {
  const { file, doc, revision } = composition;
  const render = app.tryGet(Render);
  const quality = () => render?.quality ?? "high";
  const budget = effectLimits[quality()].history;
  const fields = doc.parameters ?? {};
  const definitions = doc.events ?? {};
  const history: Checkpoint[] = [];
  const events: Contact[] = [];
  const pending: Contact[] = [];
  const maxDuration = Math.max(0, ...Object.values(definitions).map((event) => event.duration));
  const maxFields = Math.max(
    0,
    ...Object.values(definitions).map((event) => Object.keys(event.fields).length),
  );
  const eventBytes = 512 + maxFields * 64;
  const checkpointBytes = 256 + doc.layers.length * 64 + Object.keys(fields).length * 64;
  const maxEvents = Math.min(512, Math.floor(budget.bytes / 2 / eventBytes));
  const maxHistory = Math.min(budget.samples, Math.floor(budget.bytes / 2 / checkpointBytes));
  const target = options.anchor === undefined ? undefined : { ...options.anchor };
  if (target) {
    const r = new DataReader(target, file + " play.anchor").only(
      "world",
      "entity",
      "socket",
      "bone",
    );
    if (target.world !== app.world && !(app.hasPresentation && target.world === app.presentation))
      r.at("world").fail("expected an entity in this App");
    r.at("entity").integer();
    if (r.has("socket") && r.has("bone")) r.fail("choose one socket or bone");
    for (const key of ["socket", "bone"]) {
      if (!r.has(key)) continue;
      if (doc.space !== "spatial" || !r.at(key).string().trim())
        r.at(key).fail("expected a spatial attachment name");
    }
  }
  function pose(alpha?: number): Affine3D | undefined {
    if (!target)
      return {
        ...affine3D.identity(),
        m03: options.x ?? 0,
        m13: options.y ?? 0,
        m23: options.z ?? 0,
      };
    const { world, entity } = target;
    if (doc.space === "spatial") {
      if (!spatial?.sampleAnchor)
        throw new Error(file + " play.anchor: spatial provider must support anchors");
      return spatial.sampleAnchor(target, alpha);
    }
    if (!world.isActive(entity) || !world.has(entity, Transform2D)) return undefined;
    const m = worldMatrixNow(world, entity, mat2d.identity());
    return { ...affine3D.identity(), m00: m.a, m01: m.c, m03: m.tx, m10: m.b, m11: m.d, m13: m.ty };
  }
  const startingPose = pose();
  if (!startingPose)
    throw new Error(file + " play.anchor: unavailable entity or attachment " + target!.entity);
  const initial = Object.freeze(startingPose);
  let anchor = initial;
  let endAnchor = anchor;
  let remaining = 0;
  let previousAnchor = anchor;
  let from = 0;
  let until = 0;
  if (target)
    player.anchorAt = (seconds) => {
      if (state === "draining" || reached(seconds, until)) return anchor;
      // A fixed particle tick can admit births from an earlier display frame.
      if (!reached(seconds, from)) return recordedAnchor(seconds);
      if (reached(from, seconds)) return previousAnchor;
      return interpolateAnchor(previousAnchor, anchor, (seconds - from) / (until - from));
    };
  const path = file + " play.parameters";
  const { sources, graphs, portable } = composition.resources;
  let parameters = graphs.parameters;
  if (options.parameters !== undefined) {
    const initialValues = readValues(new DataReader(options.parameters, path), fields, true);
    parameters = Object.freeze({ ...parameters, ...initialValues });
  }
  const inputs = new WeakMap<VfxValues, ReturnType<typeof graphs.bindParameters>>();
  function bind(input: VfxValues) {
    const values = graphs.bindParameters(input);
    // A device switch can replay the same batches through different input ports.
    inputs.set(
      input,
      portable ? { ...values, ...portable.resources.graphs.bindParameters(input) } : values,
    );
  }
  bind(parameters);
  const uniforms = graphs.uniforms?.(sources, (time) => inputs.get(at(time)!.parameters)!);
  // An edit at an already displayed instant applies after that instant.
  const changes: { after: number; parameters: VfxValues }[] = [];
  const programParameters = [
    ...graphs.programParameters,
    ...(portable?.resources.graphs.programParameters ?? []),
  ];
  if (programParameters.length) {
    player.parametersAt = (time) => {
      let index = changes.length - 1;
      while (index > 0 && reached(changes[index]!.after, time)) index--;
      if (index === 0 && reached(changes[0]!.after, time))
        throw new Error(file + ": parameter history unavailable at " + time + "s");
      return inputs.get(changes[index]?.parameters ?? parameters)!;
    };
  }
  let queuedParameters: VfxValues | undefined;
  let state: VfxState = "running";
  let age = 0;
  let real = 0;
  let scaled = 0;
  let deadline = doc.lifetime ? Infinity : composition.timeline.duration;
  let stoppedAt: number | undefined;

  function publish(input: VfxValues) {
    parameters = input;
    const last = changes.at(-1);
    if (!last || !programParameters.some((name) => last.parameters[name] !== input[name])) return;
    if (last.after === age) changes.pop();
    changes.push({ after: age, parameters });
  }

  function active() {
    if (state === "retired") throw new Error(file + ": retired VFX instance");
  }
  function accepting() {
    active();
    if (state === "draining") throw new Error(file + ": draining VFX instance");
  }
  function capture() {
    if (state === "retired") return;
    const checkpoint = {
      estimatedHistoryBytes: 0,
      age,
      real,
      scaled,
      anchor,
      parameters,
      state,
      costs: player.costs,
      quality: quality(),
      revision,
    };
    const last = history.at(-1);
    // The scaled clock stands still during a freeze. Keep both real-time edges
    // so the frozen interval never stretches the preceding moving segment.
    if (
      last?.age === age &&
      last.state === state &&
      (last.real === real || history.at(-2)?.age === age)
    )
      history.pop();
    history.push(checkpoint);
    while (history.length > maxHistory || age - history[0]!.age > budget.seconds) history.shift();
    while (events.length && reached(history[0]!.age, events[0]!.time + maxDuration)) events.shift();
    checkpoint.estimatedHistoryBytes =
      history.length * checkpointBytes + events.length * eventBytes;
  }
  capture();
  function at(seconds: number) {
    if (!Number.isFinite(seconds) || !reached(seconds, history[0]!.age) || !reached(age, seconds))
      return undefined;
    for (let i = history.length - 1; i >= 0; i--) {
      const sample = history[i]!;
      if (!reached(seconds, sample.age)) continue;
      if (reached(sample.age, seconds)) return sample;
      return sampleBetween(sample, history[i + 1]!, seconds);
    }
    return undefined;
  }
  function recordedAnchor(seconds: number) {
    const recorded = at(seconds);
    if (!recorded) throw new Error(file + ": anchor history unavailable at " + seconds + "s");
    return recorded.anchor;
  }
  function visible(seconds: number) {
    const counts = new Map<string, number>();
    const result: VfxEventSample[] = [];
    for (let i = events.length - 1; i >= 0; i--) {
      const entry = events[i]!;
      const { duration, capacity } = definitions[entry.name]!;
      if (!reached(seconds, entry.time) || reached(seconds, entry.time + duration)) continue;
      const count = counts.get(entry.name) ?? 0;
      if (count >= capacity) continue;
      counts.set(entry.name, count + 1);
      result.push({ ...entry, age: Math.max(0, seconds - entry.time) });
    }
    return result.reverse();
  }
  const instance: VfxInstance = {
    get sourceRevisions() {
      return player.sourceRevisions;
    },
    get state() {
      return state;
    },
    get age() {
      return age;
    },
    get sample() {
      return instance.inspect(age);
    },
    inspect(seconds) {
      active();
      const sample = at(seconds);
      if (!sample) throw new Error(file + ": history unavailable at " + seconds + "s");
      return {
        ...sample,
        uniforms: uniforms?.(sample.age) ?? {},
        events: visible(sample.age),
      };
    },
    hold() {
      accepting();
      if (state === "held") return;
      state = "held";
      capture();
    },
    resume() {
      accepting();
      if (state !== "held") return;
      state = "running";
      if (queuedParameters) publish(queuedParameters);
      queuedParameters = undefined;
      events.push(...pending);
      events.sort(order);
      pending.length = 0;
      capture();
    },
    stop() {
      active();
      if (state === "draining") return;
      state = "draining";
      stoppedAt = age;
      pending.length = 0;
      queuedParameters = undefined;
      deadline = doc.lifetime ? age + doc.lifetime.tail : deadline;
      player.stop(deadline);
      if (reached(age, deadline) || (player.empty && !visible(age).length)) player.cancel();
      else capture();
    },
    cancel: player.cancel,
    setParameters(values) {
      accepting();
      const batch = readValues(new DataReader(values, path), fields, true);
      const next = Object.freeze({ ...(queuedParameters ?? parameters), ...batch });
      bind(next);
      if (state === "held") queuedParameters = next;
      else {
        publish(next);
        capture();
      }
    },
    send(event) {
      accepting();
      const r = new DataReader(event, file + " event").only(
        "name",
        "step",
        "key",
        "occurrence",
        "time",
        "values",
        "point",
      );
      const name = r.at("name").oneOf(Object.keys(definitions));
      const definition = definitions[name]!;
      const step = r.at("step").integer(0, Number.MAX_SAFE_INTEGER);
      const occurrence = r.at("occurrence").integer(0, Number.MAX_SAFE_INTEGER);
      const key =
        typeof event.key === "string"
          ? r.at("key").string()
          : r.at("key").integer(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      if (typeof key === "string" && (!key.length || key.length > 64))
        r.at("key").fail("expected 1–64 characters");
      const same = (e: Contact) =>
        e.name === name && e.key === key && e.step === step && e.occurrence === occurrence;
      if (events.some(same) || pending.some(same)) return "duplicate";
      const time = r.optional("time", (v) => v.number(0), age);
      if (!reached(age, time)) r.at("time").fail("expected a contact at or before the playhead");
      if (reached(age, time + definition.duration)) return "expired";
      const sample = at(time);
      if (!sample) return "unavailable";
      const values = readValues(r.at("values"), definition.fields, false);
      let contact: Contact = { name, step, key, occurrence, time, values };
      if (r.has("point")) {
        const point = r.at("point");
        if (!Array.isArray(point.value) || point.value.length !== 3)
          point.fail("expected a world point");
        const xyz: [number, number, number] = [
          point.item(0).number(),
          point.item(1).number(),
          point.item(2).number(),
        ];
        const inverse = affine3D.invert(affine3D.identity(), sample.anchor);
        const local = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, inverse, {
          x: xyz[0],
          y: xyz[1],
          z: xyz[2],
        });
        contact = {
          ...contact,
          point: Object.freeze(xyz),
          localPoint: Object.freeze([local.x, local.y, local.z] as const),
        };
      }
      if (events.length + pending.length >= maxEvents) return "full";
      if (state === "held") pending.push(contact);
      else {
        events.push(contact);
        events.sort(order);
      }
      return "accepted";
    },
  };
  return {
    instance,
    trace(trace: VfxTrace): VfxInspection {
      if (trace.sourceRevisions) player.restoreSources(trace.sourceRevisions);
      const anchors = trace.anchors ?? [];
      const hits = trace.events ?? [];
      for (const list of [anchors, hits]) {
        if (list.length > 128) throw new Error(file + ": trace exceeds 128 entries");
        list.forEach(({ time }, index) => {
          if (!(time >= 0 && time <= 10) || (index && time < list[index - 1]!.time))
            throw new Error(file + ": trace times must be ordered within 0–10 seconds");
        });
      }
      const points = anchors.map(
        ({ time, position: [x, y, z], rotation = [0, 0, 0, 1] }, index) => {
          if (![x, y, z].every(Number.isFinite) || (index && anchors[index - 1]!.time === time))
            throw new Error(file + ": invalid trace anchor " + index);
          const [qx, qy, qz, qw] = rotation;
          const pose = affine3D.normalizeRotation({
            x,
            y,
            z,
            qx,
            qy,
            qz,
            qw,
            scaleX: 1,
            scaleY: 1,
            scaleZ: 1,
          });
          return { time, pose: Object.freeze(affine3D.fromTRS(affine3D.identity(), pose)) };
        },
      );
      function anchorAt(time: number) {
        if (!points.length) return initial;
        const end = points.findIndex((point) => point.time >= time);
        if (end < 0) return points.at(-1)!.pose;
        if (end === 0) return points[0]!.pose;
        const a = points[end - 1]!,
          b = points[end]!;
        return interpolateAnchor(a.pose, b.pose, (time - a.time) / (b.time - a.time));
      }
      if (points.length) player.anchorAt = anchorAt;
      let cursor = 0;
      function record(time: number) {
        age = real = scaled = time;
        anchor = anchorAt(time);
        capture();
      }
      return {
        duration: composition.timeline.duration,
        get sourceRevisions() {
          return player.sourceRevisions;
        },
        get costs() {
          return player.costs;
        },
        get current() {
          return { ...instance.sample, costs: player.costs };
        },
        particle: player.particle,
        contributions: player.contributions,
        cancel() {
          player.cancel();
          state = "retired";
          history.length = events.length = 0;
        },
        sample(seconds, muted) {
          active();
          if (!(seconds >= 0 && seconds <= 10))
            throw new Error(file + ": trace duration exceeds 10 seconds");
          if (seconds < age) {
            cursor = 0;
            history.length = events.length = 0;
          }
          while (cursor < hits.length && reached(seconds, hits[cursor]!.time)) {
            const hit = hits[cursor]!;
            record(hit.time);
            const result = instance.send(hit);
            if (result !== "accepted")
              throw new Error(file + ": trace event " + cursor + " " + result);
            cursor++;
          }
          record(seconds);
          player.sample(seconds, muted);
        },
      };
    },
    options: {
      ...options,
      parameters,
      ...(target && { anchor: target }),
      ...(options.overrides && {
        overrides: Object.fromEntries(
          Object.entries(options.overrides).map(([id, values]) => [id, { ...values }]),
        ),
      }),
    },
    preview(copy: Player) {
      copy.replaySources(player.sourceHistory);
      copy.parametersAt = player.parametersAt;
      if (target) copy.anchorAt = recordedAnchor;
      return {
        get costs() {
          return copy.costs;
        },
        cancel: copy.cancel,
        sample(seconds: number, muted?: ReadonlySet<string>) {
          active();
          const recorded = at(seconds);
          if (!recorded) throw new Error(file + ": history unavailable at " + seconds + "s");
          const duration = composition.timeline.duration;
          const cycleTime = Math.min(seconds, stoppedAt ?? Infinity);
          const cycleStart =
            doc.lifetime && duration ? Math.floor(cycleTime / duration) * duration : 0;
          if (target && duration && !at(cycleStart))
            throw new Error(file + ": anchor history unavailable at " + cycleStart + "s");
          if (changes.length && reached(changes[0]!.after, cycleStart))
            throw new Error(file + ": parameter history unavailable at " + cycleStart + "s");
          copy.sample(seconds, muted, 1, stoppedAt);
        },
      };
    },
    updateAnchor(alpha: number, realDt: number) {
      if (!target || state === "draining") return;
      const current = pose(alpha);
      if (current) {
        endAnchor = Object.freeze(current);
        remaining = realDt;
      } else if (doc.onAnchorLoss === "drain") instance.stop();
      else player.cancel();
    },
    prepareAnchor(elapsed: number, realDt: number, last: boolean) {
      if (!target || state !== "running") return;
      from = age;
      until = age + elapsed;
      previousAnchor = anchor;
      anchor =
        last || realDt >= remaining
          ? endAnchor
          : interpolateAnchor(anchor, endAnchor, realDt / remaining);
      remaining -= realDt;
    },
    advance(seconds: number, realDt: number, scaledDt: number) {
      // Edits before the first displayed frame apply to birth zero.
      if (player.parametersAt && !changes.length) changes.push({ after: -1, parameters });
      age = seconds;
      real += realDt;
      scaled += scaledDt;
      if (reached(age, deadline)) player.cancel();
      else capture(); // Presentation consumers can read the new pose before particle admission.
    },
    finish(deviceChanged: boolean) {
      if (state === "held" && !deviceChanged) return;
      if (state === "draining" && player.empty && !visible(age).length) player.cancel();
      else capture();
      while (changes.length > 1 && !reached(changes[1]!.after, history[0]!.age)) changes.shift();
    },
    retire() {
      state = "retired";
      history.length = events.length = pending.length = changes.length = 0;
      queuedParameters = undefined;
    },
  };
}
