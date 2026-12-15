import type { World } from "@takten/ecs";
import { Physics2DSettings } from "@takten/physics2d";
import type { BodyMass, Colliders } from "@takten/physics2d/queries";

import { Activity } from "./activity";
import { Bodies } from "./bodies";
import type { ContactCache } from "./contactCache";
import { emitContactEvents } from "./contactEvents";
import { Contacts } from "./contacts";
import { Joints } from "./joints";
import { Effects } from "./effects";
import { CONTACT_REACH, GroundPlanes } from "./groundPlanes";
import { Narrowphase } from "./narrowphase";
import type { SlotState } from "./slotState";
import { ContactSolver } from "./solver";
import { Tunnelling } from "./tunnelling";

export class Simulation {
  private readonly world: World;
  private readonly colliders: Colliders;
  private readonly cache: ContactCache;
  private readonly bodies: Bodies;
  private readonly contacts: Contacts;
  private readonly activity: Activity;
  private readonly joints: Joints;
  private readonly effects: Effects;
  private readonly solver = new ContactSolver();
  private readonly planes: GroundPlanes;
  private readonly narrowphase: Narrowphase;
  private readonly tunnelling: Tunnelling;
  private readonly settings;

  constructor(
    world: World,
    colliders: Colliders,
    masses: BodyMass,
    cache: ContactCache,
    state: SlotState,
  ) {
    this.world = world;
    this.colliders = colliders;
    this.cache = cache;
    this.bodies = new Bodies(world, colliders, masses);
    this.contacts = new Contacts(cache.capacity);
    this.planes = new GroundPlanes(colliders.hulls, cache.capacity, world.maxEntities);
    this.joints = new Joints(world, colliders);
    this.effects = new Effects(world, colliders);
    this.activity = new Activity(world, colliders, cache, state, this.joints, this.effects);
    this.narrowphase = new Narrowphase(
      world,
      colliders,
      cache,
      this.contacts,
      this.bodies,
      this.solver,
      this.planes,
      this.activity,
      this.effects,
    );
    this.tunnelling = new Tunnelling(world, colliders, this.bodies, this.activity, this.planes);
    this.settings = world.resource(Physics2DSettings);
  }

  step(dt: number): void {
    const { bodies, cache, colliders, contacts, joints, solver, settings } = this;
    const { substeps, unitsPerMeter } = settings;
    if (substeps < 1 || !(unitsPerMeter > 0)) {
      throw new Error(
        `[physics2d] Physics2DSettings needs substeps >= 1 and unitsPerMeter > 0, got ${substeps} and ${unitsPerMeter}`,
      );
    }
    const h = dt / substeps;
    const reach = CONTACT_REACH * unitsPerMeter;

    colliders.refreshAll(reach);
    joints.gather();
    this.effects.gather();
    this.activity.prepare(reach);
    bodies.gather(h, settings.gravityX, settings.gravityY);
    solver.begin(h, unitsPerMeter, cache.capacity);
    this.planes.begin(unitsPerMeter);
    this.narrowphase.run(dt, reach);
    this.effects.applyAreas(bodies, contacts, h);
    joints.begin(bodies, h);

    for (let i = 0; i < substeps; i++) {
      bodies.integrateVelocities();
      joints.warmStart(bodies);
      solver.warmStart(bodies);
      joints.solve(bodies, true);
      solver.solve(bodies, true);
      bodies.integratePositions(h);
      joints.solve(bodies, false);
      solver.solve(bodies, false);
    }
    solver.bounce(bodies);

    this.tunnelling.run(reach, unitsPerMeter);
    bodies.writeBack();
    joints.finish();
    this.activity.finish(bodies, contacts, solver, dt);
    contacts.findTouching(solver);
    emitContactEvents(this.world, contacts, cache);
    contacts.store(cache, solver);
  }
}
