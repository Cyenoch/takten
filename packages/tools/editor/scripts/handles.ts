/**
 * Changes every kind of shape on the canvas with the mouse and compares what is saved:
 * bun run handles [folder for pictures]
 */
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { TestEditor } from "./editor";

type Point = readonly [number, number];
type Fields = Readonly<Record<string, unknown>>;

const SCENE = "scenes/shapes.scene";
const SQUARE = { a: -60, b: -60, c: 60, d: -60, e: 60, f: 60, g: -60, h: 60 };

const place = (x: number, y: number, rotation = 0) => ({ Transform2D: { x, y, rotation } });
const box = { shape: "box", halfWidth: 60, halfHeight: 40 };
const entities = {
  box: { ...place(0, 0), Collider2D: box },
  turned: { ...place(800, 0, Math.PI / 6), Collider2D: box },
  capsule: {
    ...place(1600, 0),
    Collider2D: { shape: "capsule", radius: 30, halfHeight: 40 },
  },
  ball: { ...place(2400, 0), Collider2D: { shape: "circle", radius: 50 } },
  cone: { ...place(0, 800), PointLight2D: { range: 150, cone: 1.2 } },
  link: { ...place(800, 800), NavLink: { startX: -50, startY: -20, endX: 50, endY: 20 } },
  zone: { ...place(1600, 800), CameraZone: { width: 200, height: 120 } },
  sound: { ...place(2400, 800), AudioSource2D: { minDistance: 60, maxDistance: 160 } },
  occluder: { ...place(0, 1600), LightOccluder2D: { pointCount: 4, points: SQUARE } },
  stroke: {
    ...place(800, 1600),
    LightOccluder2D: { closed: false, pointCount: 2, points: { a: -80, b: 0, c: 80, d: 0 } },
  },
  ray: { ...place(1600, 1600), RayCast2D: { targetX: 80, targetY: 0 } },
  under: { ...place(2400, 1600), Collider2D: box },
  over: { ...place(2400, 1600), Collider2D: box },
  barrel: {
    ...place(0, 2400),
    Sprite: { texture: "barrel.png" },
    Collider2D: { shape: "circle", radius: 32 },
  },
  beside: { ...place(2600, 1600), Collider2D: { ...box, halfHeight: 100 } },
};

const [folder] = process.argv.slice(2);
const editor = await TestEditor.open();
const { page } = editor;
await editor.restart();
await editor.stop();
await Bun.write(editor.file(SCENE), `${JSON.stringify({ entities }, null, 2)}\n`);
await editor.start();
await editor.command("scenes/shapes");
await Bun.sleep(1500);

let middle = { x: 0, y: 0 };
const spot = ([x, y]: Point) => ({ x: middle.x + x, y: middle.y + y });

/** Where its origin is on the screen. `beside` is how far the middle of its shape is from there. */
async function look(name: string, beside: Point = [0, 0]): Promise<void> {
  // The first time, the inspector opens, and the canvas gets narrower.
  for (let i = 0; i < 2; i++) {
    await editor.command(name);
    await editor.zoom("100%");
  }
  middle = await page.evaluate(() => {
    const canvas = document.querySelector("[data-canvas]")?.getBoundingClientRect();
    if (!canvas) throw new Error("there is no canvas");
    return { x: canvas.x + canvas.width / 2, y: canvas.y + canvas.height / 2 };
  });
  middle = spot([-beside[0], -beside[1]]);
}

async function saved(name: string, component: string): Promise<Fields> {
  await Bun.sleep(400);
  await page.press("Meta+s");
  await Bun.sleep(600);
  const scene = await Bun.file(editor.file(SCENE)).json();
  return scene.entities[name][component];
}

