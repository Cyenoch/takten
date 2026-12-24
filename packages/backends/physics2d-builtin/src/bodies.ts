import { Read, With, isNullEntity, type EntityId, type SlotIndex, type World } from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
import { BodyType, RigidBody2D, Velocity2D, frame, type AreaEffect } from "@takten/physics2d";
import { ChildOf, Transform2D } from "@takten/transform";
import type { BodyMass, Colliders } from "@takten/physics2d/queries";

/**
 * The moving bodies of one step as solver arrays, without the sleeping ones. Index 0 stands for everything static: no
 * velocity, infinite mass.
 * Nothing here outlives the step.
 */
export class Bodies {
  /** Including index 0. */
  count = 1;
  slots = new Uint16Array(1);
  /** Body index of an entity slot, 0 if it has none. */
  readonly ofSlot: Uint16Array;
  dynamic = new Uint8Array(1);
  bullet = new Uint8Array(1);
  invMass = new Float64Array(1);
  invInertia = new Float64Array(1);
  vx = new Float64Array(1);
  vy = new Float64Array(1);
  w = new Float64Array(1);
  /** World centre of mass at the start of the step. */
  x = new Float64Array(1);
  y = new Float64Array(1);
  /** Movement since then: offset, angle, and the angle's cosine and sine. */
  dx = new Float64Array(1);
  dy = new Float64Array(1);
  da = new Float64Array(1);
  dc = new Float64Array(1);
  ds = new Float64Array(1);
  /** Centre of mass relative to the entity, unrotated. */
  cx = new Float64Array(1);
  cy = new Float64Array(1);
  inner = new Float64Array(1);
  /** How far the farthest point is from the centre of mass, at most; 0 without a solid collider. */
  outer = new Float64Array(1);
  /** Velocity change per substep from gravity, and the damping factors. */
  gx = new Float64Array(1);
  gy = new Float64Array(1);
  linearDamp = new Float64Array(1);
  angularDamp = new Float64Array(1);
  /** World place of the entity at the start of the step. */
  private px = new Float64Array(1);
  private py = new Float64Array(1);
  private pr = new Float64Array(1);
  /** Bodies with a parent, outermost first, so that each is placed after the parent it may depend on. */
  readonly nested: { readonly body: number; readonly entity: EntityId }[] = [];
  private readonly place = frame();

  private readonly world: World;
  private readonly colliders: Colliders;
  private readonly masses: BodyMass;
  private readonly declared;
  private readonly query;
  private readonly body;
  private readonly velocity;
  private readonly transform;

  constructor(world: World, colliders: Colliders, masses: BodyMass) {
    this.world = world;
    this.colliders = colliders;
    this.masses = masses;
    this.ofSlot = new Uint16Array(world.maxEntities + 1);
    this.declared = world.query(With(RigidBody2D));
    this.query = world.query(Read(RigidBody2D), Velocity2D, Transform2D);
    this.body = world.readColumns(RigidBody2D);
    this.velocity = world.columns(Velocity2D);
    this.transform = world.columns(Transform2D);
  }

  private reserve(n: number): void {
    if (n <= this.slots.length) return;
    const size = Math.max(64, n * 2);
    this.slots = new Uint16Array(size);
    this.dynamic = new Uint8Array(size);
    this.bullet = new Uint8Array(size);
    const f = () => new Float64Array(size);
    this.invMass = f();
    this.invInertia = f();
    this.vx = f();
    this.vy = f();
    this.w = f();
    this.x = f();
    this.y = f();
    this.dx = f();
    this.dy = f();
    this.da = f();
    this.dc = f();
    this.ds = f();
    this.cx = f();
    this.cy = f();
    this.inner = f();
    this.outer = f();
    this.gx = f();
    this.gy = f();
    this.linearDamp = f();
    this.angularDamp = f();
    this.px = f();
    this.py = f();
    this.pr = f();
    this.dc[0] = 1;
  }

  private requireComplete(): void {
    if (this.declared.count() === this.query.count()) return;
    this.declared.each((e) => {
      for (const def of [Transform2D, Velocity2D]) {
        if (!this.world.has(e, def)) {
          throw new Error(`[physics2d] entity ${e} has RigidBody2D but no ${def.name}`);
        }
      }
    });
  }

