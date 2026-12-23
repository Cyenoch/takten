import type { TargetView, View } from "@takten/render";

function describe({ texture, view }: TargetView) {
  return `${view.kind} camera ${view.camera} (target ${texture})`;
}

/** The author sets draw order. Only an earlier writer can supply the current frame. */
export function checkTargetOrder(
  targets: readonly TargetView[],
  reads: (view: View) => Iterable<number>,
  materialReader?: (view: View, handle: number) => string | undefined,
): void {
  if (targets.length < 2 && !materialReader) return;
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
      const chain = [...path.slice(start), target];
      const steps = chain.map((step, index) => {
        const next = chain[index + 1];
        const via = next && materialReader?.(step.view, next.texture);
        return via ? `${describe(step)} via ${via}` : describe(step);
      });
      throw new Error(`[render-pixi] target cycle: ${steps.join(" -> ")}`);
    }
    path.push(target);
    for (const handle of reads(target.view)) {
      const source = writers.get(handle);
      if (!source) continue;
      const reader = materialReader?.(target.view, handle);
      const context = reader ? ` via ${reader}` : "";
      if (source === target) {
        if (reader)
          throw new Error(`[render-pixi] target cycle: ${describe(target)}${context} -> itself`);
        continue;
      }
      if (!visited.has(source))
        forward ??= `${describe(target)}${context} reads later ${describe(source)}`;
      visit(source);
    }
    path.pop();
    visited.add(target);
  }
  for (const target of targets) visit(target);
  if (forward) throw new Error(`[render-pixi] ${forward}`);
}
