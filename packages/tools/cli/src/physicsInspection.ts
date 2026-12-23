import {
  inspectionLimits,
  inspectionPage,
  inspectionPageFields,
  loadAuthoring,
  physicsInspectionQuery,
  PlayedGame,
  withOneAuthoringEffect,
  type ProjectSnapshot,
} from "@takten/build";
import { affine3D } from "@takten/math";
import {
  componentFieldValue,
  encodeScalarValue,
  resolveDocument,
  type ComponentRegistry,
  type ResolvedDocument,
} from "@takten/scene";
import type { ToolHost } from "@takten/tools-host";
import { Effect, Schema } from "effect";

import { withSession } from "./editing";
import { inspectionCursor, openInspection } from "./replayInspection";
import { openSnapshot, runReceipt, snapshotFields } from "./snapshot";
import { spatialPoses } from "./spatial3d";

const uint = Schema.Natural.check(Schema.isLessThanOrEqualTo(0xffffffff));
export const physicsInspectionInput = Schema.Struct({
  ...snapshotFields,
  ...inspectionPageFields,
  query: Schema.optionalKey(physicsInspectionQuery),
  scene: Schema.optionalKey(Schema.NonEmptyString),
  step: Schema.optionalKey(uint),
  seed: Schema.optionalKey(uint),
  recording: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(4096))),
});

type Input = typeof physicsInspectionInput.Type;
type Run = ProjectSnapshot & { readonly game: PlayedGame };

function documentRows({ entities }: ResolvedDocument, registry: ComponentRegistry) {
  const poses = spatialPoses(entities);
  const rows: object[] = [];
  for (const { id, components } of entities.values()) {
    function fields(component: "Collider3D" | "Joint3D") {
      const type = registry.get(component)!;
      const values: Record<string, unknown> = {};
      for (const [key, field] of type.fields) {
        const value = componentFieldValue(type, components[component]!, key);
        values[key] =
          field.kind === "flags" || field.kind === "enum"
            ? encodeScalarValue(field, value, () => 0)
            : value;
      }
      return values;
    }
    if (components.Collider3D) {
      let owner = entities.get(id)!;
      let matrix = poses.get(id)?.matrix;
      while (!owner.components.RigidBody3D) {
        owner = entities.get(owner.parent!)!;
        matrix ??= poses.get(owner.id)?.matrix;
      }
      const collider = fields("Collider3D");
      const local = affine3D.fromTRS(affine3D.identity(), {
        x: Number(collider.x),
        y: Number(collider.y),
        z: Number(collider.z),
        qx: Number(collider.qx),
        qy: Number(collider.qy),
        qz: Number(collider.qz),
        qw: Number(collider.qw),
        scaleX: 1,
        scaleY: 1,
        scaleZ: 1,
      });
      rows.push({
        kind: "collider",
        id,
        body: owner.id,
        collider,
        geometry: registry.geometry3D?.names[Number(collider.geometry)] ?? null,
        pose: affine3D.decompose(affine3D.multiply(local, matrix!, local)),
      });
    }
    if (components.Joint3D) {
      const joint = fields("Joint3D");
      const bodyA = String(components.JointBodyA3D!.target);
      const bodyB = String(components.JointBodyB3D!.target);
      const anchor = (body: string, prefix: string) => {
        const point = {
          x: Number(joint[prefix + "x"]),
          y: Number(joint[prefix + "y"]),
          z: Number(joint[prefix + "z"]),
        };
        return affine3D.transformPoint(point, poses.get(body)!.matrix, point);
      };
      rows.push({
        kind: "joint",
        id,
        bodyA,
        bodyB,
        joint,
        anchorA: anchor(bodyA, "a"),
        anchorB: anchor(bodyB, "b"),
      });
    }
  }
  return rows;
}

const invalid = (message: string) => Effect.fail(new Error("[physics3d.inspect] " + message));

