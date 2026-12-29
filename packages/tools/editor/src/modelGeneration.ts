import { realpathSync } from "node:fs";
import { relative } from "node:path";
import type { MachineData } from "@takten/animation";
import {
  compileClip,
  compileMachine,
  resolveMachineSources,
  machineClipRefs,
  type MachineDoc,
  type ClipDoc,
} from "@takten/animation/documents";
import { scanAssets, type AssetsService, type LoadedAuthoring } from "@takten/build";
import { modelLevelKind, type ModelLevel } from "@takten/build/model-level";
import { CommandError } from "@takten/commands";
import { resolveInput } from "@takten/media/model-tools";
import type { LiveSession } from "@takten/session";
import { ProblemError } from "@takten/tools-host";

/** Resolve unsaved geometry and its action library in one accepted edit session.
 * Only registered models are accessible. A new voxel can already be placed before its first save. */
export async function modelGeneration(
  session: LiveSession<LoadedAuthoring>,
  assets: AssetsService,
  path: string,
  signal: AbortSignal,
) {
  const { project, authoring, documents } = session;
  const folder = relative(project.root, project.assetsDir).replaceAll("\\", "/");
  const selection = documents.inspectData((data) => {
    const file = folder + "/" + path;
    const level = path.endsWith(modelLevelKind.suffix)
      ? (data.get(file) as ModelLevel | undefined)
      : undefined;
    const source = level?.source ?? path;
    const known = path.endsWith(".voxel")
      ? data.has(file)
      : /\.glb$/i.test(source) && scanAssets(project).some((asset) => asset.path === source);
    if (!known || !authoring.dataKinds.some((kind) => kind.suffix === ".voxel")) {
      throw new Error(`[models] Unknown editable model: ${path}`);
    }
    const input = resolveInput(realpathSync(project.root), folder, data, source);
    if (level && input.motion)
      throw new Error(`[models] ${path}: source "${source}" has an action document`);
    const linked = new Map<string, ClipDoc>();
    const docs = new Map<string, MachineDoc>();
    for (const [file, doc] of data) {
      if (file.startsWith(folder + "/") && file.endsWith(".machine.json"))
        docs.set(file.slice(folder.length + 1), doc as unknown as MachineDoc);
      if (!file.startsWith(folder + "/") || !file.endsWith(".clip.json")) continue;
      const clip = doc as ClipDoc;
      if (clip.model?.source === path) linked.set(file.slice(folder.length + 1), clip);
    }
    const machines: Record<string, MachineData> = {};
    for (const [name, doc] of docs) {
      const machine = compileMachine(doc, name, (key) => docs.get(key));
      if (
        machineClipRefs(machine).some((ref) =>
          typeof ref === "string" ? linked.has(ref) : ref.library === path,
        )
      )
        machines[name] = machine;
    }
    return { input, level, linked, machines };
  }, signal);
  const { input, level, linked, machines } = await selection.catch((cause: unknown) => {
    if (!(cause instanceof CommandError)) throw cause;
    // The model route publishes one problem. Keep the full reason alongside its first location.
    const { code, message, issues } = cause;
    throw new ProblemError(message, [{ ...issues[0], severity: "error", code, message }], {
      cause,
    });
  });
  signal.throwIfAborted();
  const content = new Blob([level ? modelLevelKind.serialize(level) : new Uint8Array(input.bytes)]);
  const { file } = await assets.convert(path, content, {
    project,
    target: "dev",
    readModelAnimation: linked.size > 0 || Object.keys(machines).length > 0,
    signal,
    ...(level && { readModelSource: async () => input.bytes }),
    ...(input.motion && { motion: input.motion }),
  });
  signal.throwIfAborted();
  const bindings = new Map(file.modelAnimation ? [[path, file.modelAnimation]] : []);
  const schema = { registry: authoring.registry, events: authoring.animationEvents ?? [] };
  const clips = Object.fromEntries(
    [...linked].map(([name, doc]) => [name, compileClip(doc, name, schema, bindings)]),
  );
  const closure = { ...clips, ...machines };
  const resolved = Object.fromEntries(
    Object.entries(machines).map(([name, machine]) => [
      name,
      resolveMachineSources(name, machine, closure, bindings),
    ]),
  );
  return {
    ...(input.motionFile && { motionFile: input.motionFile }),
    descriptor: await file.content.text(),
    parts: Object.fromEntries(
      (file.siblings ?? []).map(({ path, bytes }) => [
        path,
        `data:${Bun.file(path).type};base64,${Buffer.from(bytes).toString("base64")}`,
      ]),
    ),
    clips,
    machines: resolved,
  };
}

export type ModelGeneration = Awaited<ReturnType<typeof modelGeneration>>;
