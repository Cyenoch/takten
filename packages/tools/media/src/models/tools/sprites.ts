import { computeOpaqueBounds } from "@takten/atlas/plugin";
import { compareSpriteReplay } from "../evidence/spriteReplay";
import { affine3D } from "@takten/math";
import { measureSpriteContacts } from "../evidence/spriteContacts";
import { compileClip, toTicks, type ClipDoc } from "@takten/animation/documents";
import type { SessionClient } from "@takten/session/client";
import {
  decodeDeviceTrace,
  currentSprites,
  spriteBundleLimit,
  spriteManifest,
  type LoadedAuthoring,
} from "@takten/build";
import { commandsFingerprint } from "@takten/commands";
import { deleteProjectRegularFileAtomicAsync, ProblemError, sha256Hex } from "@takten/tools-host";
import { toolVersion } from "../../cache";
import { bases, maxPixels } from "../evidence/frame";
import { encodePng, readPng, sheet } from "../evidence/image";
import { rasterize } from "../evidence/raster";
import type { ModelFrame, Pixel, Vector } from "../evidence";
import { identity, projectBytes, type Selection } from "./input";
import { publishArtifact } from "./artifacts";
import { checkSize, conflict, continuation, type Report } from "./report";
import { spriteSubject, type Bake } from "./spriteSubject";

