import type { App } from "@takten/core";
import type { Physics2DDevice } from "@takten/physics2d";
import { Physics2DQueries } from "@takten/physics2d/queries";

import type { ContactCache } from "./contactCache";
import { Simulation } from "./simulation";
import type { SlotState } from "./slotState";

export class BuiltinPhysics2D extends Physics2DQueries implements Physics2DDevice {
  private readonly simulation: Simulation;

  constructor(app: App, cache: ContactCache, state: SlotState) {
    super(app);
    this.simulation = new Simulation(app.world, this.colliders, this.masses, cache, state);
  }

  step(dt: number): void {
    this.simulation.step(dt);
  }
}
