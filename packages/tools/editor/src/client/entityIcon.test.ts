import { expect, test } from "bun:test";

import { iconOf, type EntityIcon } from "./entityIcon";

const icons: readonly EntityIcon[] = [
  { component: "Collider2D", icon: "grid" },
  { component: "Collider2D", icon: "window", when: ({ isSensor }) => isSensor === true },
  { component: "Sprite", icon: "scene" },
  { component: "SpawnPoint", icon: "pin" },
];

test("an entity gets the icon that was added last of those that fit it, so a game can name its own", () => {
  expect(iconOf(icons, { Transform2D: {}, Collider2D: {} })).toBe("grid");
  expect(iconOf(icons, { Transform2D: {}, Collider2D: { isSensor: true } })).toBe("window");
  expect(iconOf(icons, { SpawnPoint: {}, Sprite: {}, Collider2D: {} })).toBe("pin");
});

test("without one, a place in the scene, a group and a mere holder of values still differ", () => {
  expect(iconOf(icons, { Transform2D: {} })).toBe("place");
  expect(iconOf(icons, { Transform2D: {} }, true)).toBe("group");
  expect(iconOf(icons, { Rules: {} })).toBe("entity");
});
