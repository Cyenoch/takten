import { entitySlot, type EntityId, type SlotIndex, type World } from "@takten/ecs";
import { Collider2D, SensorEnter2D, SensorExit2D } from "@takten/physics2d";
import type { Colliders, StaticGround } from "@takten/physics2d/queries";

import type { Image } from "./image";
import type { Simulated } from "./simulated";

/** Sensor, other, their tags, their bodies, then as floats normal and point. */
const PAIR_WORDS = 9;

interface Overlap {
  readonly sensor: EntityId;
  readonly other: EntityId;
  readonly sensorTag: number;
  readonly otherTag: number;
  readonly sensorBody: EntityId;
  readonly otherBody: EntityId;
  /** From the sensor to the other. */
  readonly nx: number;
  readonly ny: number;
  readonly x: number;
  readonly y: number;
}

/**
 * Sensors of moving bodies in static ground, and moving bodies in sensors of the ground. Not from Rapier: the ground has
 * only outlines there, and a sensor can be inside of them. The pairs of the last step are in the state.
 */
export class GroundOverlaps {
  private readonly c;
  private before: Overlap[] = [];
  private now: Overlap[] = [];

  constructor(
    private readonly world: World,
    private readonly simulated: Simulated,
    private readonly colliders: Colliders,
    private readonly ground: StaticGround,
    private readonly image: Image,
  ) {
    this.c = world.readColumns(Collider2D);
  }

  /** At the places from before the step. Returns what has to be in the image, where those of the last step still are. */
  update(): Uint8Array {
    this.before = read(this.image.overlaps);
    this.now = this.find();
    return write(this.now);
  }

  emit(): void {
    const names = (overlaps: readonly Overlap[]) => new Set(overlaps.map(nameOf));
    const [before, now] = [names(this.before), names(this.now)];
    for (const overlap of this.before) {
      if (!now.has(nameOf(overlap))) Object.assign(this.world.events.alloc(SensorExit2D), overlap);
    }
    for (const overlap of this.now) {
      if (!before.has(nameOf(overlap)))
        Object.assign(this.world.events.alloc(SensorEnter2D), overlap);
    }
  }

  private find(): Overlap[] {
    const { c, colliders, ground, simulated, world } = this;
    const { slots } = simulated;
    const { chunks, hasSensors } = ground;
    if (chunks.length === 0) return [];
    const isWanted = (slot: number) =>
      (c.isSensor[slot] === 1 || hasSensors) && simulated.moves(slot);
    if (!slots.colliderEntity.some((entity, slot) => entity !== 0 && isWanted(slot))) return [];
    colliders.refresh();
    const found: Overlap[] = [];
    for (let e = 0; e < colliders.entities; e++) {
      const slot = colliders.entitySlots[e]!;
      if (!isWanted(slot)) continue;
      const isSensor = c.isSensor[slot] === 1;
      const entity = world.entityAtSlot(slot as SlotIndex);
      const body = slots.owner[slot]! as EntityId;
      for (const { owner, tag, ...where } of ground.sensed(colliders, e)) {
        found.push({
          sensor: isSensor ? entity : owner,
          other: isSensor ? owner : entity,
          sensorTag: isSensor ? 0 : tag,
          otherTag: isSensor ? tag : 0,
          sensorBody: isSensor ? body : owner,
          otherBody: isSensor ? owner : body,
          ...where,
        });
      }
    }
    return found.sort(
      (a, b) =>
        entitySlot(a.sensor) - entitySlot(b.sensor) ||
        entitySlot(a.other) - entitySlot(b.other) ||
        a.sensorTag - b.sensorTag ||
        a.otherTag - b.otherTag,
    );
  }
}

const nameOf = ({ other, otherTag, sensor, sensorTag }: Overlap): string =>
  `${sensor},${sensorTag},${other},${otherTag}`;

function write(overlaps: readonly Overlap[]): Uint8Array {
  const words = new Uint32Array(overlaps.length * PAIR_WORDS);
  const floats = new Float32Array(words.buffer);
  overlaps.forEach((o, i) => {
    const at = i * PAIR_WORDS;
    words.set([o.sensor, o.other, o.sensorTag | (o.otherTag << 8), o.sensorBody, o.otherBody], at);
    floats.set([o.nx, o.ny, o.x, o.y], at + 5);
  });
  return new Uint8Array(words.buffer);
}

function read(bytes: Uint8Array): Overlap[] {
  const { buffer } = bytes.slice();
  const words = new Uint32Array(buffer);
  const floats = new Float32Array(buffer);
  return Array.from({ length: words.length / PAIR_WORDS }, (_, i) => {
    const at = i * PAIR_WORDS;
    return {
      sensor: words[at]! as EntityId,
      other: words[at + 1]! as EntityId,
      sensorTag: words[at + 2]! & 0xff,
      otherTag: words[at + 2]! >> 8,
      sensorBody: words[at + 3]! as EntityId,
      otherBody: words[at + 4]! as EntityId,
      nx: floats[at + 5]!,
      ny: floats[at + 6]!,
      x: floats[at + 7]!,
      y: floats[at + 8]!,
    };
  });
}
