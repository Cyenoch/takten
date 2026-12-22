import type { TargetView, View } from "@takten/render";

function describe({ texture, view }: TargetView) {
  return `${view.kind} camera ${view.camera} (target ${texture})`;
}

/** The author sets draw order. Only an earlier writer can supply the current frame. */
export function checkTargetOrder(
  targets: readonly TargetView[],
  reads: (view: View) => Iterable<number>,
): void {
  if (targets.length < 2) return;
  const writers = new Map<number, TargetView>();
  for (const target of targets) {
    const prior = writers.get(target.texture);
    if (prior)
      throw new Error(
        `[render-pixi] duplicate target writers: ${describe(prior)} and ${describe(target)}`,
      );
    writers.set(target.texture, target);
  }

  const path: TargetView[] = [];
  const visited = new Set<TargetView>();
  let forward: string | undefined;
  function visit(target: TargetView) {
    if (visited.has(target)) return;
    const start = path.indexOf(target);
    if (start !== -1) {
      throw new Error(
        `[render-pixi] target cycle: ${[...path.slice(start), target].map(describe).join(" -> ")}`,
      );
    }
    path.push(target);
    for (const handle of reads(target.view)) {
      const source = writers.get(handle);
      if (!source || source === target) continue;
      if (!visited.has(source)) forward ??= `${describe(target)} reads later ${describe(source)}`;
      visit(source);
    }
    path.pop();
    visited.add(target);
  }
  for (const target of targets) visit(target);
  if (forward) throw new Error(`[render-pixi] ${forward}`);
}
