import type { App } from "@takten/core";
import type { Physics2DDevice } from "@takten/physics2d";
import { Physics2DQueries } from "@takten/physics2d/queries";

import type { Image } from "./image";
import type { Native } from "./native";
import { Simulation } from "./simulation";

/** Queries, forces and mass come from the components, as in every backend; only the step is Box2D's. */
export class Box2DPhysics2D extends Physics2DQueries implements Physics2DDevice {
  // Box2D 3.2: b2DefaultWorldDef.maximumLinearSpeed and B2_MAX_ROTATION in the velocity solver.
  readonly kinematicLimits = { metersPerSecond: 400, radiansPerStep: Math.PI / 4 };
  private readonly simulation: Simulation;

  constructor(
    app: App,
    readonly native: Native,
    readonly image: Image,
  ) {
    super(app);
    this.simulation = new Simulation(
      app.world,
      this.colliders,
      this.masses,
      this.ground,
      native,
      image,
    );
  }

  step(dt: number): void {
    this.simulation.step(dt);
  }
}
