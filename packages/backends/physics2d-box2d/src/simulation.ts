import type { EntityId, World } from "@takten/ecs";
import { ContactBegin2D, ContactEnd2D, Physics2DSettings } from "@takten/physics2d";
import type { BodyMass, Colliders, StaticGround } from "@takten/physics2d/queries";

import { BodySync } from "./bodySync";
import { ColliderSync } from "./colliderSync";
import { GroundSync } from "./groundSync";
import type { Image } from "./image";
import { JointSync } from "./jointSync";
import type { Native } from "./native";
import { Sensors } from "./sensors";

const EVENT_WORDS = 10;

/** Brings the instance up to date with the components, steps it and writes the results back. */
export class Simulation {
  private readonly settings;
  private readonly colliderSync;
  private readonly bodySync;
  private readonly jointSync;
  private readonly sensors;
  private readonly groundSync;
  private syncedLoadCount = 0;

  constructor(
    private readonly world: World,
    colliders: Colliders,
    masses: BodyMass,
    ground: StaticGround,
    private readonly native: Native,
    private readonly image: Image,
  ) {
    this.settings = world.resource(Physics2DSettings);
    this.colliderSync = new ColliderSync(world, native, colliders);
    this.bodySync = new BodySync(world, native, colliders, this.colliderSync, masses);
    this.jointSync = new JointSync(world, native, colliders, this.bodySync);
    this.groundSync = new GroundSync(native, ground);
    this.sensors = new Sensors(
      world,
      colliders,
      ground,
      masses,
      this.colliderSync,
      this.bodySync,
      this.jointSync,
    );
  }

  step(dt: number): void {
    try {
      this.run(dt);
    } catch (error) {
      // The instance is somewhere in the middle: the next step starts from the last state that was saved.
      this.image.discard();
      throw error;
    }
  }

  private run(dt: number): void {
    const { bodySync, colliderSync, image, jointSync, native, sensors, settings } = this;
    const { gravityX, gravityY, substeps, unitsPerMeter } = settings;
    // Box2D has 32 bits for them.
    const units = Math.fround(unitsPerMeter);
    if (substeps < 1 || !(units > 0) || units === Infinity) {
      throw new Error(
        `[physics2d] Physics2DSettings needs substeps >= 1 and unitsPerMeter > 0, got ${substeps} and ${unitsPerMeter}`,
      );
    }
    if (!Number.isFinite(Math.fround(gravityX)) || !Number.isFinite(Math.fround(gravityY))) {
      throw new Error(
        `[physics2d] gravityX and gravityY of Physics2DSettings have to be finite, got ${gravityX} and ${gravityY}`,
      );
    }
    colliderSync.gather();
    bodySync.gather();
    jointSync.gather();
    sensors.gather();
    let result: number;
    do {
      // Nothing is written to the components before the step counts: a repeated one needs the same input.
      image.loadIfRestored();
      const restored = image.loadCount !== this.syncedLoadCount;
      this.syncedLoadCount = image.loadCount;
      this.sync(dt, restored);
      result = native.call.step(substeps);
      if (result === -1) image.discard();
    } while (result === -1);
    if (result === -2) {
      const { ioFloats, ioWords } = native;
      throw new Error(
        `[physics2d-box2d] entity ${ioWords[0]} moved ${ioFloats[2]} units in one step, at ${ioFloats[1]} units per second`,
      );
    }
    if (result === -3) {
      throw new Error(
        `[physics2d-box2d] entity ${native.ioWords[0]} got out of all bounds in this step: its velocity is not a number, or it turned too far. Joints with anchors far from their bodies do that (see Joint2D), and friction or restitution far above 1`,
      );
    }
    const ioWords = native.ioWords;
    const moved = ioWords[0]!;
    const events = ioWords[1]!;
    const joints = ioWords[2]!;
    const pairs = sensors.exchange(native);
    image.save();

    const output = native.call.output_ptr() / 4;
    bodySync.writeBack(native.words.subarray(output, output + moved));
    const firstJoint = output + moved + EVENT_WORDS * events;
    jointSync.finish(firstJoint, joints);
    this.emitContacts(output + moved, events);
    sensors.emit(pairs);
  }

  private sync(dt: number, restored: boolean): void {
    const { bodySync, colliderSync, jointSync, native, sensors, settings } = this;
    const { gravityX, gravityY, sleepTime, unitsPerMeter } = settings;
    jointSync.removeOld(restored);
    colliderSync.removeOld(restored);
    bodySync.removeOld(restored);
    if (native.call.set_units(unitsPerMeter) === 0) {
      throw new Error(
        "[physics2d-box2d] Physics2DSettings.unitsPerMeter cannot change while there are bodies",
      );
    }
    this.groundSync.update(unitsPerMeter);
    native.call.begin_sync(gravityX, gravityY, sleepTime, dt);
    bodySync.addAndPlace(sleepTime);
    colliderSync.add();
    bodySync.setUp(sensors.fieldOf, sensors.hasFields);
    jointSync.addAndUpdate();
  }

  private emitContacts(from: number, count: number): void {
    const { floats, words } = this.native;
    for (let k = 0, at = from; k < count; k++, at += EVENT_WORDS) {
      const event = this.world.events.alloc(words[at] === 0 ? ContactBegin2D : ContactEnd2D);
      event.a = words[at + 1] as EntityId;
      event.b = words[at + 2] as EntityId;
      event.bodyA = words[at + 3] as EntityId;
      event.bodyB = words[at + 4] as EntityId;
      event.tagA = words[at + 5]! & 0xff;
      event.tagB = words[at + 5]! >> 8;
      event.nx = floats[at + 6]!;
      event.ny = floats[at + 7]!;
      event.x = floats[at + 8]!;
      event.y = floats[at + 9]!;
    }
  }
}
