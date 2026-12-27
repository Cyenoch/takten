import type { App } from "@takten/core";
import { trackRenderTimeline, type CutawayFocus, type ViewRef } from "@takten/render";

interface Focus extends CutawayFocus {
  amount: number;
}

interface ViewFoci {
  id: string;
  view: ViewRef;
  foci: Focus[];
  current: () => boolean;
}

function key(ref: ViewRef) {
  return [ref.world, ref.entity, ref.seat, ref.destination ?? "canvas"].join("/");
}

export class CutawayFoci {
  private readonly entries = new Map<string, ViewFoci>();
  constructor(protected readonly app: App) {}

  set(view: ViewRef, ...requests: (CutawayFocus | undefined)[]) {
    const id = key(view);
    const entry = this.entries.get(id);
    const prior = entry?.current() ? entry.foci : undefined;
    const foci: Focus[] = [];
    let groups = 0;
    for (const request of requests) {
      if (!request) continue;
      if (
        !Number.isFinite(request.radiusPixels) ||
        request.radiusPixels <= 0 ||
        !Number.isFinite(request.fadeSeconds) ||
        request.fadeSeconds < 0
      )
        throw new Error(
          "[render] cutaway " + id + " requires positive radiusPixels and nonnegative fadeSeconds",
        );
      const bits = request.groups;
      if (!Number.isInteger(bits) || bits === 0 || bits < -0x80000000 || bits > 0xffffffff)
        throw new Error(
          "[render] cutaway " + id + " requires nonzero 32-bit groups, received " + bits,
        );
      const mask = bits >>> 0;
      if (groups & mask)
        throw new Error(
          "[render] cutaway " + id + " has overlapping groups " + ((groups & mask) >>> 0),
        );
      groups |= mask;
      const previous = prior?.find((focus) => focus.groups === mask);
      foci.push({
        ...request,
        groups: mask,
        amount: request.fadeSeconds ? (previous?.amount ?? 0) : 1,
      });
    }
    if (foci.length)
      this.entries.set(id, { id, view: { ...view }, foci, current: trackRenderTimeline(this.app) });
    else this.entries.delete(id);
  }

  resetFade() {
    for (const { foci } of this.entries.values())
      for (const focus of foci) focus.amount = focus.fadeSeconds ? 0 : 1;
  }

  advance(seconds: number) {
    for (const [id, { view, current, foci }] of this.entries) {
      const world = view.world === "game" ? this.app.world : this.app.presentation;
      if (!current() || !world.isAlive(view.entity)) {
        this.entries.delete(id);
        continue;
      }
      for (const focus of foci)
        if (focus.fadeSeconds)
          focus.amount = Math.min(1, focus.amount + seconds / focus.fadeSeconds);
    }
  }

  active(ref: ViewRef) {
    if (!this.entries.size) return;
    const entry = this.entries.get(key(ref));
    return entry?.current() ? entry : undefined;
  }
}
