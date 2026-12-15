import type { EntityId } from "@takten/ecs";
import type { App } from "@takten/core";
import { Render, type DebugLayer, type DebugLayerParts, type DebugRow } from "@takten/render";

/** A layer that this App has something to show for, with its switch. */
export class LayerSwitch {
  private watching: ReturnType<NonNullable<DebugLayerParts["watch"]>> | undefined;
  private on = false;

  constructor(
    readonly name: string,
    readonly parts: DebugLayerParts,
  ) {}

  /** False for layers that only describe entities: there is nothing to turn on. */
  get switchable(): boolean {
    return this.parts.draw !== undefined || this.parts.watch !== undefined;
  }

  get enabled(): boolean {
    return this.on;
  }

  set enabled(on: boolean) {
    if (on === this.on) return;
    this.on = on;
    if (on) this.watching = this.parts.watch?.();
    else {
      this.watching?.stop();
      this.watching = undefined;
    }
  }

  /** What it shows in a panel while it is on. */
  rows(): readonly DebugRow[] {
    return this.watching?.rows() ?? [];
  }
}

export function createLayers(app: App, layers: readonly DebugLayer[]): LayerSwitch[] {
  const names = new Set<string>();
  return layers.flatMap((layer) => {
    if (names.has(layer.name)) throw new Error(`[debug] two layers are named "${layer.name}"`);
    names.add(layer.name);
    const parts = layer.create(app);
    return parts ? [new LayerSwitch(layer.name, parts)] : [];
  });
}

export function drawLayers(app: App, layers: readonly LayerSwitch[]): void {
  const { debug } = app.get(Render);
  for (const layer of layers) if (layer.enabled) layer.parts.draw?.(debug);
}

/** What the layers say about an entity, without those that say nothing. */
export const describeWith = (layers: readonly LayerSwitch[], entity: EntityId) =>
  layers
    .map(({ name, parts }) => ({ name, rows: parts.describe?.(entity) ?? [] }))
    .filter(({ rows }) => rows.length > 0);