let failures = 0;
async function expect(what: string, name: string, component: string, wanted: Fields) {
  const is = await saved(name, component);
  const wrong = Object.keys(wanted).filter((field) => !isDeepStrictEqual(is[field], wanted[field]));
  if (folder !== undefined)
    await page.screenshot(join(folder, `${name}-${what.replaceAll(" ", "-")}.png`));
  failures += Number(wrong.length > 0);
  const result = wrong.map((f) => `${f} is ${JSON.stringify(is[f])}`).join(", ");
  console.log(`${name}, ${what}: ${result || "as it should be"}`);
}

const drag = (from: Point, to: Point) => page.drag(spot(from), spot(to));

await look("box");
await drag([60, 0], [90, 0]);
await expect("right side", "box", "Collider2D", { halfWidth: 75, offsetX: 15 });
await drag([15, -40], [15, -60]);
await expect("top side", "box", "Collider2D", { halfHeight: 50, offsetY: -10 });
await drag([90, 40], [100, 60]);
await expect("corner", "box", "Collider2D", { halfWidth: 80, offsetX: 20, halfHeight: 60 });
await page.type("90");
await page.press("Enter");
await expect("typed width", "box", "Collider2D", { halfWidth: 90, halfHeight: 60 });

await look("turned");
const along = (length: number): Point => [
  length * Math.cos(Math.PI / 6),
  length * Math.sin(Math.PI / 6),
];
await drag(along(60), along(90));
await expect("right side", "turned", "Collider2D", { halfWidth: 75, offsetX: 15, halfHeight: 40 });

await look("capsule");
await drag([0, -70], [0, -90]);
await expect("end", "capsule", "Collider2D", { radius: 30, halfHeight: 60 });
await drag([30, 0], [40, 0]);
await expect("side", "capsule", "Collider2D", { radius: 40, halfHeight: 60 });

await look("ball");
await drag([50, 0], [70, 0]);
await expect("dot", "ball", "Collider2D", { radius: 70 });
await drag([0, 70], [0, 90]);
await expect("line", "ball", "Collider2D", { radius: 90 });

await look("cone", [75, 0]);
const edge = (angle: number): Point => [150 * Math.cos(angle), 150 * Math.sin(angle)];
await drag(edge(0.6), edge(Math.PI / 4));
await expect("edge", "cone", "PointLight2D", { range: 150, cone: Math.PI / 2 });
await drag([150, 0], [170, 0]);
await expect("range", "cone", "PointLight2D", { range: 170, cone: Math.PI / 2 });

await look("link");
await drag([50, 20], [60, 30]);
await expect("end", "link", "NavLink", { startX: -50, startY: -20, endX: 60, endY: 30 });

await look("zone");
await drag([100, 60], [110, 70]);
await expect("corner", "zone", "CameraZone", { width: 220, height: 140 });

await look("sound");
await drag([60, 0], [80, 0]);
await expect("inner dot", "sound", "AudioSource2D", { minDistance: 80, maxDistance: 160 });
await drag([0, 160], [0, 140]);
await expect("outer line", "sound", "AudioSource2D", { minDistance: 80, maxDistance: 140 });

await look("occluder");
await drag([60, 60], [70, 70]);
await expect("corner", "occluder", "LightOccluder2D", { points: { ...SQUARE, e: 70, f: 70 } });
await page.click(spot([-60, -60]), { held: ["Alt"] });
await expect("corner away", "occluder", "LightOccluder2D", { pointCount: 3 });

await look("stroke");
await drag([0, 0], [0, 60]);
await expect("new corner", "stroke", "LightOccluder2D", {
  pointCount: 3,
  points: { "001": -80, "002": 0, "003": 0, "004": 60, "005": 80, "006": 0 },
});
await page.click(spot([-40, 30]));
const CLICKED = { "001": -80, "002": 0, "003": -40, "004": 30, "005": 0, "006": 60 };
await expect("new corner by a click", "stroke", "LightOccluder2D", {
  pointCount: 4,
  points: { ...CLICKED, "007": 80, "008": 0 },
});
await page.click(spot([2, 61]));
await expect("a click on a corner", "stroke", "LightOccluder2D", {
  pointCount: 4,
  points: { ...CLICKED, "007": 80, "008": 0 },
});

