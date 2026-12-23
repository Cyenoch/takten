import { copyMotionClip, resolveMotionTargets } from "@takten/animation/motion";
import type { commandCall } from "@takten/session";
import type { DataSet } from "@takten/commands";
import { sha256Hex } from "@takten/tools-host";
import {
  evaluateVoxel,
  planVoxelStamp,
  readVoxel,
  selectVoxel,
  voxelSelectionDigest,
  voxelStamp,
} from "@takten/voxel";
import { voxelKind } from "@takten/voxel/authoring";
import { motionSource } from "./rig";
import type { ModelInput } from "./input";
import type { Args } from "./requests";

export interface Proposal {
  commands: readonly (typeof commandCall.Type)[];
  details: object;
}

export function stampProposal(data: DataSet, args: Args<"voxel.preview">): Proposal {
  if (!args.file || args.palette || args.command || args.document)
    throw new Error("[INVALID_INPUT] Select a voxel file and one stamp.");
  const { file, select, anchor, mapping = {}, ...placement } = args.stamp!;
  if (!file.endsWith(".voxel") || !data.has(file))
    throw new Error("[NOT_FOUND] Missing voxel stamp " + file);
  if (!args.file.endsWith(".voxel") || !data.has(args.file))
    throw new Error("[NOT_FOUND] Missing voxel destination " + args.file);
  const doc = readVoxel(data.get(file), file);
  const destination = readVoxel(data.get(args.file), args.file);
  const grid = evaluateVoxel(doc);
  const selected = selectVoxel(grid, select, file);
  const stamp = voxelStamp(grid, selected, anchor, file);
  const plan = planVoxelStamp(destination, stamp, placement, {
    file,
    palette: doc.palette,
    mapping,
  });
  const digest = sha256Hex(voxelKind.serialize(doc));
  const input = {
    file: args.file,
    expectedDependencies: { [file]: digest },
    changes: plan.changes,
  };
  return {
    commands: [{ name: "voxel.edit", input }],
    details: {
      stamp: {
        file,
        digest,
        part: plan.part,
        mapping: plan.mapping,
        selection: voxelSelectionDigest(doc.size, selected),
      },
    },
  };
}

function sidecar(input: ModelInput) {
  return input.motionFile ?? "motions/" + input.model.replace(/\.glb$/i, "") + ".motion3d.json";
}
export async function copyProposal(
  args: Args<"motion.preview">,
  assets: string,
  source: ModelInput,
  destination: ModelInput,
): Promise<Proposal> {
  if (args.commands || !args.clip)
    throw new Error("[INVALID_INPUT] Choose a destination clip ID and either copy or commands.");
  const { selector, ...options } = args.copy!;
  const from = await motionSource(source);
  const to = await motionSource(destination);
  const take = from.takes.find((t) => t.clip.name === selector);
  if (!take) throw new Error("[NOT_FOUND] Unknown source selector " + selector);
  const rig = take.authored ? from.doc?.rig : from.imported?.rig;
  if (!from.imported || !to.imported || rig?.kind !== "imported" || to.doc?.rig.kind !== "imported")
    throw new Error("[INVALID_INPUT] copy requires two imported rigs.");
  resolveMotionTargets(rig, from.imported);
  resolveMotionTargets(to.doc.rig, to.imported);
  const { mapping, omitted } = copyMotionClip(take.clip, rig, to.doc.rig, options);
  const file = sidecar(destination);
  const expectedDependencies = {
    [assets + "/" + source.model]: source.modelDigest,
    [sidecar(source)]: source.motionDigest ?? null,
    [file]: destination.motionDigest ?? null,
  };
  const input = { file, expectedModelDigest: destination.modelDigest, expectedDependencies };
  const commands: (typeof commandCall.Type)[] = [];
  if (!destination.motion)
    commands.push({
      name: "motion.edit",
      input: {
        ...input,
        create: { version: 1, model: destination.model, rig: to.doc.rig, clips: {}, sockets: {} },
      },
    });
  const change = {
    kind: "copyAction",
    clip: args.clip,
    source: rig,
    take: take.clip,
    scene: options.scene,
    name: options.name,
    mapping,
    omit: omitted,
    ...(options.targets && { targets: options.targets }),
  };
  commands.push({
    name: "motion.edit",
    input: {
      file,
      expectedModelDigest: destination.modelDigest,
      expectedDependencies: destination.motion
        ? expectedDependencies
        : {
            [assets + "/" + source.model]: source.modelDigest,
            [sidecar(source)]: source.motionDigest ?? null,
          },
      changes: [change],
    },
  });
  return {
    commands,
    details: { copy: { model: source.model, selector, mapping, omitted, expectedDependencies } },
  };
}
