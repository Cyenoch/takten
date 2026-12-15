import { NULL_ENTITY, Read, type EntityId } from "@takten/ecs";
import type { App } from "@takten/core";
import { detAtan2, detCos, detSin } from "@takten/math";
import type { DebugDraw, DebugLayer, DebugRow } from "@takten/render";
import { GlobalTransform2D } from "@takten/transform";

import {
  Ai,
  AiAgent,
  Senses,
  SquadMember,
  type NodeReport,
  type Status,
  type Thought,
  type ThoughtLog,
} from "./index";
import { TURNS } from "./squad";

const STATES = { success: "good", failure: "bad", running: "busy" } as const satisfies Record<
  Status,
  DebugRow["state"]
>;
const SIGHT = 0xffe066;
const ALERT = 0xff5c5c;
const WAITING = 0xffc46b;
const PLACE = 0x7aa2ff;

const titleOf = ({ type, name }: NodeReport) => (name === undefined ? type : `${type} ${name}`);

const nodeRow = (node: NodeReport): DebugRow => ({
  name: titleOf(node),
  value: [...(node.score === undefined ? [] : [node.score.toFixed(2)]), node.result ?? ""].join(
    "  ",
  ),
  depth: node.path === "" ? 0 : node.path.split(".").length,
  ...(node.result && { state: STATES[node.result] }),
});

const doing = ({ nodes }: Thought) =>
  nodes.flatMap((n) => (n.type === "act" && n.result !== "failure" ? [n.name] : [])).join(", ");

/** The thoughts that did something else than the one before, newest first, each with the first node that differed. */
export function changesOf(thoughts: readonly Thought[]): DebugRow[] {
  const rows: DebugRow[] = [];
  thoughts.forEach((thought, i) => {
    const before = thoughts[i - 1];
    if (!before || doing(before) === doing(thought)) return;
    const known = new Map(before.nodes.map((n) => [n.path, n]));
    // The last one, because a parent only passes on what happened below it.
    const why = [...thought.nodes].reverse().find((n) => {
      const old = known.get(n.path);
      const isCause = n.type === "guard" || n.type === "check" || n.type === "turn";
      return (
        (isCause && old?.result !== n.result) || (n.type === "machine" && old?.name !== n.name)
      );
    });
    rows.unshift({
      name: `${thought.step}  ${doing(thought) || "nothing"}`,
      value: why ? `${titleOf(why)} ${why.result ?? ""}` : "",
    });
  });
  return rows;
}

function drawSenses(app: App): (out: DebugDraw) => void {
  const query = app.world.query(Read(Senses), Read(GlobalTransform2D));
  const [senses, at] = query.cursors;
  return (out) => {
    for (let i = 0, n = query.count(); i < n; i++) {
      query.seek(i);
      const { sightRange, sightAngle, lookX, lookY } = senses;
      const style = { color: senses.visible ? ALERT : SIGHT, alpha: 0.5 };
      if (sightAngle >= Math.PI) out.circle(at.tx, at.ty, sightRange, style);
      else {
        const turned = lookX !== 0 || lookY !== 0;
        const facing = turned ? detAtan2(lookY, lookX) : detAtan2(at.b, at.a);
        const points = [at.tx, at.ty];
        for (let part = -8; part <= 8; part++) {
          const angle = facing + (sightAngle * part) / 8;
          points.push(at.tx + detCos(angle) * sightRange, at.ty + detSin(angle) * sightRange);
        }
        out.path(points, true, style);
      }
      if (!senses.known) continue;
      out.line(at.tx, at.ty, senses.lastX, senses.lastY, style);
      out.circle(senses.lastX, senses.lastY, 4, { ...style, fill: true });
    }
  };
}

function drawSquads(app: App): (out: DebugDraw) => void {
  const { world } = app;
  const query = world.query(Read(SquadMember), Read(GlobalTransform2D));
  const [member, at] = query.cursors;
  return (out) => {
    for (let i = 0, n = query.count(); i < n; i++) {
      query.seek(i);
      if (member.turn !== 0) out.circle(at.tx, at.ty, 10, { color: ALERT, width: 2 });
      else if (app.stepIndex <= member.askEnd && member.asks !== 0) {
        out.circle(at.tx, at.ty, 10, { color: WAITING });
      }
      const { around } = member;
      if (around === NULL_ENTITY || !world.has(around, GlobalTransform2D)) continue;
      const x = world.getField(around, GlobalTransform2D, "tx") + member.placeX;
      const y = world.getField(around, GlobalTransform2D, "ty") + member.placeY;
      out.circle(x, y, 3, { color: PLACE });
      out.line(at.tx, at.ty, x, y, { color: PLACE, alpha: 0.5 });
    }
  };
}

function squadRows(app: App, entity: EntityId): DebugRow[] {
  const { world } = app;
  if (!world.has(entity, SquadMember)) return [];
  const { turn, turnEnd, asks, askedAt, askEnd } = world.get(entity, SquadMember);
  if (turn !== 0) {
    const value = `${TURNS[turn - 1]}, ${turnEnd - app.stepIndex} steps left`;
    return [{ name: "has a turn", value, state: "good" }];
  }
  if (asks === 0 || app.stepIndex > askEnd) return [];
  const value = `${TURNS[asks - 1]}, for ${app.stepIndex - askedAt} steps`;
  return [{ name: "waits for a turn", value, state: "busy" }];
}

/**
 * About a picked agent: its turn, the last result of every node, and what the options of utility nodes score now.
 * While it is on: what agents see and remember (red: in view), who has a turn (red) or waits for one, the places around
 * targets, and why the agent picked last changed its mind.
 */
export const aiDebug: DebugLayer = {
  name: "ai",
  create(app) {
    const ai = app.tryGet(Ai);
    if (!ai) return undefined;
    const { world } = app;
    const parts = app.plugins.includes("transform")
      ? [...(app.plugins.includes("perception") ? [drawSenses(app)] : []), drawSquads(app)]
      : [];
    let isOn = false;
    let picked: { readonly entity: EntityId; readonly log: ThoughtLog } | undefined;
    const forget = () => {
      picked?.log.stop();
      picked = undefined;
    };
    return {
      draw(out) {
        for (const part of parts) part(out);
      },
      watch() {
        isOn = true;
        return {
          rows: () => (picked ? changesOf(picked.log.thoughts) : []),
          stop() {
            isOn = false;
            forget();
          },
        };
      },
      describe(entity) {
        if (!world.has(entity, AiAgent)) return [];
        if (isOn && picked?.entity !== entity) {
          forget();
          picked = { entity, log: ai.watch(entity) };
        }
        return [...squadRows(app, entity), ...ai.explain(entity).map(nodeRow)];
      },
    };
  },
};
