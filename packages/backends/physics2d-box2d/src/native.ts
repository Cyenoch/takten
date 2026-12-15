/** The functions of `native/wrapper.c` and its headers; what they do is described there. */
interface Exports {
  readonly memory: WebAssembly.Memory;
  _initialize(): void;
  init(slots: number): void;
  reset_world(): void;
  io_ptr(): number;
  slots_ptr(): number;
  output_ptr(): number;
  begin_sync(gravityX: number, gravityY: number, sleepTime: number, dt: number): void;
  set_units(unitsPerMeter: number): number;
  add_body(
    entity: number,
    type: number,
    x: number,
    y: number,
    angle: number,
    cos: number,
    sin: number,
    vx: number,
    vy: number,
    angular: number,
    asleep: number,
  ): void;
  remove_body(slot: number): void;
  set_transform(slot: number, x: number, y: number, angle: number, cos: number, sin: number): void;
  set_velocity(slot: number, vx: number, vy: number, angular: number): void;
  wake_body(slot: number): void;
  sleep_body(slot: number): void;
  set_body(
    slot: number,
    print: number,
    bullet: number,
    canSleep: number,
    mass: number,
    inertia: number,
    centerX: number,
    centerY: number,
  ): void;
  set_field(
    slot: number,
    print: number,
    gravityScale: number,
    linearDamping: number,
    angularDamping: number,
  ): void;
  accelerate(slot: number, x: number, y: number): void;
  add_collider(
    bodySlot: number,
    entity: number,
    print: number,
    kind: number,
    points: number,
    radius: number,
    friction: number,
    restitution: number,
    layer: number,
    mask: number,
  ): number;
  remove_collider(slot: number): void;
  set_surface(slot: number, print: number, oneWay: number, margin: number): void;
  add_joint(
    entity: number,
    kindPrint: number,
    kind: number,
    slotA: number,
    slotB: number,
    collide: number,
  ): void;
  set_joint(slot: number, print: number, kind: number): void;
  turn_joint(slot: number): void;
  remove_joint(slot: number): void;
  pairs_ptr(): number;
  pair_words(): number;
  resize_pairs(words: number): number;
  tiles_ptr(count: number): number;
  put_chunk(owner: number, x: number, y: number, tiles: number): number;
  remove_chunk(owner: number, x: number, y: number): void;
  step(substeps: number): number;
  statistics(): void;
  image_ptr(size: number): number;
  save(): number;
  load(): number;
}

export const TILE_WORDS = 32;
export const IO_WORDS = 65536;
export const NativeShape = {
  circle: 0,
  capsule: 1,
  polygon: 2,
  segment: 3,
  chain: 4,
  loop: 5,
} as const;

/** The words of `Slot` in `native/state.h`: what the instance has, by entity slot. */
export const Field = {
  body: 0,
  type: 1,
  isAsleep: 2,
  bodyPrint: 3,
  fieldPrint: 4,
  /** Floats: x, y, angle, vx, vy, angular velocity. */
  pose: 5,
  collider: 11,
  colliderPrint: 12,
  surfacePrint: 13,
  joint: 14,
  jointKindPrint: 15,
  jointPrint: 16,
} as const;
export const SLOT_WORDS = 20;

/** "Bad file descriptor". The C library links them, but there are no files. After a 0 it would try to write forever. */
const unused = () => 8;
export const IMPORTS: WebAssembly.Imports = {
  wasi_snapshot_preview1: {
    fd_close: unused,
    fd_fdstat_get: unused,
    fd_seek: unused,
    fd_write: unused,
  },
};

function viewsOf(call: Exports, slots: number) {
  const { buffer } = call.memory;
  return {
    bytes: new Uint8Array(buffer),
    words: new Uint32Array(buffer),
    floats: new Float32Array(buffer),
    ioFloats: new Float32Array(buffer, call.io_ptr(), IO_WORDS),
    ioWords: new Uint32Array(buffer, call.io_ptr(), IO_WORDS),
    slotWords: new Uint32Array(buffer, call.slots_ptr(), SLOT_WORDS * slots),
    slotFloats: new Float32Array(buffer, call.slots_ptr(), SLOT_WORDS * slots),
  };
}

/**
 * An instance of `box2d.wasm`, with views of its memory. It holds the state of one App.
 *
 * Almost every call can let the memory grow, which empties all views. So do not keep one across a call.
 */
export class Native {
  readonly call: Exports;
  private views: ReturnType<typeof viewsOf>;

  constructor(
    instance: WebAssembly.Instance,
    /** Including slot 0, which no entity has. */
    readonly slots: number,
  ) {
    this.call = instance.exports as unknown as Exports;
    this.call._initialize();
    this.call.init(slots);
    this.views = viewsOf(this.call, slots);
  }

  private get current() {
    if (this.views.bytes.length === 0) this.views = viewsOf(this.call, this.slots);
    return this.views;
  }

  get bytes(): Uint8Array {
    return this.current.bytes;
  }

  /** All of the memory, as both types. The index is the address / 4. */
  get words(): Uint32Array {
    return this.current.words;
  }

  get floats(): Float32Array {
    return this.current.floats;
  }

  /** The exchange buffer, as both types. */
  get ioFloats(): Float32Array {
    return this.current.ioFloats;
  }

  get ioWords(): Uint32Array {
    return this.current.ioWords;
  }

  /** `SLOT_WORDS` per entity slot, see `Field`. */
  get slotWords(): Uint32Array {
    return this.current.slotWords;
  }

  get slotFloats(): Float32Array {
    return this.current.slotFloats;
  }
}
