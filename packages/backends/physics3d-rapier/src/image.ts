import { CapacityError } from "@takten/core";
import {
  entitySlot,
  xxHash32Words,
  type EntityId,
  type World,
  type ResizableRawResourceDef,
} from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import {
  validateCharacterController3D,
  type CharacterMotion3D,
  type MotorProfile3D,
  type PhysicsPair3D,
} from "@takten/physics3d";
import { Native, type Bindings } from "./native";
import { type Definitions, type Fields, type Tables } from "./definitions";
import { compare, measuredPair } from "./contacts";
import { motion } from "./step";

export const imageVersion = 6;
const magic = 0x33504400 | imageVersion;
const header = 8;
const pairWords = 12;
const characterWords = 32; // eight vectors, ids, height, flags and normal count
const profileWords = 27; // seven f64 motor fields, six control words and seven f32 settings

// Submitting the next intent may already have changed the Arena jump level.
export interface CommittedProfile extends MotorProfile3D {
  readonly jumpHeld: boolean;
  readonly buffered: number;
  readonly cut: boolean;
}
function invalid(detail: string): never {
  throw new Error(`[physics3d] invalid solver image: ${detail}`);
}

class Cursor {
  readonly words;
  readonly floats;
  readonly view;
  offset = header;
  constructor(readonly bytes: Uint8Array) {
    this.words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    this.floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  write(x: Vec3) {
    this.floats[this.offset++] = x.x;
    this.floats[this.offset++] = x.y;
    this.floats[this.offset++] = x.z;
  }
  read() {
    const x = this.floats[this.offset++]!,
      y = this.floats[this.offset++]!,
      z = this.floats[this.offset++]!;
    if (!Number.isFinite(x + y + z)) invalid("nonfinite vector");
    return { x, y, z };
  }
  private writeDouble(value: number) {
    this.view.setFloat64(this.offset * 4, value, true);
    this.offset += 2;
  }
  writeProfile(profile: CommittedProfile) {
    const { settings: c } = profile;
    this.writeDouble(profile.dt);
    this.writeDouble(profile.acceleration);
    this.writeDouble(profile.braking);
    this.writeDouble(profile.gravity);
    this.writeDouble(profile.generation);
    this.writeDouble(profile.jumpSpeed);
    this.writeDouble(profile.releaseSpeed);
    this.words[this.offset++] = profile.bufferSteps;
    this.words[this.offset++] = profile.graceSteps;
    this.words[this.offset++] = Number(profile.verticalLaunch);
    this.words[this.offset++] = Number(profile.jumpHeld);
    this.words[this.offset++] = profile.buffered;
    this.words[this.offset++] = Number(profile.cut);
    this.floats[this.offset++] = c.skin;
    this.floats[this.offset++] = c.mass;
    this.floats[this.offset++] = c.maxSlope;
    this.floats[this.offset++] = c.minSlide;
    this.floats[this.offset++] = c.stepHeight;
    this.floats[this.offset++] = c.stepWidth;
    this.floats[this.offset++] = c.snap;
  }
  readProfile(id: EntityId): CommittedProfile {
    const next = () => {
      const value = this.view.getFloat64(this.offset * 4, true);
      this.offset += 2;
      if (!Number.isFinite(value)) invalid("nonfinite motor setting");
      return value;
    };
    const dt = next(),
      acceleration = next(),
      braking = next(),
      gravity = next(),
      generation = next(),
      jumpSpeed = next(),
      releaseSpeed = next();
    const bufferSteps = this.words[this.offset++]!;
    const graceSteps = this.words[this.offset++]!;
    const launch = this.words[this.offset++]!;
    const held = this.words[this.offset++]!;
    const buffered = this.words[this.offset++]!;
    const cut = this.words[this.offset++]!;
    if (
      dt <= 0 ||
      acceleration < 0 ||
      braking < 0 ||
      jumpSpeed < 0 ||
      releaseSpeed < 0 ||
      bufferSteps > 65535 ||
      graceSteps > 65535 ||
      buffered > 65536 ||
      launch > 1 ||
      held > 1 ||
      cut > 1 ||
      !Number.isSafeInteger(generation) ||
      generation <= 0
    )
      invalid("motor settings");
    const settings = {
      skin: this.floats[this.offset++]!,
      mass: this.floats[this.offset++]!,
      maxSlope: this.floats[this.offset++]!,
      minSlide: this.floats[this.offset++]!,
      stepHeight: this.floats[this.offset++]!,
      stepWidth: this.floats[this.offset++]!,
      snap: this.floats[this.offset++]!,
    };
    validateCharacterController3D(settings, id);
    return {
      settings,
      dt,
      acceleration,
      braking,
      gravity,
      generation,
      jumpSpeed,
      releaseSpeed,
      bufferSteps,
      graceSteps,
      verticalLaunch: launch === 1,
      jumpHeld: held === 1,
      buffered,
      cut: cut === 1,
    };
  }
  put<S extends Fields>(table: Definitions<S>, handles: Map<EntityId, number>) {
    for (const { id, a, b, values } of table.rows.values()) {
      this.words[this.offset++] = id;
      this.words[this.offset++] = a;
      this.words[this.offset++] = b;
      this.view.setFloat64(this.offset * 4, handles.get(id)!, true);
      this.offset += 2;
      this.floats.set(values, this.offset);
      this.offset += table.width;
    }
  }
  take<S extends Fields>(
    table: Definitions<S>,
    count: number,
    handles: Map<EntityId, number>,
    contains: (h: number, a: EntityId, b: EntityId) => boolean,
    max: number,
  ) {
    const rows: typeof table.rows = new Map();
    const seen = new Set<number>();
    let last = 0;
    for (let i = 0; i < count; i++) {
      const id = this.words[this.offset++]! as EntityId;
      const a = this.words[this.offset++]! as EntityId;
      const b = this.words[this.offset++]! as EntityId;
      const handle = this.view.getFloat64(this.offset * 4, true);
      this.offset += 2;
      if (
        id <= last ||
        !entitySlot(id) ||
        entitySlot(id) > max ||
        !Number.isFinite(handle) ||
        seen.has(handle) ||
        !contains(handle, a, b)
      )
        invalid("handle mapping");
      seen.add(handle);
      last = id;
      rows.set(id, table.restore(id, a, b, this.floats, this.offset));
      this.offset += table.width;
      handles.set(id, handle);
    }
    return rows;
  }
}

interface PackedTablesCache {
  bodies: Tables["bodies"]["rows"];
  colliders: Tables["colliders"]["rows"];
  joints: Tables["joints"]["rows"];
  words: Uint32Array;
}
const packedCache = new WeakMap<Native, PackedTablesCache>();

export function capture(
  world: World,
  image: ResizableRawResourceDef,
  step: number,
  n: Native,
  tables: Tables,
  pairs: PhysicsPair3D[],
  characters: Map<EntityId, CharacterMotion3D>,
  profiles: Map<EntityId, CommittedProfile>,
) {
  const solver = n.serialize();
  const { bodies, colliders, joints } = tables;
  const tableWords =
    bodies.rows.size * (5 + bodies.width) +
    colliders.rows.size * (5 + colliders.width) +
    joints.rows.size * (5 + joints.width);
  const solverStart = header + tableWords;
  const pairsStart = solverStart + Math.ceil(solver.length / 4);
  let words = pairsStart + pairs.length * pairWords + profiles.size * profileWords;
  for (const c of characters.values()) words += characterWords + 3 * c.normals.length;
  const size = words * 4;
  if (size > image.maxByteLength)
    throw new CapacityError({
      owner: "physics3d",
      resource: "image",
      step,
      required: size,
      available: image.maxByteLength,
      capacity: image.maxByteLength,
      unit: "bytes",
      message: `[physics3d] step ${step} needs ${size} bytes, image capacity ${image.maxByteLength} bytes`,
    });
  return () => {
    const bytes = world.resizeRawResource(image, size);
    const out = new Cursor(bytes);
    out.words.set([
      0,
      magic,
      step,
      solver.length,
      bodies.rows.size,
      colliders.rows.size,
      joints.rows.size,
      pairs.length,
    ]);
    const cached = packedCache.get(n);
    if (
      cached &&
      cached.bodies === bodies.rows &&
      cached.colliders === colliders.rows &&
      cached.joints === joints.rows &&
      cached.words.length === tableWords
    ) {
      out.words.set(cached.words, header);
    } else {
      out.put(bodies, n.bodyHandles);
      out.put(colliders, n.colliderHandles);
      out.put(joints, n.jointHandles);
      packedCache.set(n, {
        bodies: bodies.rows,
        colliders: colliders.rows,
        joints: joints.rows,
        words: out.words.slice(header, solverStart),
      });
    }
    // Pad on the left so words counted from the end stay on the same history
    // pages even when contact records change length by a single byte.
    const payloadStart = pairsStart * 4 - solver.length;
    bytes.fill(0, solverStart * 4, payloadStart);
    bytes.set(solver, payloadStart);
    out.words.subarray(solverStart, pairsStart).reverse();
    out.offset = pairsStart;
    for (const pair of pairs) {
      out.words[out.offset++] = pair.a;
      out.words[out.offset++] = pair.b;
      out.words[out.offset++] = pair.bodyA;
      out.words[out.offset++] = pair.bodyB;
      out.words[out.offset++] = pair.sensor ? 1 : pair.point ? 2 : 0;
      if (pair.point) {
        out.write(pair.point);
        out.write(pair.normal!);
        out.floats[out.offset++] = pair.impulse!;
      } else {
        out.words.fill(0, out.offset, out.offset + 7);
        out.offset += 7;
      }
    }
    for (const [id, c] of characters) {
      out.words[out.offset++] = id;
      out.words[out.offset++] = Number(c.grounded);
      out.words[out.offset++] = c.support;
      out.words[out.offset++] = c.supportBody;
      out.write(c.pending);
      out.write(c.velocityDelta);
      out.write(c.displacement);
      out.write(c.requestedCarry);
      out.write(c.carry);
      out.write(c.achieved);
      out.write(c.supportPoint);
      out.write(c.supportNormal);
      out.words[out.offset++] = c.firstContact;
      out.floats[out.offset++] = c.halfHeight;
      out.words[out.offset++] = c.normals.length;
      for (const v of c.normals) out.write(v);
      const profile = profiles.get(id);
      out.words[out.offset++] = Number(profile !== undefined);
      if (profile) out.writeProfile(profile);
    }
    out.words[0] = xxHash32Words(out.words.subarray(1));
  };
}

export function prepare(
  raw: Bindings,
  tables: Tables,
  bytes: Uint8Array,
  tick: number,
  max: number,
) {
  if (bytes.length === 0) {
    // The owner can be disabled before its first step or between commits.
    return {
      native: new Native(raw),
      bodies: new Map(),
      colliders: new Map(),
      joints: new Map(),
      pairs: [],
      characters: new Map(),
      profiles: new Map(),
      step: undefined,
    };
  }
  if (bytes.length < header * 4 || bytes.length % 4) invalid("size");
  const input = new Cursor(bytes.byteOffset % 4 ? bytes.slice() : bytes);
  const w = input.words;
  if (w[1] !== magic)
    invalid(
      `expected image version v${imageVersion}. Regenerate checkpoints and recordings with this build.`,
    );
  if (!w[2] || w[2] > tick || !w[3] || w[0] !== xxHash32Words(w.subarray(1)))
    invalid("step or checksum");
  const end = w.length;
  const solverStart =
    header +
    w[4]! * (5 + tables.bodies.width) +
    w[5]! * (5 + tables.colliders.width) +
    w[6]! * (5 + tables.joints.width);
  const pairsStart = solverStart + Math.ceil(w[3]! / 4);
  if (pairsStart + w[7]! * pairWords > end || w[4]! > max || w[5]! > max || w[6]! > max)
    invalid("record lengths");
  // prepareRawRestore hands the owner an isolated copy of the candidate.
  w.subarray(solverStart, pairsStart).reverse();
  const payloadStart = pairsStart * 4 - w[3]!;
  for (let i = solverStart * 4; i < payloadStart; i++)
    if (input.bytes[i] !== 0) invalid("solver padding");
  const solver = input.bytes.subarray(payloadStart, pairsStart * 4);
  const n = new Native(raw, solver);
  try {
    if (n.bodies.len() !== w[4] || n.colliders.len() !== w[5] || n.joints.len() !== w[6])
      invalid("set sizes");
    const bodies = input.take(
      tables.bodies,
      w[4]!,
      n.bodyHandles,
      (h, a, b) => !a && !b && n.bodies.contains(h),
      max,
    );
    for (const [id, h] of n.bodyHandles) n.bodyIds.set(h, id);
    const colliders = input.take(
      tables.colliders,
      w[5]!,
      n.colliderHandles,
      (h, a, b) =>
        !b &&
        bodies.has(a) &&
        n.colliders.contains(h) &&
        n.colliders.coParent(h) === n.bodyHandles.get(a),
      max,
    );
    for (const [id, h] of n.colliderHandles) {
      n.colliderIds.set(h, id);
      n.owners.set(id, colliders.get(id)!.a);
    }
    const joints = input.take(
      tables.joints,
      w[6]!,
      n.jointHandles,
      (h, a, b) =>
        a !== b &&
        n.joints.contains(h) &&
        n.joints.jointBodyHandle1(h) === n.bodyHandles.get(a) &&
        n.joints.jointBodyHandle2(h) === n.bodyHandles.get(b),
      max,
    );
    input.offset = pairsStart;
    const pairs: PhysicsPair3D[] = [];
    for (let i = 0; i < w[7]!; i++) {
      const a = w[input.offset++]! as EntityId,
        b = w[input.offset++]! as EntityId;
      const bodyA = w[input.offset++]! as EntityId,
        bodyB = w[input.offset++]! as EntityId;
      const flags = w[input.offset++]!;
      const pair = { a, b, bodyA, bodyB, sensor: flags === 1 };
      if (
        a >= b ||
        flags > 2 ||
        n.owners.get(a) !== bodyA ||
        n.owners.get(b) !== bodyB ||
        (i && compare(pairs[i - 1]!, pair) >= 0)
      )
        invalid("contact identities");
      if (flags === 2) {
        pairs.push(
          measuredPair({
            ...pair,
            point: input.read(),
            normal: input.read(),
            impulse: input.floats[input.offset++]!,
          }),
        );
      } else {
        input.offset += 7;
        pairs.push(Object.freeze(pair));
      }
    }
    const characters = new Map<EntityId, CharacterMotion3D>();
    const profiles = new Map<EntityId, CommittedProfile>();
    while (input.offset < end) {
      if (input.offset + characterWords > end) invalid("character size");
      const id = w[input.offset++]! as EntityId;
      const flag = w[input.offset++]!;
      const grounded = flag === 1;
      const support = w[input.offset++]! as EntityId,
        supportBody = w[input.offset++]! as EntityId;
      if (
        flag > 1 ||
        bodies.get(id)?.data.type !== "kinematic" ||
        characters.has(id) ||
        (grounded && n.owners.get(support) !== supportBody)
      )
        invalid("character mapping");
      const pending = input.read(),
        velocityDelta = input.read(),
        displacement = input.read(),
        requestedCarry = input.read(),
        carry = input.read(),
        achieved = input.read(),
        supportPoint = input.read(),
        supportNormal = input.read();
      const firstContact = w[input.offset++]! as EntityId;
      const halfHeight = input.floats[input.offset++]!;
      if (!Number.isFinite(halfHeight) || halfHeight <= 0) invalid("capsule half-height");
      const length = w[input.offset++]!;
      if (input.offset + 3 * length + 1 > end) invalid("character normals");
      const normals = Array.from({ length }, () => input.read());
      const hasProfile = w[input.offset++]!;
      if (hasProfile > 1 || (hasProfile && input.offset + profileWords > end))
        invalid("motor profile");
      if (hasProfile) profiles.set(id, input.readProfile(id));
      characters.set(
        id,
        motion({
          grounded,
          groundSurface: grounded ? colliders.get(support)!.data.surface : 0,
          support,
          supportBody,
          pending,
          velocityDelta,
          displacement,
          requestedCarry,
          carry,
          achieved,
          supportPoint,
          supportNormal,
          firstContact,
          halfHeight,
          normals,
        }),
      );
    }
    return { native: n, bodies, colliders, joints, pairs, characters, profiles, step: w[2] };
  } catch (error) {
    n.free();
    throw error;
  }
}
