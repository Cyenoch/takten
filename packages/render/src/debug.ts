export interface DebugStyle {
  /** 0xRRGGBB, green by default. */
  readonly color?: number;
  readonly alpha?: number;
  /** Line width in logical pixels, whatever the zoom. */
  readonly width?: number;
  /** Fills the shape instead of outlining it. */
  readonly fill?: boolean;
  /** How long it stays, in real seconds: also while the game is paused. By default it is there for one frame. */
  readonly seconds?: number;
  /** Coordinates are logical pixels of the canvas instead of world units. */
  readonly screen?: boolean;
}

export interface DebugTextStyle extends Omit<DebugStyle, "width" | "fill"> {
  /** Height of the letters in logical pixels, whatever the zoom. Default 12. */
  readonly size?: number;
}

/** Records are reused: what one says is only true until the next `clear`. */
export interface DebugShape {
  readonly kind: "path" | "circle" | "text";
  readonly color: number;
  readonly alpha: number;
  readonly width: number;
  readonly fill: boolean;
  readonly screen: boolean;
  /** x0, y0, x1, y1, ... of a path; the centre of a circle; the top left corner of a text. */
  readonly points: readonly number[];
  readonly closed: boolean;
  readonly radius: number;
  readonly text: string;
  readonly size: number;
}

type Shape = { -readonly [K in keyof DebugShape]: DebugShape[K] } & {
  points: number[];
  secondsLeft: number;
};

const NO_STYLE: DebugStyle = {};

/** Overwrites the old points: emptying the array first would make V8 allocate it again. */
function setPoints(
  { points }: Shape,
  count: 2 | 4 | 8,
  x0: number,
  y0: number,
  x1 = 0,
  y1 = 0,
  x2 = 0,
  y2 = 0,
  x3 = 0,
  y3 = 0,
): void {
  points[0] = x0;
  points[1] = y0;
  if (count > 2) {
    points[2] = x1;
    points[3] = y1;
  }
  if (count > 4) {
    points[4] = x2;
    points[5] = y2;
    points[6] = x3;
    points[7] = y3;
  }
  if (points.length > count) points.length = count;
}

/** What all channels write to. */
class ShapeList {
  readonly shapes: Shape[] = [];
  // Keep records in submission order so recurring shapes reuse the same point buffers.
  private readonly pool: Shape[] = [];

  add(kind: DebugShape["kind"], s: DebugStyle): Shape {
    const shape = (this.pool[this.shapes.length] ??= { points: [] as number[] } as Shape);
    shape.kind = kind;
    shape.color = s.color ?? 0x00ff66;
    shape.alpha = s.alpha ?? 1;
    shape.width = s.width ?? 1;
    shape.fill = s.fill ?? false;
    shape.screen = s.screen ?? false;
    shape.secondsLeft = s.seconds ?? 0;
    shape.closed = false;
    shape.radius = 0;
    shape.text = "";
    shape.size = 0;
    this.shapes.push(shape);
    return shape;
  }

  age(dt: number): void {
    for (const shape of this.shapes) shape.secondsLeft -= dt;
  }

  clear(): void {
    const { shapes, pool } = this;
    let kept = 0;
    for (let i = 0; i < shapes.length; i++) {
      const shape = shapes[i]!;
      if (shape.secondsLeft > 0) {
        // Move the displaced record into the free tail before reusing its slot.
        pool[i] = pool[kept]!;
        pool[kept] = shape;
        shapes[kept++] = shape;
      }
    }
    shapes.length = kept;
  }
}

/** Shapes that can be turned off together. While `enabled` is false, every call does nothing. */
export class DebugChannel {
  enabled = true;

  constructor(protected readonly list: ShapeList) {}

  line(x1: number, y1: number, x2: number, y2: number, style: DebugStyle = NO_STYLE): void {
    if (!this.enabled) return;
    setPoints(this.list.add("path", style), 4, x1, y1, x2, y2);
  }

  /** `points` is x0, y0, x1, y1, ... and is copied. */
  path(points: readonly number[], closed: boolean, style: DebugStyle = NO_STYLE): void {
    if (!this.enabled) return;
    const shape = this.list.add("path", style);
    shape.closed = closed;
    for (let i = 0; i < points.length; i++) shape.points[i] = points[i] as number;
    if (shape.points.length > points.length) shape.points.length = points.length;
  }

  /** `x`, `y` is the top-left corner. */
  rect(x: number, y: number, width: number, height: number, style: DebugStyle = NO_STYLE): void {
    if (!this.enabled) return;
    const shape = this.list.add("path", style);
    shape.closed = true;
    setPoints(shape, 8, x, y, x + width, y, x + width, y + height, x, y + height);
  }

  circle(x: number, y: number, radius: number, style: DebugStyle = NO_STYLE): void {
    if (!this.enabled) return;
    const shape = this.list.add("circle", style);
    setPoints(shape, 2, x, y);
    shape.radius = radius;
  }

  /** `x`, `y` is the top-left corner. A line break starts a new line. */
  text(x: number, y: number, text: string, style: DebugTextStyle = NO_STYLE): void {
    if (!this.enabled) return;
    const shape = this.list.add("text", style);
    setPoints(shape, 2, x, y);
    shape.text = text;
    shape.size = style.size ?? 12;
  }
}

/**
 * Immediate-mode shapes drawn over everything, in world coordinates unless they are for the screen.
 * Submit them from an `app.frame` callback every frame they should be visible, or once with `seconds`.
 */
export class DebugDraw extends DebugChannel {
  private readonly byName = new Map<string, DebugChannel>();

  constructor() {
    super(new ShapeList());
  }

  /** The channel of this name, the same object every time. It is on until someone turns it off. */
  channel(name: string): DebugChannel {
    let channel = this.byName.get(name);
    if (!channel) this.byName.set(name, (channel = new DebugChannel(this.list)));
    return channel;
  }

  /** Every channel asked for so far. */
  get channels(): ReadonlyMap<string, DebugChannel> {
    return this.byName;
  }

  /** Back to front. */
  get shapes(): readonly DebugShape[] {
    return this.list.shapes;
  }

  /** Called by the backend once a frame, before it draws, with the real time since the last one. */
  age(seconds: number): void {
    this.list.age(seconds);
  }

  /** Called by the backend once the shapes are drawn. Those with time left stay. */
  clear(): void {
    this.list.clear();
  }
}
