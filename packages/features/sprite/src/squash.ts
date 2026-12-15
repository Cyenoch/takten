import { defineComponent, f32, isNullEntity, Read, type EntityId, type World } from "@takten/ecs";
import { mat2d, type Mat2d } from "@takten/math";
import { springStep } from "@takten/tween";
import {
  ChildOf,
  DrawnTransforms,
  GlobalTransform2D,
  PrevGlobalTransform2D,
} from "@takten/transform";

/**
 * Presses the picture of the entity and of everything below it (`ChildOf`) flat around the entity's origin, and lets
 * it spring back. What gets lower gets as much wider. Transforms, colliders and everything else in the simulation never
 * see it. Removes itself when it has come to rest.
 */
export const Squash2D = defineComponent(
  "Squash2D",
  {
    /** 0.2 is a fifth lower, -0.2 a fifth taller. The picture stops at 0.4 both ways. */
    value: f32(0),
    /** `value` per second. */
    velocity: f32(0),
    /** Swings per second. 0 has no spring: `value` stays what a clip or tween makes it. */
    frequency: f32(7),
    /** 0 swings for ever, 1 comes to rest without swinging past. */
    damping: f32(0.3),
  },
  { storage: "sparse", capacity: 1024 },
);

export interface SquashOptions {
  /** See `Squash2D`. Left out, a squash that is still going keeps its own. */
  readonly frequency?: number;
  readonly damping?: number;
}

/**
 * Pushes an entity's `Squash2D`, adding it if needed. Several hits add up. Negative stretches it. With the default
 * spring, the picture gets flatter by about `impulse` / 66.
 */
export function squash(
  world: World,
  e: EntityId,
  impulse: number,
  options: SquashOptions = {},
): void {
  if (!world.has(e, Squash2D)) {
    world.add(e, Squash2D, { velocity: impulse, ...options });
    return;
  }
  world.mutate(e, Squash2D, (s) => {
    s.velocity += impulse;
    if (options.frequency !== undefined) s.frequency = options.frequency;
    if (options.damping !== undefined) s.damping = options.damping;
  });
}

/** A tenth of a pixel on a picture of 100. */
const REST = 0.001;

export function createSquashSprings(world: World): (dt: number) => void {
  const q = world.query(Squash2D);
  const [s] = q.cursors;
  return (dt) => {
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      if (s.frequency === 0) continue;
      springStep(s, 0, s, dt);
      const slow = Math.abs(s.velocity) < REST * 2 * Math.PI * s.frequency;
      if (slow && Math.abs(s.value) < REST) world.commands.remove(e, Squash2D);
    }
  };
}

const LIMIT = 0.4;

/** For renderers: where squashed pictures are. Call `begin` once per frame. */
export class SquashedPictures {
  private readonly q;
  private readonly drawn;
  private readonly byEntity = new Map<EntityId, Mat2d>();
  private readonly matrices: Mat2d[] = [];
  private readonly global = mat2d.identity();
  private readonly inverse = mat2d.identity();
  private readonly result = mat2d.identity();

  constructor(private readonly world: World) {
    this.q = world.query(Read(Squash2D), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
    this.drawn = new DrawnTransforms(world);
  }

  begin(alpha: number): void {
    const { q, drawn, byEntity, matrices, global, inverse } = this;
    byEntity.clear();
    const [s, now, prev] = q.cursors;
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      if (s.value === 0) continue;
      drawn.between(global, e, prev, now, alpha);
      if (global.a * global.d === global.b * global.c) continue; // scaled to nothing
      mat2d.invert(inverse, global);
      const height = 1 - Math.min(Math.max(s.value, -LIMIT), LIMIT);
      global.a /= height;
      global.b /= height;
      global.c *= height;
      global.d *= height;
      const m = (matrices[i] ??= mat2d.identity());
      byEntity.set(e, mat2d.multiply(m, global, inverse));
    }
  }

  /** Whether anything is squashed this frame. */
  get any(): boolean {
    return this.byEntity.size > 0;
  }

  /** Where a picture that belongs to `e` is drawn instead of at `m`. The result is good until the next call. */
  of(e: EntityId, m: Readonly<Mat2d>): Readonly<Mat2d> {
    if (this.byEntity.size === 0) return m;
    let at = m;
    for (let up = e; !isNullEntity(up); up = this.world.getTarget(up, ChildOf)) {
      const squashed = this.byEntity.get(up);
      if (squashed) at = mat2d.multiply(this.result, squashed, at);
    }
    return at;
  }
}
