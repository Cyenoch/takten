import {
  bipedMotionRig,
  motionOrder,
  type MotionChange,
  type MotionDocument,
  type MotionVector,
  type VoxelMotionRig,
} from "@takten/animation/motion";
import { evaluateVoxel, type VoxelDocument } from "@takten/voxel";
import { meshVoxel } from "@takten/voxel/mesh";
import * as stylex from "@stylexjs/stylex";
import { useMemo, useState } from "react";
import { Button, TextInput } from "../../ui";
import { Choice, Numbers, Scalar, styles } from "./motionUi";

function cost(doc: VoxelDocument, rig: VoxelMotionRig) {
  try {
    const ids = motionOrder(rig);
    const partitions = new Map(
      Object.entries(rig.bindings).map(([part, joint]) => [part, ids.indexOf(joint) + 1]),
    );
    const grid = evaluateVoxel(doc);
    const { triangles, contactFaces } = meshVoxel(grid, { partitions });
    const solids = new Set<string>();
    for (const owner of grid.owners) if (owner) solids.add(grid.operations[owner - 1]!.part);
    return {
      triangles,
      contactFaces,
      unbound: [...solids].filter((part) => !rig.bindings[part]),
      dangling: Object.keys(rig.bindings).filter((part) => !doc.parts[part]),
    };
  } catch (error) {
    return { error: String(error) };
  }
}

export function RigFields({
  doc,
  rig,
  voxel,
  selected,
  part,
  pickPart,
  stage,
  commit,
}: {
  doc: MotionDocument;
  rig: VoxelMotionRig;
  voxel: VoxelDocument;
  selected: string;
  part: string;
  pickPart(part: string): void;
  stage(change: MotionChange): void;
  commit(change: MotionChange): void;
}) {
  const [name, setName] = useState("");
  const [plane, setPlane] = useState(voxel.size[0] / 2);
  const [axis, setAxis] = useState<"x" | "y" | "z">("x");
  const stats = useMemo(() => cost(voxel, rig), [voxel, rig]);
  const joint = rig.joints[selected];
  const owner = rig.bindings[part];
  const ids = motionOrder(rig);
  const affected = new Set([selected]);
  for (const id of ids) if (affected.has(rig.joints[id]!.parent ?? "")) affected.add(id);
  const affectedClips = Object.values(doc.clips).flatMap((clip) => {
    const keys = clip.tracks.reduce((n, t) => n + (affected.has(t.target) ? t.keys.length : 0), 0);
    return keys ? [clip.name + " · " + keys + " keys"] : [];
  });
  const sockets = Object.keys(doc.sockets).filter((id) => affected.has(doc.sockets[id]!.target));
  const pivot: MotionVector =
    joint?.pivot ?? (voxel.pivot.map((v) => Math.round(v * 2) / 2) as MotionVector);
  const pairs = Object.fromEntries(
    [...affected].map((id) => {
      const mirror = id.replace(/\.(left|right)$/, (side) =>
        side === ".left" ? ".right" : ".left",
      );
      return [id, id === selected && name ? name : mirror === id ? id + ".mirror" : mirror];
    }),
  );
  return (
    <>
      <strong>Rest rig</strong>
      <div {...stylex.props(styles.strip)}>
        <Choice
          label="Rig type"
          value={rig.kind}
          options={[
            { value: "parts", title: "Rigid parts" },
            { value: "skeleton", title: "Skeleton" },
          ]}
          change={(kind) => stage({ kind: "setRig", rig: { ...rig, kind } })}
        />
        <Button onClick={() => stage({ kind: "setRig", rig: bipedMotionRig(voxel) })}>
          Biped template
        </Button>
      </div>
      <TextInput label="Joint name" placeholder="Joint name" value={name} onChange={setName} />
      <div {...stylex.props(styles.strip)}>
        <Button
          disabled={!name}
          onClick={() =>
            commit({ kind: "addJoint", joint: name, pivot, ...(joint && { parent: selected }) })
          }
        >
          {joint ? "Add child" : "Add root"}
        </Button>
        {joint && (
          <>
            <Button
              disabled={!name}
              onClick={() => commit({ kind: "renameJoint", joint: selected, label: name })}
            >
              Rename
            </Button>
            <Button look="danger" onClick={() => stage({ kind: "deleteJoint", joint: selected })}>
              Remove
            </Button>
          </>
        )}
      </div>
      {joint && (
        <>
          <div {...stylex.props(styles.field)}>
            Parent
            <Choice
              label="Parent"
              value={joint.parent ?? ""}
              options={[{ value: "", title: "Root" }, ...ids.filter((id) => id !== selected)]}
              change={(parent) =>
                stage({
                  kind: "reparent",
                  joint: selected,
                  parent: parent || null,
                  acceptKeyChanges: true,
                })
              }
            />
          </div>
          <span {...stylex.props(styles.heading)}>Pivot · grid</span>
          <Numbers
            label="Rest pivot"
            values={joint.pivot}
            step={0.5}
            change={(v) => stage({ kind: "setPivot", joint: selected, pivot: v as MotionVector })}
          />
          <span {...stylex.props(styles.heading)}>Rest rotation · XYZW</span>
          <Numbers
            label="Rest rotation"
            values={joint.rotation ?? [0, 0, 0, 1]}
            change={(v) =>
              stage({
                kind: "setPivot",
                joint: selected,
                pivot,
                rotation: v as [number, number, number, number],
              })
            }
          />
          {(affectedClips.length > 0 || sockets.length > 0) && (
            <span {...stylex.props(styles.copy)}>
              Affected: {[...affectedClips, ...sockets].join(", ")}
            </span>
          )}
          <div {...stylex.props(styles.strip)}>
            <Choice
              label="Mirror axis"
              value={axis}
              options={["x", "y", "z"]}
              change={(v) => {
                setAxis(v);
                setPlane(voxel.size["xyz".indexOf(v)]! / 2);
              }}
            />
            <Scalar label="Plane" value={plane} step={0.5} change={setPlane} />
            <Button
              onClick={() => stage({ kind: "mirrorSubtree", joint: selected, axis, plane, pairs })}
            >
              Mirror limb
            </Button>
          </div>
        </>
      )}
      <strong>Part bindings</strong>
      <Choice
        label="Part"
        value={part}
        options={[
          { value: "", title: "Select a part" },
          ...new Set([...voxel.order, ...Object.keys(rig.bindings)]),
        ]}
        change={pickPart}
      />
      {part && (
        <>
          <span {...stylex.props(styles.copy)}>
            {part} → {owner ?? "Unbound"}
          </span>
          <div {...stylex.props(styles.strip)}>
            <Button
              disabled={!selected || selected === owner}
              onClick={() => commit({ kind: owner ? "reassign" : "bind", part, joint: selected })}
            >
              {owner ? "Reassign" : "Bind"} to {selected}
            </Button>
            {owner && <Button onClick={() => commit({ kind: "unbind", part })}>Unbind</Button>}
          </div>
        </>
      )}
      {"error" in stats ? (
        <span {...stylex.props(styles.error)}>{stats.error}</span>
      ) : (
        <>
          <span {...stylex.props(styles.copy)}>
            {stats.triangles} triangles · {stats.contactFaces} moving contact faces
          </span>
          {!!stats.unbound.length && (
            <span {...stylex.props(styles.copy)}>Unbound: {stats.unbound.join(", ")}</span>
          )}
          {!!stats.dangling.length && (
            <span {...stylex.props(styles.error)}>Missing parts: {stats.dangling.join(", ")}</span>
          )}
        </>
      )}
    </>
  );
}
