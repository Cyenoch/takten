import type { App } from "@takten/core";
import { Read, Without, type EntityId, type World } from "@takten/ecs";
import {
  AnimationLayerState3D,
  AnimationBindings,
  AnimationStateMachine,
  AnimationPlayer,
} from "./components";
import type { Animator } from "./animator";
import type { AnimationsApi } from "./library";
import { planLayers, type LayerPlan } from "./layerPlan";
import { lengthOfMotion, loopModeOfState, type Machine } from "./machine";
import { clipTimeAt } from "./time";
import { layerWeights } from "./layers";

export interface LayerStatus3D {
  state: string;
  phase: number;
  weight: number;
  transition: number;
  generation: number;
}
export interface AnimationLayerApi {
  setLayerWeight(actor: EntityId, layer: string, weight: number): void;
  setLayerParameter(
    actor: EntityId,
    layer: string,
    parameter: string,
    value: number | boolean,
  ): void;
  triggerLayer(actor: EntityId, layer: string, trigger: string): void;
  readLayer(actor: EntityId, layer: string, out: LayerStatus3D): boolean;
}
export interface Binding {
  readonly slot: EntityId;
  readonly plan: LayerPlan;
  readonly order: number;
  readonly generation: number;
  readonly actor: EntityId;
}
interface Controller {
  machine: Machine;
  layers: Binding[];
  /** All original slots when the restored binding must be replaced. */
  retired?: EntityId[];
  /** Read-only projection between an asset change and the next World binding pass. */
  preview?: Binding[];
}

export function checkLayerBudget(app: App, world: World, needed: number, actor: EntityId) {
  const defs = world === app.world ? app.components : app.presentationComponents;
  const used = world.componentCount(AnimationLayerState3D);
  const free = (name: string) => {
    const def = defs.get(name)!;
    if (def.storage !== "sparse") throw new Error(name + " must use sparse storage");
    return def.capacity - world.componentCount(def) + used;
  };
  const available = Math.min(
    free("AnimationLayerState3D"),
    free("AnimationStateMachine"),
    world.maxEntities - world.aliveCount + used,
  );
  if (needed > available)
    throw new Error(
      "[animation] actor " +
        actor +
        " requires " +
        needed +
        " additional layer slots, available " +
        available,
    );
}