type Subject = Awaited<ReturnType<typeof spriteSubject>>;
function schedule({ name, recipe }: Bake, subject: Subject) {
  const { headings, actions, stepRate = 60 } = recipe;
  if (new Set(headings.map((h) => (h + 360) % 360)).size !== headings.length)
    throw new Error("headings: repeated direction");
  if (new Set(actions.map((a) => a.id)).size !== actions.length)
    throw new Error("actions: repeated action");
  for (const { id, contacts, samples, loop } of actions) {
    for (const { socket, from, to, motion } of contacts ?? []) {
      if (from >= samples || to >= samples || (!loop && from > to))
        throw new Error(id + ".contacts." + socket + ": invalid contact interval");
      const count = ((to - from + samples) % samples) + 1;
      if (motion && motion.length !== count)
        throw new Error(
          id + ".contacts." + socket + ": expected one applied movement per planted sample",
        );
    }
  }
  const rows = actions.flatMap(({ id, samples, loop, terminalHold }, actionIndex) => {
    const { duration } = subject.actions[actionIndex]!;
    if (loop ? terminalHold !== undefined : !terminalHold || samples < 2)
      throw new Error(
        id +
          ": a one-shot needs at least two samples and terminalHold in seconds, a loop has no terminal hold",
      );
    const end = duration + (terminalHold ?? 0);
    const times = Array.from({ length: samples }, (_, i) =>
      i === samples - 1 && !loop ? duration : (duration * i) / (loop ? samples : samples - 1),
    );
    const ticks = [...times, end].map((t) => toTicks(t, 1 / stepRate, id));
    const keys = times.map((time, sample) => {
      const startTick = ticks[sample]!;
      const durationTicks = ticks[sample + 1]! - startTick;
      if (durationTicks <= 0)
        throw new Error(id + ": collapsed interval at samples " + sample + " and " + (sample + 1));
      return { time, sample, startTick, durationTicks };
    });
    return headings.map((heading, direction) => {
      const folder = "sprites/" + name + "/" + actionIndex + "-" + direction;
      const frames = keys.map((key) => ({
        ...key,
        actionIndex,
        action: id,
        heading,
        texture: folder + "/" + key.sample + ".png",
      }));
      return { frames, path: folder + ".clip.json", length: end, loop };
    });
  });
  return { rows, frames: rows.flatMap((row) => row.frames) };
}
type Sample = ReturnType<typeof schedule>["frames"][number];
function limit(stage: string, start: number, end: number, reason: string): never {
  const message = stage + ": " + reason + ". Unchecked frames [" + start + ", " + end + ").";
  const detail = {
    severity: "error" as const,
    message,
    code: "LIMIT",
    report: { stage, unchecked: { start, end } },
  };
  throw new ProblemError(message, [detail]);
}
function projection({ width, height, padding, outline = 0, camera, lock }: Bake["recipe"]) {
  const margin = padding + outline;
  if (margin * 2 >= Math.min(width, height))
    throw new Error("padding and outline leave no frame interior");
  const [right, up, towardCamera] = bases[camera];
  const edges = ["left", "top", "right", "bottom"];
  const extent = edges.map(() => ({
    distance: -Infinity,
    sample: undefined as Sample | undefined,
  }));
  let near = -Infinity,
    far = Infinity;
  function measure(points: Float64Array, sample: Sample) {
    for (let i = 0; i < points.length; i += 3) {
      const dot = (axis: Vector) =>
        axis[0] * points[i]! + axis[1] * points[i + 1]! + axis[2] * points[i + 2]!;
      const x = dot(right),
        y = -dot(up),
        z = dot(towardCamera);
      near = Math.max(near, z);
      far = Math.min(far, z);
      if (!Number.isFinite(x + y + z)) throw new Error(sample.texture + ": non-finite projection");
      const values = [-x, -y, x, y];
      for (let j = 0; j < 4; j++)
        if (values[j]! > extent[j]!.distance) {
          extent[j]!.distance = values[j]!;
          extent[j]!.sample = sample;
        }
    }
  }
  function fit() {
    const [left, top, r, b] = extent.map((e) => e.distance) as [number, number, number, number];
    const scale =
      lock?.pixelsPerMeter ??
      Math.min((width - 2 * margin) / (left + r), (height - 2 * margin) / (top + b));
    if (!(scale > 0 && Number.isFinite(scale) && Number.isFinite(near - far)))
      throw new Error("frame: empty projected bounds");
    const anchor: Pixel = lock?.anchor ?? [
      (width + (left - r) * scale) / 2,
      (height + (top - b) * scale) / 2,
    ];
    const available = [anchor[0], anchor[1], width - anchor[0], height - anchor[1]];
    const clipped = extent.flatMap(({ distance, sample }, i) => {
      const excess = distance * scale + margin - available[i]!;
      return excess > 1e-7
        ? [
            sample!.action +
              " heading " +
              sample!.heading +
              " sample " +
              sample!.sample +
              " " +
              edges[i] +
              " excess " +
              excess.toFixed(3) +
              " px",
          ]
        : [];
    });
    if (clipped.length) throw new Error("locked frame: " + clipped.join(", "));
    const center = (i: number) =>
      ((width / 2 - anchor[0]) * right[i]! + (anchor[1] - height / 2) * up[i]!) / scale;
    const frame: ModelFrame = {
      width,
      height,
      view: camera,
      center: [center(0), center(1), center(2)],
      right,
      up,
      towardCamera,
      padding: margin,
      pixelsPerMeter: scale,
      crop: { min: [0, 0], max: [width, height] },
      depth: { units: "m", range: [far, near], miss: 0 },
    };
    return { ...frame, anchor };
  }
  return { measure, fit };
}