  gather(h: number, gravityX: number, gravityY: number): void {
    this.requireComplete();
    const { body, masses, nested, place, transform, velocity, world, ofSlot } = this;
    const found = this.query.slots();
    this.reserve(found.length + 1);
    ofSlot.fill(0);
    nested.length = 0;
    let n = 1;
    for (let k = 0; k < found.length; k++) {
      const slot = found[k]!;
      const type = body.type[slot]!;
      if (type === BodyType.Static) continue;
      if (type === BodyType.Dynamic && body.sleeping[slot] === 1) continue;
      const i = n++;
      this.slots[i] = slot;
      ofSlot[slot] = i;
      this.vx[i] = velocity.vx[slot]!;
      this.vy[i] = velocity.vy[slot]!;
      this.w[i] = velocity.angular[slot]!;
      this.dx[i] = 0;
      this.dy[i] = 0;
      this.da[i] = 0;
      this.dc[i] = 1;
      this.ds[i] = 0;
      if (type === BodyType.Dynamic) {
        masses.of(slot);
        if (body.fixedRotation[slot] === 1) this.w[i] = 0;
        this.dynamic[i] = 1;
        this.bullet[i] = body.bullet[slot]!;
        this.invMass[i] = masses.invMass;
        this.invInertia[i] = masses.invInertia;
        this.cx[i] = masses.cx;
        this.cy[i] = masses.cy;
        this.inner[i] = masses.inner;
        this.outer[i] = masses.outer;
        const scale = body.gravityScale[slot]! * h;
        this.gx[i] = gravityX * scale;
        this.gy[i] = gravityY * scale;
        this.linearDamp[i] = 1 / (1 + h * body.linearDamping[slot]!);
        this.angularDamp[i] = 1 / (1 + h * body.angularDamping[slot]!);
      } else if (type === BodyType.Kinematic) {
        // A kinematic body turns about its own position, not about its collider's centre.
        this.dynamic[i] = 0;
        this.bullet[i] = 0;
        this.invMass[i] = 0;
        this.invInertia[i] = 0;
        this.cx[i] = 0;
        this.cy[i] = 0;
        this.inner[i] = 0;
        this.outer[i] = 0;
        this.gx[i] = 0;
        this.gy[i] = 0;
        this.linearDamp[i] = 1;
        this.angularDamp[i] = 1;
      } else {
        throw new Error(
          `[physics2d] entity ${this.world.entityAtSlot(slot as SlotIndex)}: unknown RigidBody2D.type ${type}`,
        );
      }
      let px = transform.x[slot]!;
      let py = transform.y[slot]!;
      let r = transform.rotation[slot]!;
      const entity = world.entityAtSlot(slot as SlotIndex);
      if (!isNullEntity(this.colliders.frames.parentOf(entity))) {
        nested.push({ body: i, entity });
        this.colliders.frames.of(entity, place);
        px = place.x;
        py = place.y;
        r = place.rotation;
      }
      this.px[i] = px;
      this.py[i] = py;
      this.pr[i] = r;
      const c = r === 0 ? 1 : detCos(r);
      const s = r === 0 ? 0 : detSin(r);
      this.x[i] = px + c * this.cx[i]! - s * this.cy[i]!;
      this.y[i] = py + s * this.cx[i]! + c * this.cy[i]!;
    }
    if (nested.length > 1) {
      nested.sort((p, q) => world.getDepth(p.entity, ChildOf) - world.getDepth(q.entity, ChildOf));
    }
    this.count = n;
  }

  /** Replaces gravity and the damping that does not come from the body itself. */
  setField(i: number, field: Readonly<AreaEffect>, h: number): void {
    const { body } = this;
    const slot = this.slots[i]!;
    const scale = body.gravityScale[slot]! * h;
    this.gx[i] = field.gravityX * scale;
    this.gy[i] = field.gravityY * scale;
    this.linearDamp[i] = 1 / (1 + h * (body.linearDamping[slot]! + field.linearDamping));
    this.angularDamp[i] = 1 / (1 + h * (body.angularDamping[slot]! + field.angularDamping));
  }

  integrateVelocities(): void {
    const { vx, vy, w, gx, gy, linearDamp, angularDamp } = this;
    for (let i = 1; i < this.count; i++) {
      vx[i] = (vx[i]! + gx[i]!) * linearDamp[i]!;
      vy[i] = (vy[i]! + gy[i]!) * linearDamp[i]!;
      w[i] = w[i]! * angularDamp[i]!;
    }
  }

  integratePositions(h: number): void {
    const { vx, vy, w, dx, dy, da, dc, ds } = this;
    for (let i = 1; i < this.count; i++) {
      dx[i] = dx[i]! + vx[i]! * h;
      dy[i] = dy[i]! + vy[i]! * h;
      const turn = w[i]! * h;
      if (turn === 0) continue;
      da[i] = da[i]! + turn;
      // First-order rotation, renormalized: the substep angles are small and the final angle comes from `da`.
      const c = dc[i]! - turn * ds[i]!;
      const s = ds[i]! + turn * dc[i]!;
      const length = Math.sqrt(c * c + s * s);
      dc[i] = c / length;
      ds[i] = s / length;
    }
  }

  /** Largest movement of any body along x or y this step. */
  furthestMove(): number {
    let max = 0;
    for (let i = 1; i < this.count; i++) {
      max = Math.max(max, Math.abs(this.dx[i]!), Math.abs(this.dy[i]!));
    }
    return max;
  }

  writeBack(): void {
    if (this.count > 1) this.world.markMutated();
    const { pr, px, py, transform, velocity } = this;
    for (let i = 1; i < this.count; i++) {
      const slot = this.slots[i]!;
      velocity.vx[slot] = this.vx[i]!;
      velocity.vy[slot] = this.vy[i]!;
      velocity.angular[slot] = this.w[i]!;
      const cx = this.cx[i]!;
      const cy = this.cy[i]!;
      const before = pr[i]!;
      const after = before + this.da[i]!;
      let x = px[i]! + this.dx[i]!;
      let y = py[i]! + this.dy[i]!;
      if ((cx !== 0 || cy !== 0) && after !== before) {
        const dc = detCos(before) - detCos(after);
        const ds = detSin(before) - detSin(after);
        x += dc * cx - ds * cy;
        y += ds * cx + dc * cy;
      }
      px[i] = x;
      py[i] = y;
      pr[i] = after;
      transform.x[slot] = x;
      transform.y[slot] = y;
      transform.rotation[slot] = after;
    }
    for (const { body, entity } of this.nested) {
      this.colliders.frames.moveTo(entity, px[body]!, py[body]!, pr[body]!);
    }
  }
}
