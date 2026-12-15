import type { Cursor, ReadonlyCursor } from "@takten/ecs";

import { AnimationOneShot, MAX_ONE_SHOTS } from "./components";

type Schema = (typeof AnimationOneShot)["schema"];
type Field = keyof Schema;
export type OneShots = Cursor<Schema>;
export type OneShotsView = ReadonlyCursor<Schema>;

const FIELDS = Object.keys(AnimationOneShot.schema) as Field[];

export const oneShotCount = (o: OneShotsView): number => {
  let n = 0;
  while (n < MAX_ONE_SHOTS && o.clip.get(n) !== 0) n++;
  return n;
};

const copy = (o: OneShots, from: number, to: number): void => {
  for (const field of FIELDS) o[field].set(to, o[field].get(from));
};

export function removeOneShot(o: OneShots, slot: number): void {
  for (let i = slot; i < MAX_ONE_SHOTS - 1; i++) copy(o, i + 1, i);
  // Free slots are all zero, or equal states would have different hashes.
  for (const field of FIELDS) o[field].set(MAX_ONE_SHOTS - 1, 0);
}

/** The one that gives way first: the lowest priority, then the oldest. */
function weakest(o: OneShotsView): number {
  let found = 0;
  for (let i = 1; i < MAX_ONE_SHOTS; i++) {
    const [a, b] = [o.priority.get(i), o.priority.get(found)];
    if (a < b || (a === b && o.order.get(i) < o.order.get(found))) found = i;
  }
  return found;
}

/**
 * Puts a one-shot into its slot: covering clips before additive ones, so that no clip covers what another one adds,
 * then by priority, then the newest last. A clip that already plays starts again, and one that has ended makes room.
 */
export function startOneShot(
  o: OneShots,
  shot: Readonly<Record<Exclude<Field, "order">, number>>,
): void {
  for (let i = oneShotCount(o) - 1; i >= 0; i--) {
    if (o.clip.get(i) === shot.clip || o.ended.get(i) === 1) removeOneShot(o, i);
  }
  if (oneShotCount(o) === MAX_ONE_SHOTS) {
    const slot = weakest(o);
    if (o.priority.get(slot) > shot.priority) return;
    removeOneShot(o, slot);
  }
  let order = 1;
  for (let i = 0; i < oneShotCount(o); i++) order = Math.max(order, o.order.get(i) + 1);
  let at = oneShotCount(o);
  for (; at > 0; at--) {
    const below = o.additive.get(at - 1) - shot.additive || o.priority.get(at - 1) - shot.priority;
    if (below <= 0) break;
    copy(o, at - 1, at);
  }
  const started = { ...shot, order };
  for (const field of FIELDS) o[field].set(at, started[field]);
}
