import { Read, type EntityId, type World } from "@takten/ecs";
import { Time, type App } from "@takten/core";
import { mat2d, type Mat2d } from "@takten/math";
import { AfterImage2D, createAfterImageOf, type AfterImageLook } from "@takten/sprite";

import type { PixiSyncContext } from "./backend";
import { BatchSprite, setFlash, swapBytes } from "./batchNodes";
import { Part, type DrawList } from "./drawList";

/** Copies everything it shows, because the entity can change or be gone before it has faded. */
interface Image {
  readonly sprite: BatchSprite;
  readonly m: Mat2d;
  /** Handle, to ask for in every frame: a texture that nobody asks for may be freed. */
  texture: number;
  entity: EntityId;
  layer: number;
  zIndex: number;
  line: number;
  reach: number;
  born: number;
  seconds: number;
  alpha: number;
}

/** Draws the `AfterImage2D`s of sprites. Times are simulated seconds. */
export class AfterImages {
  /** Whether any sprite leaves some this frame: without, calling `leave` does nothing. */
  any = false;
  private readonly owners;
  private readonly images: Image[] = [];
  private readonly spare: Image[] = [];
  /** When each sprite left its last one. */
  private readonly last = new Map<EntityId, number>();
  private readonly lookOf: (e: EntityId, out: AfterImageLook) => boolean;
  private readonly look: AfterImageLook = { color: 0, alpha: 0, seconds: 0, count: 0 };
  private now = 0;

  constructor(
    private readonly app: App,
    private readonly list: DrawList,
    private readonly textureOf: PixiSyncContext["textureOf"],
    private readonly world: World = app.world,
  ) {
    this.owners = world.query(Read(AfterImage2D));
    this.lookOf = createAfterImageOf(world);
  }

  begin(alpha: number): void {
    this.any = this.owners.count() > 0;
    this.now = this.world.resource(Time).elapsed + alpha * this.app.stepDt;
  }

  /** `sprite` has been shown at `m`. */
  leave(
    e: EntityId,
    sprite: BatchSprite,
    { texture, layer, zIndex }: Readonly<Record<"texture" | "layer" | "zIndex", number>>,
    m: Readonly<Mat2d>,
    reach: number,
  ): void {
    const { look, now } = this;
    if (!this.any || !this.lookOf(e, look)) return;
    const since = now - (this.last.get(e) ?? -Infinity);
    // Negative after going back to an earlier state.
    // Three steps of 1/60 are not exactly 0.05.
    if (since >= 0 && since < look.seconds / look.count - this.app.stepDt / 2) return;
    this.last.set(e, now);
    const image = this.spare.pop() ?? newImage();
    Object.assign(image.m, this.list.squashed.of(e, m));
    image.texture = texture;
    image.entity = e;
    image.layer = layer;
    image.zIndex = zIndex;
    image.line = this.list.lineOf(e);
    image.reach = reach;
    image.born = now;
    image.seconds = look.seconds;
    image.alpha = look.alpha;
    image.sprite.anchor.copyFrom(sprite.anchor);
    setFlash(image.sprite, swapBytes(((look.color << 8) | 0xff) >>> 0));
    this.images.push(image);
  }

  /** Shows all there are. */
  endFrame(): void {
    let kept = 0;
    for (const image of this.images) {
      const age = this.now - image.born;
      if (age < 0 || age >= image.seconds) {
        image.sprite.removeFromParent();
        if (this.last.get(image.entity) === image.born) this.last.delete(image.entity);
        this.spare.push(image);
        continue;
      }
      this.images[kept++] = image;
      const texture = this.textureOf(image.texture);
      if (!texture) {
        image.sprite.removeFromParent();
        continue;
      }
      image.sprite.texture = texture;
      image.sprite.alpha = image.alpha * (1 - age / image.seconds);
      const { sprite, entity, layer, zIndex, m, reach, line } = image;
      this.list.show(sprite, entity, layer, zIndex, m, Part.AfterImage, reach, line);
    }
    this.images.length = kept;
  }

  /** Clears all non-Arena sprite after-images on timeline jump. */
  clear(): void {
    for (const image of this.images) {
      image.sprite.removeFromParent();
      this.spare.push(image);
    }
    this.images.length = 0;
    this.last.clear();
  }

  dispose(): void {
    for (const { sprite } of [...this.images, ...this.spare]) sprite.destroy();
  }
}

const newImage = (): Image => ({
  sprite: new BatchSprite(),
  m: mat2d.identity(),
  texture: 0,
  entity: 0 as EntityId,
  layer: 0,
  zIndex: 0,
  line: 0,
  reach: 0,
  born: 0,
  seconds: 0,
  alpha: 0,
});
