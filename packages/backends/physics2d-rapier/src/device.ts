import type { App } from "@takten/core";
import type { Physics2DDevice } from "@takten/physics2d";
import { Physics2DQueries } from "@takten/physics2d/queries";

import type { Image } from "./image";
import type { Rapier } from "./rapier";
import { Simulation } from "./simulation";
import type { Slots } from "./slots";

export class RapierPhysics2D extends Physics2DQueries implements Physics2DDevice {
  readonly kinematicLimits = {};
  readonly simulation: Simulation;

  constructor(app: App, rapier: Rapier, image: Image, slots: Slots) {
    super(app);
    this.simulation = new Simulation(
      app.world,
      rapier,
      image,
      slots,
      this.colliders,
      this.masses,
      this.ground,
    );
  }

  step(dt: number): void {
    this.simulation.step(dt);
  }
}
