import { Read, type EntityId, type World } from "@takten/ecs";
import { sampleDrawable3D, WaterDisturber3D } from "@takten/graphics3d";
import { showsLayer, type PhysicalResourceLedger, type View3D } from "@takten/render";
import {
  HalfFloatType,
  Matrix3,
  Matrix4,
  RGFormat,
  Vector3,
  Vector4,
  type Camera,
  type RenderTarget,
  type Texture,
} from "three";
import type { TargetFactory } from "./hiz";
import { bytesOf, ViewAttachments } from "./measure";
import type { PlaneSurface } from "./water";

const size = 256;
const noImpulses: readonly Vector4[] = [];
const perMetre = 16;
const frequency = 60;
const speed = 2;
const cfl = Math.min(0.24, ((speed * perMetre) / frequency) ** 2);
const damping = 0.975;
// A mode decays by sqrt(damping) per tick. After half an 8-bit step of
// remaining amplitude, refresh the field in one pass, even for a long-held view.
const historyTicks = Math.ceil((2 * Math.log(1 / 512)) / Math.log(damping));

interface Contact {
  readonly position: Vector3;
  radius: number;
  strength: number;
  layer: number;
  seen: number;
}

/** Sample each visible entity once, even if different cameras refresh at different rates. */
export class WaterContacts {
  readonly actors = new Map<EntityId, Contact>();
  private readonly query;
  private frame = 0;
  generation = 0;

  constructor(private readonly world: World) {
    this.query = world.query(Read(WaterDisturber3D));
  }

  sample(alpha: number, visible: (entity: EntityId) => boolean) {
    this.frame++;
    this.query.each((entity, data) => {
      if (!visible(entity)) return;
      const pose = sampleDrawable3D(this.world, entity, alpha);
      if (!pose) return;
      const { radius, strength, layer } = data;
      if (!(radius > 0 && Number.isFinite(radius)))
        throw new Error("[render-pixi] entity " + entity + " invalid WaterDisturber3D.radius");
      if (!(strength >= -1 && strength <= 1))
        throw new Error("[render-pixi] entity " + entity + " invalid WaterDisturber3D.strength");
      let actor = this.actors.get(entity);
      if (!actor) {
        actor = { position: new Vector3(), radius, strength, layer, seen: 0 };
        this.actors.set(entity, actor);
      }
      actor.position.set(pose.m03, pose.m13, pose.m23);
      actor.radius = radius;
      actor.strength = strength;
      actor.layer = layer;
      actor.seen = this.frame;
    });
    for (const [id, actor] of this.actors) if (actor.seen !== this.frame) this.actors.delete(id);
  }
}

/** Four matrices hold sixteen simultaneous contacts. More contacts continue without a time step. */
export class RippleStep {
  readonly impulses = [new Matrix4(), new Matrix4(), new Matrix4(), new Matrix4()];
  readonly params = new Vector4();
  readonly shift = new Vector4();

  set(x: number, y: number, advance: boolean, actors: readonly Vector4[], offset: number) {
    const count = Math.min(16, actors.length - offset);
    this.params.set(cfl, damping, Number(advance), count);
    this.shift.set(x, y, 0, 0);
    for (let i = 0; i < count; i++)
      actors[i + offset]!.toArray(this.impulses[i >> 2]!.elements, 4 * (i & 3));
  }
}

export interface RipplePass<T extends RenderTarget> {
  readonly step: RippleStep;
  init(target: T): void;
  draw(source: Texture, destination: T): void;
  dispose(): void;
}

const local = new Vector3();
const position = new Vector3();
const inverse = new Matrix4();
const basis = new Matrix3();

/** One camera-local pair per visible water body. R stores h(t), G stores h(t - dt). */
export class RippleField<T extends RenderTarget> {
  readonly attachments = new ViewAttachments();
  readonly domain = new Vector4();
  // Each World owns its contacts. Two Worlds can issue the same entity ID.
  private readonly previous = new Map<Contact, Vector3>();
  private readonly impulses: Vector4[] = [];
  private readonly touched = new Set<Contact>();
  private readonly orientation = new Matrix3();
  private generation = -1;
  private tick?: number;
  private other: T;
  current: T;

  constructor(Target: TargetFactory<T>, pass: RipplePass<T>) {
    const create = () => {
      const target = new Target(size, size, {
        type: HalfFloatType,
        format: RGFormat,
        depthBuffer: false,
      });
      this.attachments.add("spatial.view.ripples", bytesOf(target.texture));
      return target;
    };
    this.current = create();
    this.other = create();
    // The initial step scrolls the entire old domain out of bounds, leaving only injected impulses.
    pass.init(this.current);
  }

