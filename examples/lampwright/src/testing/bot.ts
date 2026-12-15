import { Read, With, type EntityId } from "@takten/ecs";
import type { App } from "@takten/core";
import { detHypot } from "@takten/math";
import { Navigation } from "@takten/navigation";
import { Transform2D } from "@takten/transform";

import { Foe, FoeKind, FoePhase, Gate, Hero, Lamp, Run, Stage, Vital } from "../components";

interface Point {
  readonly x: number;
  readonly y: number;
}

const KEYS = { left: "KeyA", right: "KeyD", up: "KeyW", down: "KeyS" } as const;
const FIGHT_WITHIN = 430;

/**
 * Plays the game through its keys: fights what comes close, lights the next lamp, walks through the gate. It only reads
 * the World. Call the result before every frame.
 */
export function createBot(app: App, press: (code: string, down: boolean) => void): () => void {
  const { world } = app;
  const held = new Set<string>();
  const set = (code: string, down: boolean) => {
    if (held.has(code) === down) return;
    if (down) held.add(code);
    else held.delete(code);
    press(code, down);
  };
  const tap = (code: string, every: number) => set(code, app.stepIndex % every === 0);
  const heroes = world.query(Read(Transform2D), With(Hero));
  const foes = world.query(Read(Foe), Read(Vital), Read(Transform2D));
  const lamps = world.query(Read(Lamp), Read(Transform2D));
  const gates = world.query(With(Gate), Read(Transform2D));

  const steer = (from: Point, to: Point, reach: number) => {
    const path = app
      .get(Navigation)
      .findPath(from.x, from.y, to.x, to.y, { radius: 22, partial: true });
    const next = path?.points.find((p) => detHypot(p.x - from.x, p.y - from.y) > 14) ?? to;
    const dx = next.x - from.x;
    const dy = next.y - from.y;
    const length = detHypot(dx, dy) || 1;
    const stop = detHypot(to.x - from.x, to.y - from.y) < reach;
    set(KEYS.left, !stop && dx / length < -0.38);
    set(KEYS.right, !stop && dx / length > 0.38);
    set(KEYS.up, !stop && dy / length < -0.38);
    set(KEYS.down, !stop && dy / length > 0.38);
  };

  return () => {
    const run = world.resource(Run);
    // Presses the button that has the focus.
    tap("Enter", run.stage === Stage.title || run.stage === Stage.fallen ? 40 : Infinity);
    if (run.stage !== Stage.playing || heroes.count() === 0) {
      for (const code of [...Object.values(KEYS), "Space", "ShiftLeft"]) set(code, false);
      return;
    }
    const { x, y } = world.get(heroes.first(), Transform2D);
    const me = { x, y };

    let nearest:
      { e: EntityId; at: Point; distance: number; danger: boolean; kind: number } | undefined;
    foes.each((e, foe, vital, at) => {
      if (vital.hp === 0) return;
      const distance = detHypot(at.x - x, at.y - y);
      if (nearest && distance >= nearest.distance) return;
      const danger = foe.phase === FoePhase.windup && foe.left < 12;
      nearest = { e, at: { x: at.x, y: at.y }, distance, danger, kind: foe.kind };
    });

    if (nearest && nearest.distance < FIGHT_WITHIN) {
      const { at, distance, danger, kind } = nearest;
      const dodge = danger && distance < (kind === FoeKind.snuffer ? 225 : 260);
      // Away from a slam, aside from a dive.
      const away =
        kind === FoeKind.snuffer ? { x: x - at.x, y: y - at.y } : { x: at.y - y, y: x - at.x };
      steer(me, dodge ? { x: x + away.x, y: y + away.y } : at, dodge ? 0 : 60);
      tap("ShiftLeft", dodge ? 3 : Infinity);
      tap("Space", !dodge && distance < 130 ? 4 : Infinity);
      return;
    }
    tap("ShiftLeft", Infinity);

    let goal: { at: Point; distance: number } | undefined;
    lamps.each((_e, lamp, at) => {
      const distance = detHypot(at.x - x, at.y - y);
      if (!lamp.lit && (!goal || distance < goal.distance))
        goal = { at: { x: at.x, y: at.y }, distance };
    });
    if (goal) {
      steer(me, goal.at, 70);
      tap("Space", goal.distance < 110 ? 5 : Infinity);
      return;
    }
    tap("Space", Infinity);
    gates.each((_gate, at) => steer(me, { x: at.x, y: at.y + 30 }, 0));
  };
}