const inspect = Effect.fn("Physics3D.inspect")(function* (
  host: ToolHost,
  input: Input,
  access: "project" | "cli",
  run?: Run,
) {
  const { query = { kind: "shapes" }, scene, recording, seed, cursor, limit = 50 } = input;
  const step = input.step ?? (seed === undefined || recording ? undefined : 0);
  if (recording !== undefined) {
    if (run || scene !== undefined || seed !== undefined || step === undefined)
      return yield* invalid("select a recording and step without a run, scene or seed");
    const inspection = yield* openInspection(host, recording, input, access);
    const result = yield* inspection.query({
      op: "physics3d.inspect",
      step,
      query,
      limit,
      ...(cursor && { cursor }),
    });
    if (!result.passed || !result.physics || !result.rows) return yield* invalid(result.summary);
    return {
      source: "recording",
      snapshot: result.snapshot,
      revision: result.snapshot.revision,
      artifact: result.artifact,
      checkpoint: result.retained.from,
      step: result.cursor,
      hash: result.hash,
      verdict: result.verdict,
      build: result.build,
      baseline: result.baseline,
      observed: result.observed,
      verified: result.verified,
      ...result.physics,
      rows: result.rows,
      nextCursor: result.nextCursor,
    };
  }
  if (run) {
    if (scene !== undefined || seed !== undefined)
      return yield* invalid("run selects its own scene and seed");
    if (
      (input.source && input.source !== run.receipt.source) ||
      (input.expectedRevision && input.expectedRevision !== run.receipt.revision)
    )
      return yield* invalid("run is pinned to revision " + run.receipt.revision);
  } else if (step === undefined) {
    if (query.kind !== "shapes")
      return yield* invalid(
        "documents expose shapes only. Select a simulation step, live run or recording with a step for " +
          query.kind,
      );
  } else if (step > inspectionLimits.steps)
    return yield* invalid("simulation budget is " + inspectionLimits.steps + " steps");
  const view = run ?? (yield* openSnapshot(host, input));
  const { receipt: snapshot } = view;
  const { revision } = snapshot;
  const project = yield* view.host.project.current;
  if (!run && step === undefined) {
    const { registry } = yield* withOneAuthoringEffect(
      Effect.tryPromise({
        try: () => loadAuthoring(project),
        catch: (cause) => cause,
      }),
    );
    return yield* withSession(view.host, async ({ client }) => {
      const { documents, startScene } = client.state;
      const file = scene ?? startScene;
      if (!documents.has(file)) throw new Error("[physics3d.inspect] unknown scene " + file);
      const resolved = resolveDocument(documents, registry, file);
      const page = inspectionCursor(cursor, ["document", snapshot, file, query, limit]);
      if (!page.valid)
        throw new Error(
          "[physics3d.inspect] cursor belongs to another document, revision or query",
        );
      const hasErrors = resolved.diagnostics.some((issue) => issue.severity === "error");
      const shapes = hasErrors ? [] : documentRows(resolved, registry);
      const { rows, nextOffset } = inspectionPage(shapes, page.offset, limit);
      return {
        source: "document",
        snapshot,
        revision,
        scene: file,
        diagnostics: resolved.diagnostics,
        geometryFingerprint: registry.geometry3D?.fingerprint ?? null,
        total: shapes.length,
        rows,
        nextCursor: nextOffset === undefined ? null : page.token(nextOffset),
      };
    });
  }
  const { game } =
    run ??
    (yield* PlayedGame.open(view.host, {
      ...(project.config.viewSize ?? { width: 1280, height: 720 }),
      seed,
      scene,
    }));
  if (!run && step)
    yield* Effect.tryPromise({ try: () => game.frames({}, step), catch: (cause) => cause });
  if (step !== undefined && game.state.step !== step)
    return yield* invalid("requested step " + step + ", run is at " + game.state.step);
  const offset = cursor ? Number(cursor.split(".")[0]) : 0;
  const {
    world,
    restoreCount,
    hash,
    step: actual,
    physics,
    rows,
    nextOffset,
  } = yield* Effect.tryPromise({
    try: () => game.physics3d(query, offset, limit),
    catch: (cause) => cause,
  });
  const source = run ? "live" : "simulation";
  const receipt = run
    ? snapshot
    : { ...runReceipt(snapshot, "web-dev", seed), launch: game.state.launch };
  const page = inspectionCursor(cursor, [
    source,
    receipt,
    run && [world, restoreCount],
    actual,
    hash,
    physics.stepIndex,
    query,
    limit,
  ]);
  if (!page.valid) return yield* invalid("cursor belongs to another run, revision, state or query");
  return {
    source,
    snapshot: receipt,
    revision,
    step: actual,
    hash,
    ...physics,
    rows,
    nextCursor: nextOffset === undefined ? null : page.token(nextOffset),
  };
}, Effect.scoped);

export const inspectPhysics = Effect.fn("Physics3D.bounded")(function* (
  host: ToolHost,
  input: Input,
  access: "project" | "cli",
  run?: Run,
) {
  const result = yield* inspect(host, input, access, run).pipe(
    Effect.timeoutOrElse({
      duration: inspectionLimits.timeoutMs,
      orElse: () => invalid("inspection exceeded its time budget"),
    }),
  );
  if (Buffer.byteLength(JSON.stringify(result)) > inspectionLimits.responseBytes)
    return yield* invalid("response exceeds 128 KiB");
  return result;
});