export async function bakeSprites(
  selection: Selection,
  args: Bake,
  authoring: LoadedAuthoring,
  client: SessionClient,
): Promise<Report> {
  const { recipe, budget, name, placement } = args;
  const { width, height } = recipe;
  const { signal } = selection;
  const total = recipe.actions.reduce((n, a) => n + a.samples * recipe.headings.length, 0);
  const maxWork = Math.min(budget?.work ?? Infinity, 134217728);
  const maxBytes = Math.min(budget?.bytes ?? Infinity, 32 * 1024 * 1024);
  if (total > 4096) limit("plan", 0, total, "more than 4096 frames");
  const subject = await spriteSubject(selection, args, authoring);
  const { frames, rows } = schedule(args, subject);
  const route = { model: selection.input.model, name, recipe, ...(placement && { placement }) };
  const inputs = {
    route,
    subject: subject.subject,
    tools: [
      "takten-sprite/1",
      ...[
        "@takten/media",
        "@takten/animation",
        "@takten/math",
        "@gltf-transform/core",
        "sharp",
      ].map(toolVersion),
    ],
  };
  const candidateHash = sha256Hex(commandsFingerprint([{ name: "motion.bake", input: inputs }]));
  const current = currentSprites(selection.root, name);
  const previous = current?.digest ?? null;
  if (args.publish) {
    if (!args.expectedRevision)
      throw new Error("expectedRevision: review the set before publishing");
    if (args.publish.candidateHash !== candidateHash)
      conflict(
        "Changed recipe or source: " +
          subject.subject.map((p) => p.model).join(", ") +
          " " +
          (placement?.file ?? "") +
          " " +
          (selection.input.motionFile ?? ""),
        selection.revision,
      );
    if (
      current?.bundle.candidateHash !== candidateHash &&
      (previous !== args.publish.previous || args.expectedRevision !== selection.revision)
    )
      conflict("Changed output or project revision for " + name, selection.revision);
  }
  const cursor = continuation(selection, [candidateHash, args.view ?? "sprite"], args.cursor);
  const start = args.cursor ? cursor.start : (args.start ?? 0);
  if (!Number.isSafeInteger(start) || start >= total)
    throw new Error("start: outside sprite frame set");
  const end = Math.min(total, start + (args.limit ?? 1));
  if (args.publish && args.view && args.view !== "sprite")
    throw new Error("Publish from the sprite view");
  const supersample = args.view === "source" ? 2 : 1;
  const renderCount = args.view === "previous" ? 0 : args.publish ? total : end - start;
  const pixels = renderCount * width * height * supersample ** 2;
  if (
    pixels > Math.min(budget?.pixels ?? Infinity, 67108864) ||
    (end - start) * width * height * supersample ** 2 > maxPixels
  )
    limit("render", args.publish ? 0 : start, total, "pixel budget exceeded");
  let work = 0,
    bytes = 0;
  async function pose(index: number, stage: string) {
    if (index % 4 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    signal.throwIfAborted();
    const { actionIndex, time, heading } = frames[index]!;
    let row = 0;
    return subject.sample(actionIndex, time, heading, (n) => {
      work += n;
      row += n;
      if (work > maxWork || row > 4194304) limit(stage, index, total, "geometry budget exceeded");
    });
  }
  const held = frames[start]!;
  const action = recipe.actions[held.actionIndex]!;
  const actionDuration = subject.actions[held.actionIndex]!.duration;
  const contacts = action.contacts ?? [];
  const points = new Map<string, Map<number, Vector>>();
  for (const { socket } of contacts) points.set(socket, new Map());
  const camera = projection(recipe);
  for (let i = 0; i < total; i++) {
    const { draws, actor } = await pose(i, "plan");
    const key = frames[i]!;
    if (key.sample === 0) {
      for (const { socket } of recipe.actions[key.actionIndex]!.contacts ?? [])
        if (!actor.pose.sockets[socket])
          throw new Error(key.action + ".contacts: missing socket " + socket);
    }
    if (key.actionIndex === held.actionIndex && key.heading === held.heading) {
      for (const [socket, observed] of points) {
        const joint = actor.pose.sockets[socket]!;
        const p = affine3D.multiply(affine3D.identity(), subject.placement, joint);
        observed.set(key.sample, [p.m03, p.m13, p.m23]);
      }
    }
    for (const draw of draws) camera.measure(draw.points, frames[i]!);
  }
  const frame = camera.fit();
  // Measure in placement space. Rotate the camera axes back so projection includes
  // the heading once, after the recorded actor and support transforms.
  const turn = subject.headingTransform(held.heading);
  function placementAxis([x, y, z]: Vector): Vector {
    const axis = affine3D.transformNormal({ x: 0, y: 0, z: 0 }, turn, { x, y, z });
    return [axis.x, axis.y, axis.z];
  }
  const evidence = measureSpriteContacts(
    contacts.map(({ from, to, motion, normal = [0, 1, 0], ...contact }) => {
      const length = ((to - from + action.samples) % action.samples) + 1;
      const observations = Array.from({ length }, (_, i) => {
        const sample = (from + i) % action.samples;
        const phase = (from + i) / (action.loop ? action.samples : action.samples - 1);
        return {
          sample,
          phase,
          time: actionDuration * phase,
          point: points.get(contact.socket)!.get(sample)!,
          ...motion?.[i],
        };
      });
      return { ...contact, normal, observations };
    }),
    {
      right: placementAxis(frame.right),
      up: placementAxis(frame.up),
      pixelsPerMeter: frame.pixelsPerMeter,
    },
  );
  const contactReports = evidence.map(({ samples, ...report }, index) => {
    const detail = args.contactPage?.index === index ? args.contactPage.start : undefined;
    const target = subject.targets?.[report.socket]?.target;
    return {
      ...report,
      target,
      ...(detail !== undefined && {
        samples: samples.slice(detail, detail + 32),
        ...(detail + 32 < samples.length && { next: detail + 32 }),
      }),
    };
  });
  if (args.replay) {
    if (args.publish) throw new Error("Replay inspection is read-only");
    const { file, contact, start: offset = 0 } = args.replay;
    if (!current || current.bundle.candidateHash !== candidateHash)
      conflict("Replay requires the matching accepted sprite set", selection.revision);
    const plant = contacts[contact];
    if (!plant) throw new Error("replay.contact: select a confirmed interval");
    const trace = decodeDeviceTrace(
      new TextDecoder().decode(projectBytes(selection.root, file, 8 * 1024 * 1024)),
    );
    const captured = trace.spriteGenerations?.[spriteManifest(name)];
    if (!captured || captured !== current.digest)
      conflict("Missing or changed sprite generation in " + file, selection.revision);
    const intended = [];
    for (const { sample } of evidence[contact]!.samples) {
      signal.throwIfAborted();
      const source = frames[start - held.sample + sample]!;
      const [x, y, z] = points.get(plant.socket)!.get(sample)!;
      const p = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, turn, { x, y, z });
      const dot = (axis: Vector) => p.x * axis[0] + p.y * axis[1] + p.z * axis[2];
      const image = current.bundle.files.find((f) => f.path === source.texture);
      if (!image) throw new Error("missing delivered texture " + source.texture);
      const decoded = await readPng(Buffer.from(image.content, "base64"), source.texture);
      const opaque = computeOpaqueBounds(decoded);
      const contactPoint: Pixel = [
        frame.anchor[0] + dot(frame.right) * frame.pixelsPerMeter,
        frame.anchor[1] - dot(frame.up) * frame.pixelsPerMeter,
      ];
      intended.push({
        texture: source.texture,
        heading: source.heading,
        anchor: frame.anchor,
        contact: contactPoint,
        opaque,
      });
    }
    const { samples, missing, ...peaks } = compareSpriteReplay(intended, trace.frames, args.replay);
    return {
      result: {
        candidateHash,
        frame,
        contacts: contactReports,
        run: trace.run,
        replay: !!trace.replay,
        ...peaks,
        missing: missing.slice(offset, offset + 32),
        samples: samples.slice(offset, offset + 32),
        coverage: {
          observed: samples.length,
          missing: missing.length,
          from: trace.first,
          through: trace.through,
        },
        ...(offset + 32 < Math.max(samples.length, missing.length) && { next: offset + 32 }),
      },
    };
  }
  const summary = {
    candidateHash,
    previous,
    view: args.view ?? "sprite",
    contacts: contactReports,
    subject: subject.subject,
    frame,
    coverage: { start, end, total },
    complete: end === total && start === 0,
    ...(end < total && { nextCursor: cursor.token(end) }),
    clip: held.texture.replace(/\/\d+\.png$/, ".clip.json"),
  };
  if (args.view === "previous") {
    const accepted = current?.bundle;
    const same = accepted?.frames.find(
      (f) => f.action === held.action && f.heading === held.heading && f.time === held.time,
    );
    const file = accepted?.files.find((f) => f.path === same?.texture);
    if (!file || !accepted || !same || end - start !== 1)
      throw new Error("Choose one sample present in the accepted set");
    if (
      accepted.frame.width !== width ||
      accepted.frame.height !== height ||
      accepted.frame.view !== frame.view ||
      accepted.frame.pixelsPerMeter !== frame.pixelsPerMeter ||
      JSON.stringify(accepted.frame.anchor) !== JSON.stringify(frame.anchor)
    )
      throw new Error("Use the accepted canvas, camera, scale and anchor to compare this frame");
    const png = Buffer.from(file.content, "base64");
    if (png.length > maxBytes) limit("previous", start, end, "output byte budget exceeded");
    return {
      result: {
        ...summary,
        cost: { work, pixels, bytes: png.length },
        frames: [same],
        stale: accepted.candidateHash !== candidateHash,
      },
      png,
    };
  }
  const schema = { registry: authoring.registry, events: authoring.animationEvents ?? [] };
  const clips = rows.map(({ frames, path, length, loop }) => {
    const doc: ClipDoc = {
      length,
      loop: loop ? "loop" : "none",
      tracks: {
        "Sprite.texture": { keys: Object.fromEntries(frames.map((f) => [f.time, f.texture])) },
        "Sprite.anchorX": { keys: { 0: frame.anchor[0] / width } },
        "Sprite.anchorY": { keys: { 0: frame.anchor[1] / height } },
      },
    };
    compileClip(doc, path, schema);
    return { path, doc };
  });
  const output = [];
  const tiles = [];
  let singlePng: Uint8Array | undefined;
  const files = new Map<string, Uint8Array>();
  for (const { path, doc } of clips) files.set(path, Buffer.from(JSON.stringify(doc)));
  for (let i = args.publish ? 0 : start; i < (args.publish ? total : end); i++) {
    const sample = frames[i]!;
    const { draws } = await pose(i, "render");
    const raw = rasterize(
      draws,
      supersample === 1
        ? frame
        : {
            ...frame,
            width: width * 2,
            height: height * 2,
            pixelsPerMeter: frame.pixelsPerMeter * 2,
          },
    );
    const png = await encodePng(raw, width * supersample, height * supersample);
    bytes += png.length;
    if (bytes > maxBytes) limit("encode", i, total, "output byte budget exceeded");
    const digest = sha256Hex(raw);
    if (args.publish) {
      const decoded = await readPng(png, sample.texture);
      if (
        decoded.width !== width ||
        decoded.height !== height ||
        sha256Hex(decoded.data) !== digest
      )
        throw new Error(sample.texture + ": encoded pixels changed");
      files.set(sample.texture, png);
    }
    output.push({ ...sample, digest, pngDigest: sha256Hex(png) });
    if (i >= start && i < end) {
      tiles.push(raw);
      singlePng = png;
    }
  }
  const result = {
    ...summary,
    cost: { work, pixels, bytes },
    frames: args.publish ? output.slice(start, end) : output,
  };
  if (args.publish) {
    const payload = {
      version: 1,
      candidateHash,
      files: [...files].map(([path, content]) => ({
        path,
        digest: sha256Hex(content),
        content: Buffer.from(content).toString("base64"),
      })),
      frames: output,
      frame,
      inputs,
    };
    const bundle = Buffer.from(
      JSON.stringify({ ...payload, integrity: sha256Hex(JSON.stringify(payload)) }),
    );
    if (current?.bundle.candidateHash === candidateHash && previous !== sha256Hex(bundle))
      conflict("Changed output for " + spriteManifest(name), selection.revision);
    if (bundle.length > Math.min(spriteBundleLimit, budget?.bytes ?? Infinity))
      limit("publish", 0, total, "generation byte budget exceeded");
    checkSize({ ...identity(selection), ...result }, 1024);
    const stage = crypto.randomUUID();
    const staged = await publishArtifact(selection.root, stage, "json", bundle, selection.recheck);
    try {
      signal.throwIfAborted();
      const published = await client.request({
        type: "publishSprites",
        stage,
        name,
        expectedRevision: args.expectedRevision!,
        previous: args.publish.previous,
        digest: staged.digest,
      });
      return { result: { ...result, path: published.path, published } };
    } finally {
      await deleteProjectRegularFileAtomicAsync(selection.root, staged.path, bundle);
    }
  }
  return {
    result,
    png:
      tiles.length === 1
        ? singlePng!
        : await sheet(tiles, width * supersample, height * supersample, tiles.length),
  };
}
