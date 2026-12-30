import { decomposeTRS, mat2d, type Mat2d } from "@takten/math";
import type { World, EntityId } from "@takten/ecs";
import type { App } from "@takten/core";
import { Sprite, Squash2D, SquashedPictures } from "@takten/sprite";
import { DrawnTransforms } from "@takten/transform";
import { AnimationPlayer, AnimationStateMachine } from "./components";
import { PartFinder, partId } from "./parts";
import { Animations, type AnimationsApi } from "./library";
import { SkinSet } from "./skinSet";

export interface Socket2D {
  readonly x: number;
  readonly y: number;
  readonly rotation?: number;
}
export type Sockets2D = Readonly<Record<string, Socket2D>>;

export interface AttachmentFrame2D {
  readonly sockets: Sockets2D;
  /** Displayed part to destination. Omit for a child already parented to the part. */
  readonly matrix?: Readonly<Mat2d>;
  /** Pivot in untrimmed source pixels. Socket coordinates start at trimX, trimY. */
  readonly pivotX?: number;
  readonly pivotY?: number;
  readonly trimX?: number;
  readonly trimY?: number;
  readonly visible?: boolean;
  readonly zIndex?: number;
}

export interface Attachment2D {
  readonly id: string;
  readonly socket: string;
  readonly x?: number;
  readonly y?: number;
  readonly rotation?: number;
  readonly scaleX?: number;
  readonly scaleY?: number;
  readonly order: number;
  readonly visible?: boolean;
}

/** Returns a detached sample. Preserve the matrix for skewed ancestors. */
export function resolveAttachment2D(frame: AttachmentFrame2D, item: Attachment2D) {
  const point = Object.hasOwn(frame.sockets, item.socket) && frame.sockets[item.socket];
  if (!point) throw new Error(`[animation] ${item.id}: missing socket "${item.socket}"`);
  const matrix = mat2d.fromTRS(
    mat2d.identity(),
    point.x + (frame.trimX ?? 0) - (frame.pivotX ?? 0),
    point.y + (frame.trimY ?? 0) - (frame.pivotY ?? 0),
    point.rotation ?? 0,
    1,
    1,
  );
  mat2d.multiply(
    matrix,
    matrix,
    mat2d.fromTRS(
      mat2d.identity(),
      item.x ?? 0,
      item.y ?? 0,
      item.rotation ?? 0,
      item.scaleX ?? 1,
      item.scaleY ?? 1,
    ),
  );
  if (frame.matrix) mat2d.multiply(matrix, frame.matrix, matrix);
  return {
    matrix,
    visible: (frame.visible ?? true) && (item.visible ?? true),
    zIndex: (frame.zIndex ?? 0) + item.order,
  };
}

/** A center-rotated TSX image. Use the signed scale on the box to retain reflection. */
export function attachmentBox2D(
  pose: ReturnType<typeof resolveAttachment2D>,
  size: { width: number; height: number },
  anchorX = 0.5,
  anchorY = 0.5,
) {
  const { matrix, visible, zIndex } = pose;
  const transform = decomposeTRS(
    { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, shear: 0 },
    matrix,
  );
  const center = mat2d.transformPoint(
    { x: 0, y: 0 },
    matrix,
    (0.5 - anchorX) * size.width,
    (0.5 - anchorY) * size.height,
  );
  const width = transform.scaleX * size.width;
  const height = Math.abs(transform.scaleY) * size.height;
  return {
    left: center.x - width / 2,
    top: center.y - height / 2,
    width,
    height,
    rotate: transform.rotation,
    scaleY: transform.scaleY < 0 ? -1 : 1,
    visible,
    zIndex,
    shear: transform.shear,
  };
}

/** Re-read the part, sprite and displayed skin on each sample, including after a restore. */
export class AttachmentSampler2D {
  private readonly parts: PartFinder;
  private readonly drawn: DrawnTransforms;
  private readonly squashed?: SquashedPictures;
  private readonly sprites: boolean;
  private readonly library: AnimationsApi;
  constructor(
    app: App,
    private readonly world: World = app.world,
  ) {
    this.library = app.get(Animations);
    this.sprites = app.components.has(Sprite.name);
    if (app.components.has(Squash2D.name)) this.squashed = new SquashedPictures(world);
    this.parts = new PartFinder(
      world,
      (e) => world.has(e, AnimationPlayer) || world.has(e, AnimationStateMachine),
    );
    this.drawn = new DrawnTransforms(world);
  }
  sample(
    actor: EntityId,
    part: string,
    alpha: number,
    item: Attachment2D,
    frame?: (texture: number) => {
      width: number;
      height: number;
      trimX?: number;
      trimY?: number;
      sockets?: Sockets2D;
    },
  ) {
    const { world } = this;
    if (!world.isAlive(actor)) throw new Error(`[animation] ${item.id}: missing actor ${actor}`);
    this.parts.begin(actor);
    const id = partId(part);
    const entity = this.parts.find(id);
    const matrix = mat2d.identity();
    if (entity === undefined || !this.drawn.at(matrix, entity, alpha))
      throw new Error(`[animation] ${item.id}: missing part "${part}" on ${actor}`);
    if (this.squashed && world.componentCount(Squash2D)) {
      this.squashed.begin(alpha);
      Object.assign(matrix, this.squashed.of(entity, matrix));
    }
    const shown = world.has(actor, SkinSet) ? world.getField(actor, SkinSet, "shown") : 0;
    const skin = shown
      ? this.library.skinSetOf(shown).parts.find((look) => look.part === id)
      : undefined;
    const sockets = skin?.sockets ?? {};
    if (!this.sprites || !world.has(entity, Sprite))
      return resolveAttachment2D({ matrix, sockets }, item);
    const sprite = world.get(entity, Sprite);
    const source = frame?.(sprite.texture);
    if (!source) throw new Error(`[animation] ${item.id}: missing sprite frame for "${part}"`);
    if (sprite.flipX) {
      matrix.a = -matrix.a;
      matrix.b = -matrix.b;
    }
    if (sprite.flipY) {
      matrix.c = -matrix.c;
      matrix.d = -matrix.d;
    }
    return resolveAttachment2D(
      {
        ...source,
        sockets: source.sockets ?? sockets,
        matrix,
        pivotX: source.width * sprite.anchorX,
        pivotY: source.height * sprite.anchorY,
        visible: sprite.visible && sprite.texture !== 0,
        zIndex: sprite.zIndex,
      },
      item,
    );
  }
}