await look("ray", [40, 0]);
await drag([80, 0], [90, 10]);
await expect("end", "ray", "RayCast2D", { targetX: 90, targetY: 10 });

// Both lie in the same place. What is selected moves, also below the other one.
await look("over");
await drag([0, 0], [0, 40]);
await expect("moved", "over", "Transform2D", { x: 2400, y: 1640 });
await page.press("Meta+z");
await look("under");
await drag([0, 0], [0, 40]);
await expect("moved below another", "under", "Transform2D", { x: 2400, y: 1640 });
await drag([0, 40], [0, 3]);
await expect("lined up", "under", "Transform2D", { x: 2400, y: 1600 });

await drag([0, 0], [0, -58]);
await expect("lined up with an edge", "under", "Transform2D", { x: 2400, y: 1540 });

// Its picture is 44 pixels wide, and the handle of the collider 16 pixels from the middle.
await look("barrel");
await editor.zoom("50%");
await drag([8, 0], [58, 0]);
await expect("moved beside its handle", "barrel", "Transform2D", { x: 100, y: 2400 });
await drag([50, 16], [50, 41]);
await expect("moved on the line", "barrel", "Transform2D", { x: 100, y: 2450 });
await expect("still", "barrel", "Collider2D", { radius: 32 });
await drag([66, 25], [76, 25]);
await expect("dot", "barrel", "Collider2D", { radius: 52 });
await page.press("w");
await drag([76, 25], [101, 25]);
await expect("moved with the arm", "barrel", "Transform2D", { x: 150, y: 2450 });
await expect("still", "barrel", "Collider2D", { radius: 52 });
await page.press("q");

await page.click({ role: "button", name: "Snap to Grid" });
await look("ray", [45, 5]);
await drag([90, 10], [100, 20]);
await expect("on the grid", "ray", "RayCast2D", { targetX: 96, targetY: 16 });
await look("zone");
await drag([110, 0], [121, 0]);
await expect("side on the grid", "zone", "CameraZone", { width: 240, height: 140 });

// Presses faster than the answers of the service, each from the place before it.
await editor.command("over");
for (const key of ["ArrowRight", "ArrowRight", "Shift+ArrowDown", "ArrowDown"])
  await page.press(key);
await expect("arrow keys", "over", "Transform2D", { x: 2402, y: 1617 });
for (let i = 0; i < 3; i++) await page.press("ArrowRight");
await expect("more arrow keys", "over", "Transform2D", { x: 2405, y: 1617 });
await page.press("Meta+z");
await expect("undone as one step", "over", "Transform2D", { x: 2402, y: 1617 });

// The same with undo, redo and save between them.
for (const key of ["ArrowRight", "Meta+z", "ArrowDown", "Meta+z", "Meta+Shift+z", "ArrowDown"])
  await page.press(key);
await expect("moved after undo and redo", "over", "Transform2D", { x: 2402, y: 1619 });
await page.press("ArrowRight");
await page.press("Meta+s");
await Bun.sleep(800);
const { x } = (await Bun.file(editor.file(SCENE)).json()).entities.over.Transform2D;
if (x !== 2403) failures++;
console.log(`over, saved right after a key: ${x === 2403 ? "as it should be" : `x is ${x}`}`);

// A step in the history leads to what was there after it, in both directions.
await editor.command("History");
const step = (text: RegExp) => page.click({ css: "li button", name: text });
await step(/Width on zone/);
await expect("back to a step before", "over", "Transform2D", { x: 2400, y: 1600 });
await step(/Position X on over/);
await expect("forward to the last step", "over", "Transform2D", { x: 2403, y: 1619 });

if (page.logs.length > 0) console.log(`Logged by the page:\n${[...new Set(page.logs)].join("\n")}`);
process.exit(failures > 0 ? 1 : 0);