  update(pass: RipplePass<T>, plane: PlaneSurface, camera: Camera, view?: View3D) {
    const water = plane.inputs.water!;
    // Each source increments its generation on restore. Any restore invalidates the shared wake.
    const generation = plane.contacts.reduce((sum, source) => sum + source.generation, 0);
    const tick = Math.floor(water.optics.z * frequency + 1e-6);
    const elapsed = tick - (this.tick ?? tick);
    const reset =
      this.tick === undefined ||
      elapsed < 0 ||
      this.generation !== generation ||
      !this.orientation.equals(water.basis);
    // Expiry discards the old heights but keeps stationary contacts at rest.
    const clear = reset || elapsed >= historyTicks;
    basis.copy(water.basis).transpose();
    local.setFromMatrixPosition(camera.matrixWorld).applyMatrix3(basis);
    const x = Math.round(local.x * perMetre) - size / 2;
    const z = Math.round(local.z * perMetre) - size / 2;
    const dx = clear ? size : x - this.domain.x;
    const dz = clear ? size : z - this.domain.y;
    const steps = clear ? 1 : elapsed;
    if (steps === 0 && dx === 0 && dz === 0) return;
    if (reset) this.previous.clear();
    this.domain.set(x, z, perMetre, 1 / size);
    this.generation = generation;
    this.orientation.copy(water.basis);
    this.tick = tick;
    this.impulses.length = 0;
    if (steps && view) {
      this.touched.clear();
      inverse.copy(plane.mesh.matrixWorld).invert();
      for (const source of plane.contacts) this.collect(plane, view, source);
      for (const actor of this.previous.keys())
        if (!this.touched.has(actor)) this.previous.delete(actor);
    }
    for (let step = 0; step < Math.max(steps, 1); step++) {
      // A held camera catches up without replaying today's contact into every past step.
      const impulses = step === steps - 1 ? this.impulses : noImpulses;
      for (let i = 0; i === 0 || i < impulses.length; i += 16) {
        const first = step === 0 && i === 0;
        pass.step.set(first ? dx : 0, first ? dz : 0, steps > 0 && i === 0, impulses, i);
        pass.draw(this.current.texture, this.other);
        const swap = this.current;
        this.current = this.other;
        this.other = swap;
      }
    }
  }

  private collect(plane: PlaneSurface, view: View3D, contacts: WaterContacts) {
    for (const actor of contacts.actors.values()) {
      const { position: center, strength, layer, radius } = actor;
      if (
        !showsLayer(view, layer) ||
        !strength ||
        Math.abs(plane.plane.distanceToPoint(center)) > radius
      )
        continue;
      // Project to the finite receiver, so separated ponds never share a wake.
      plane.plane.projectPoint(center, local).applyMatrix4(inverse);
      local.set(Math.max(-0.5, Math.min(0.5, local.x)), Math.max(-0.5, Math.min(0.5, local.y)), 0);
      if (local.applyMatrix4(plane.mesh.matrixWorld).distanceToSquared(center) > radius * radius)
        continue;
      position.copy(center).applyMatrix3(basis);
      const u = position.x * perMetre - this.domain.x;
      const v = position.z * perMetre - this.domain.y;
      const extent = Math.max(1, radius * perMetre);
      if (u < -extent || v < -extent || u >= size + extent || v >= size + extent) continue;
      this.touched.add(actor);
      const last = this.previous.get(actor);
      if (last && last.equals(center)) continue;
      const weight = last ? Math.min(1, last.distanceTo(center) / radius) : 1;
      this.impulses.push(new Vector4(u, v, extent, strength * weight));
      if (last) last.copy(center);
      else this.previous.set(actor, center.clone());
    }
  }

  dispose(ledger?: PhysicalResourceLedger) {
    this.attachments.release(ledger);
    this.current.dispose();
    this.other.dispose();
  }
}

export class RippleTargets<T extends RenderTarget> {
  readonly fields = new Map<PlaneSurface, RippleField<T>>();
  bytes = 0;

  update(
    Target: TargetFactory<T>,
    pass: RipplePass<T>,
    planes: readonly PlaneSurface[],
    camera: Camera,
    view?: View3D,
    ledger?: PhysicalResourceLedger,
  ) {
    for (const [plane, field] of this.fields) {
      if (plane.water?.ripples && planes.includes(plane)) continue;
      this.fields.delete(plane);
      field.dispose(ledger);
    }
    this.bytes = 0;
    for (const plane of planes) {
      if (!plane.water?.ripples) continue;
      let field = this.fields.get(plane);
      if (!field) {
        field = new RippleField(Target, pass);
        this.fields.set(plane, field);
      }
      if (ledger?.tracking) field.attachments.track(ledger);
      this.bytes += field.attachments.bytes;
      field.update(pass, plane, camera, view);
    }
  }

  track(ledger: PhysicalResourceLedger) {
    for (const field of this.fields.values()) field.attachments.track(ledger);
  }

  dispose(ledger?: PhysicalResourceLedger) {
    for (const field of this.fields.values()) field.dispose(ledger);
    this.fields.clear();
    this.bytes = 0;
  }
}