/** Only the index and immutable dependency plans live here. Every clock and write belongs to this World. */
export class ParallelMachines implements AnimationLayerApi {
  private readonly actors = new Map<EntityId, Controller>();
  private readonly unowned: EntityId[] = [];
  private readonly owners;
  private readonly slots;
  private readonly weights: number[] = [];
  private plans = new WeakMap<Machine, LayerPlan[]>();
  private restored = -1;
  private revision = -1;
  private readonly clipOf = (id: number) => this.library.clipOf(id);
  constructor(
    private readonly app: App,
    private readonly world: World,
    private readonly library: AnimationsApi,
    private readonly animator: Animator,
  ) {
    this.owners = world.query(Read(AnimationStateMachine), Without(AnimationLayerState3D));
    this.slots = world.query(Read(AnimationLayerState3D));
    world.onRemove(AnimationStateMachine, (_, actor) => {
      if (world.has(actor, AnimationLayerState3D)) return;
      this.refresh();
      this.release(actor);
    });
  }
  private release(actor: EntityId) {
    const controller = this.actors.get(actor);
    if (!controller) return;
    this.actors.delete(actor);
    if (controller.retired) {
      // A snapshot from an earlier binding can contain just the trailing slots.
      controller.retired.forEach((slot) => this.world.destroyImmediate(slot));
    } else {
      for (const { slot } of controller.layers) this.world.destroyImmediate(slot);
    }
    this.animator.models.clear(actor);
  }
  private plan(machine: Machine) {
    let plan = this.plans.get(machine);
    if (!plan) {
      plan = planLayers(machine, (id) => this.library.machineOf(id), this.clipOf, true);
      this.plans.set(machine, plan);
    }
    return plan;
  }
  private refresh() {
    const { world, library } = this;
    const stale = this.revision !== library.revision;
    if (stale) {
      this.plans = new WeakMap();
      this.revision = library.revision;
    }
    if (this.restored === world.restoreCount) {
      if (stale) {
        // The next bind needs the old IDs and machine identities to migrate or release all slots.
        for (const controller of this.actors.values()) {
          const first = controller.layers[0];
          if (!first) continue;
          const base = world.getField(first.slot, AnimationLayerState3D, "base");
          const plans = this.plan(library.machineOf(base));
          controller.preview = controller.layers.flatMap((binding, i) => {
            const plan = plans[i];
            return plan &&
              plan.handle === binding.plan.handle &&
              plan.source.id === binding.plan.source.id
              ? [{ ...binding, plan }]
              : [];
          });
        }
      }
      return;
    }
    this.actors.clear();
    this.unowned.length = 0;
    // Packed rows can arrive out of order. Keep every restored ID until its plan is resolved.
    this.slots.each((slot, { base, actor, layer }) => {
      if (!world.has(actor, AnimationStateMachine)) {
        this.unowned.push(slot);
        return;
      }
      let controller = this.actors.get(actor);
      if (!controller) {
        controller = { machine: library.machineOf(base), layers: [], retired: [] };
        this.actors.set(actor, controller);
      }
      controller.retired![layer] = slot;
    });
    for (const [actor, controller] of this.actors) {
      const slots = controller.retired!;
      const plans = this.plan(controller.machine);
      for (let layer = 0; layer < slots.length; layer++) {
        const slot = slots[layer];
        const plan = plans[layer];
        if (
          !slot ||
          !plan ||
          world.getField(slot, AnimationStateMachine, "machine") !== plan.handle
        )
          break;
        const generation = world.getField(slot, AnimationLayerState3D, "generation");
        controller.layers.push({ slot, plan, actor, order: layer + 1, generation });
      }
      if (controller.layers.length === slots.length) delete controller.retired;
    }
    this.restored = world.restoreCount;
  }
  /** Plan the whole World before allocating a single slot or advancing a clock. */
  bind() {
    this.refresh();
    const { world, owners } = this;
    let needed = 0;
    const [m] = owners.cursors;
    const pending: { actor: EntityId; base: number; machine: Machine; plans: LayerPlan[] }[] = [];
    for (let i = 0, n = owners.count(); i < n; i++) {
      const actor = owners.seek(i);
      if (world.has(actor, AnimationPlayer))
        throw new Error(
          "[animation] entity " +
            actor +
            " has an AnimationPlayer and an AnimationStateMachine; use one",
        );
      const current = this.actors.get(actor);
      const machine = m.machine ? this.library.peekMachine(m.machine) : undefined;
      if (!machine && m.machine && current)
        throw new Error(
          "[animation] actor " + actor + " replacement machine " + m.machine + " is unavailable",
        );
      if (!machine?.layers?.length) {
        if (current) pending.push({ actor, base: 0, machine: current.machine, plans: [] });
        continue;
      }
      this.animator.models.checkMachine(actor, machine);
      const plans = this.plan(machine);
      needed += plans.length;
      checkLayerBudget(this.app, world, needed, actor);
      if (
        current?.machine === machine &&
        !current.retired &&
        current.layers.length === plans.length &&
        current.layers.every((b, i) => b.plan === plans[i])
      )
        continue;
      pending.push({ actor, base: m.machine, machine, plans });
    }
    // Reads can refresh the index too. Only reclaim slots after the whole bind has passed validation.
    if (this.unowned.length) {
      for (const slot of this.unowned) world.destroyImmediate(slot);
      this.unowned.length = 0;
    }
    for (const { actor, machine, plans } of pending) {
      const current = this.actors.get(actor);
      if (
        current &&
        (current.retired ||
          current.machine.name !== machine.name ||
          current.layers.length !== plans.length ||
          !plans.length ||
          current.layers.some(
            (b, i) =>
              b.plan.handle !== plans[i]?.handle || b.plan.source.id !== plans[i]?.source.id,
          ))
      )
        this.release(actor);
    }
    for (const { actor, base, machine, plans } of pending) {
      if (!plans.length) continue;
      const old = this.actors.get(actor);
      if (old) {
        const replaced =
          old.machine !== machine ||
          old.layers.some((b, i) => b.plan.machine !== plans[i]!.machine);
        const generation = replaced
          ? ++world.resource(AnimationBindings).generation
          : old.layers[0]!.generation;
        old.machine = machine;
        delete old.preview;
        old.layers = old.layers.map((b, i) => {
          const plan = plans[i]!;
          if (replaced) {
            world.mutate(b.slot, AnimationLayerState3D, (data) => {
              data.generation = generation;
              data.crossing = data.baseCrossing = 0;
              if (
                typeof plan.source.weight === "number" &&
                plan.source.weight !== b.plan.source.weight
              )
                data.weight = plan.source.weight;
            });
            world.setField(b.slot, AnimationStateMachine, "speed", plan.source.speed);
          }
          return { ...b, generation, plan };
        });
        continue;
      }
      const generation = ++world.resource(AnimationBindings).generation;
      const layers = plans.map((plan, layer) => {
        const slot = world.spawn();
        const { speed, weight } = plan.source;
        world.add(slot, AnimationLayerState3D, {
          base,
          actor,
          layer,
          weight: typeof weight === "number" ? weight : 1,
          generation,
        });
        world.add(slot, AnimationStateMachine, { machine: plan.handle, speed });
        world.mutate(slot, AnimationStateMachine, (m) => this.animator.prepareMachine(actor, m));
        return { slot, plan, actor, order: layer + 1, generation };
      });
      this.actors.set(actor, { machine, layers });
    }
  }
  of(actor: EntityId) {
    this.refresh();
    const controller = this.actors.get(actor);
    const layers = controller?.preview ?? controller?.layers;
    return layers?.length ? layers : undefined;
  }
  weight(b: Binding) {
    if (b.plan.parameter < 0) return this.world.getField(b.slot, AnimationLayerState3D, "weight");
    return this.world.read(b.actor, AnimationStateMachine, (m) =>
      m.running === m.machine
        ? m.parameters.get(b.plan.parameter)
        : (this.actors.get(b.actor)!.machine.parameters[b.plan.source.weight] as number),
    );
  }
  private write(actor: EntityId, layer: string, operation: string) {
    const where = "[animation] " + operation + " actor " + actor + " layer " + layer + ": ";
    if (this.world === this.app.world && !this.app.isStepping)
      throw new Error(where + "simulation writes require a fixed step");
    let binding = this.lookup(actor, layer);
    if (!binding) {
      this.bind();
      binding = this.lookup(actor, layer);
    }
    if (!binding) throw new Error(where + "missing binding");
    return binding;
  }
  private lookup(actor: EntityId, layer: string) {
    if (!this.world.isActive(actor)) return;
    const layers = this.of(actor);
    if (
      !layers ||
      this.world.getField(actor, AnimationStateMachine, "machine") !==
        this.world.getField(layers[0]!.slot, AnimationLayerState3D, "base")
    )
      return;
    return layers.find((b) => b.plan.source.id === layer);
  }
  setLayerWeight(actor: EntityId, layer: string, weight: number) {
    const b = this.write(actor, layer, "setLayerWeight");
    if (b.plan.parameter >= 0 || typeof weight !== "number" || !(weight >= 0 && weight <= 1))
      throw new Error(
        "[animation] setLayerWeight actor " +
          actor +
          " layer " +
          layer +
          " requires a literal weight in [0, 1]",
      );
    if (Object.is(this.world.getField(b.slot, AnimationLayerState3D, "weight"), weight)) return;
    this.world.setField(b.slot, AnimationLayerState3D, "weight", weight);
    this.animator.models.invalidateLayers(actor);
  }
  setLayerParameter(actor: EntityId, layer: string, name: string, value: number | boolean) {
    const b = this.write(actor, layer, "setLayerParameter");
    const machine = b.plan.machine;
    if (
      (typeof value !== "boolean" && typeof value !== "number") ||
      typeof machine.parameters[name] !== typeof value ||
      !Number.isFinite(Number(value))
    )
      throw new Error(
        "[animation] setLayerParameter actor " +
          actor +
          " layer " +
          layer +
          " invalid parameter " +
          name,
      );
    const index = machine.parameterNames.indexOf(name);
    const next = Number(value);
    this.world.mutate(b.slot, AnimationStateMachine, (m) => {
      if (Object.is(m.parameters.get(index), next)) return;
      m.parameters.set(index, next);
      this.animator.models.parameterChanged(actor, machine, index, b.slot);
    });
  }
  triggerLayer(actor: EntityId, layer: string, trigger: string) {
    const b = this.write(actor, layer, "triggerLayer");
    if (b.plan.machine.parameters[trigger] !== "trigger")
      throw new Error(
        "[animation] triggerLayer actor " +
          actor +
          " layer " +
          layer +
          " unknown trigger " +
          trigger,
      );
    this.world.mutate(b.slot, AnimationStateMachine, (m) =>
      m.parameters.set(b.plan.machine.parameterNames.indexOf(trigger), 1),
    );
  }
  readLayer(actor: EntityId, layer: string, out: LayerStatus3D) {
    const b = this.lookup(actor, layer);
    if (!b) return false;
    const { machine } = b.plan;
    this.world.read(b.slot, AnimationStateMachine, (m) => {
      const top = m.depth - 1;
      const state = machine.states[m.source.get(top)]!;
      const length = lengthOfMotion(state.motion, this.clipOf);
      out.state = state.name;
      out.phase =
        clipTimeAt(m.time.get(top), length, loopModeOfState(machine, state, this.clipOf)) / length;
      out.transition = layerWeights(m, this.weights)[top]!;
    });
    out.weight = this.weight(b);
    out.generation = b.generation;
    return true;
  }
}
