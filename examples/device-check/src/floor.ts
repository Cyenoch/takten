import type { EntityId } from "@takten/ecs";
import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import { AmbientLight2D, PointLight2D } from "@takten/light2d";
import type { PlatformApi } from "@takten/platform";
import { Render } from "@takten/render";
import { Sprite } from "@takten/sprite";
import {
  createLayer,
  EMPTY,
  packCell,
  spawnTilemap,
  TileLayer,
  Tilemaps,
  withChanges,
  writeTilemap,
} from "@takten/tilemap";
import { addTransform, Transform2D } from "@takten/transform";

// By path: no game sets it, so the package does not export it.
import { NORMAL_SCALE } from "../../../packages/backends/render-pixi/src/lights";
import { Display } from "./display";
import { HOST_LIMIT, within } from "./limit";
import { quantile, type Result } from "./results";

const TILE = 32;
const LAMPS = [0xffc080, 0x80b0ff, 0xffa060, 0xa0ffc0];

/** One floor over the whole view. The images have 4 x 4 tiles of 16 pixels. */
function addFloor(app: App, hasNormals: boolean, left: number, top: number): EntityId[] {
  const { world } = app;
  const maps = app.get(Tilemaps);
  const tileset = maps.defineTileSet({
    grid: { shape: "square", width: 16, height: 16 },
    sources: {
      1: {
        texture: "floor/cobbles.png",
        columns: 4,
        rows: 4,
        ...(hasNormals && { normal: "floor/cobble-normals.png" }),
      },
    },
  });
  const cells = [];
  for (let y = 0; y * TILE < -2 * top; y++) {
    for (let x = 0; x * TILE < -2 * left; x++) {
      cells.push({
        x,
        y,
        before: EMPTY,
        after: packCell({ source: 1, column: x % 4, row: y % 4 }),
      });
    }
  }
  const layer = withChanges(createLayer("floor", tileset), cells);
  const { root, layers } = spawnTilemap(app, {
    map: maps.define(writeTilemap({ layers: [layer] })),
    x: left,
    y: top,
  });
  world.set(root, Transform2D, { scaleX: TILE / 16, scaleY: TILE / 16 });
  return [root, ...layers];
}

/** Each time they take turns, so that a phone that gets warm slows all of them. */
const VARIANTS = [
  { name: "off", hasNormals: false, scale: NORMAL_SCALE.low },
  { name: "1/4", hasNormals: true, scale: 0.25 },
  { name: "1/2", hasNormals: true, scale: 0.5 },
] as const;

/** Many at once, because one is shorter than what the clock of a phone can tell. */
const FRAMES = 40;
/** Before each measurement: the renderer makes buffers that the others did not use again, and their work has to end. */
const WARM_UP = 5;
/** The first is not counted, in which programs and images arrive on the GPU. */
const ROUNDS = 6;
/** No new round after it. */
const ENOUGH_MS = 25_000;
/** No new variant after it, also if some were not measured then: the check has a minute in all. */
const MOST_MS = 40_000;

/** What normal maps cost on the quality of phones, for a full screen of tiles under four lamps that move. */
export async function measureFloor(
  app: App,
  platform: PlatformApi,
  gl: WebGL2RenderingContext,
): Promise<Result> {
  const { world } = app;
  const { clock } = platform;
  const render = app.get(Render);
  const display = app.get(Display);
  const assets = app.get(Assets);
  const { x: left, y: top } = render.screenToWorld(0, 0);
  const [width, height] = [-2 * left, -2 * top];
  const floors = new Map([false, true].map((has) => [has, addFloor(app, has, left, top)]));
  const own = [...floors.values()].flat();
  const spawn = (x: number, y: number) => {
    const entity = world.spawn();
    addTransform(world, entity, { x, y });
    own.push(entity);
    return entity;
  };
  const texture = assets.texture("floor/ball.png");
  for (let i = 0; i < 6; i++) {
    const ball = spawn(left + (width * (i + 0.5)) / 6, top + height * (0.3 + 0.4 * (i % 2)));
    world.add(ball, Sprite, { texture, zIndex: 1 });
  }
  world.add(spawn(0, 0), AmbientLight2D, { color: 0x28283a });
  const lamps = LAMPS.map((color, i) => {
    const lamp = spawn(0, top + height * (0.35 + 0.3 * (i % 2)));
    world.add(lamp, PointLight2D, { color, range: height * 0.75, height: 30, energy: 1.2 });
    return lamp;
  });

  const pixel = new Uint8Array(4);
  const drawFrames = (count: number) => {
    const start = clock.now();
    for (let frame = 0; frame < count; frame++) {
      lamps.forEach((lamp, i) =>
        world.setField(lamp, Transform2D, "x", left + ((i * 211 + frame * 2) % width)),
      );
      app.step();
      app.frame(0);
    }
    // Waits for the GPU.
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return (clock.now() - start) / count;
  };

  const normalScale = NORMAL_SCALE.low;
  const times = VARIANTS.map((): number[] => []);
  try {
    render.setQuality("low");
    await within(HOST_LIMIT, display.run(assets.whenLoaded()));
    const start = clock.now();
    for (let i = 0; i < ROUNDS * VARIANTS.length; i++) {
      const round = Math.floor(i / VARIANTS.length);
      const turn = i % VARIANTS.length;
      const spent = clock.now() - start;
      if (spent > MOST_MS || (turn === 0 && round >= 2 && spent > ENOUGH_MS)) break;
      const index = (round + turn) % VARIANTS.length;
      const { hasNormals, scale } = VARIANTS[index] as (typeof VARIANTS)[number];
      NORMAL_SCALE.low = scale;
      for (const [has, entities] of floors) {
        for (const entity of entities) {
          if (world.has(entity, TileLayer))
            world.setField(entity, TileLayer, "visible", has === hasNormals);
        }
      }
      await display.drawn();
      drawFrames(WARM_UP);
      const time = drawFrames(FRAMES);
      if (round > 0) times[index]?.push(time);
    }
  } finally {
    NORMAL_SCALE.low = normalScale;
    render.setQuality("auto");
    for (const entity of own) if (world.isAlive(entity)) world.destroyImmediate(entity);
  }
  const texts = VARIANTS.map(({ name }, i) => {
    const all = times[i] as number[];
    if (all.length === 0) return `${name} not measured, too slow`;
    const [least, middle, most] = [0, 0.5, 1].map((q) => quantile(all, q).toFixed(2));
    return `${name} ${middle} (${least} to ${most})`;
  });
  return {
    state: "INFO",
    name: "lit floor, normal maps",
    text: `ms per frame, CPU and GPU together: ${texts.join(", ")}; canvas ${gl.drawingBufferWidth} x ${gl.drawingBufferHeight}, ${times[0]?.length} rounds of ${FRAMES} frames`,
  };
}
