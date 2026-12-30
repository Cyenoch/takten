import { expect, test } from "bun:test";
import { spriteSurface } from "./index";

test("a skin selects matching trimmed cells without changing the other part or its response", () => {
  const paths: string[] = [];
  const load = (path: string) => paths.push(path);
  const region = "#xywh=64,0,52,60&trim=6,2,64,64";
  const cloth = spriteSurface(
    "tunic",
    { color: "linen.png", normal: { atlas: "linen-n.png", strength: 0.2 } },
    load,
  );
  const metal = spriteSurface(
    "buckle",
    {
      color: "brass.png" + region,
      normal: { atlas: "brass-n.png", specular: 0.9 },
      emissionMask: "brass-m.png",
    },
    load,
  );
  expect(paths[metal.sprite.texture - 1]).toBe("brass.png" + region);
  expect(paths[metal.normal!.texture - 1]).toBe("brass-n.png" + region);
  expect(paths[metal.map - 1]).toBe("brass-m.png" + region);
  expect(metal.normal?.specular).toBe(0.9);
  expect(cloth.normal).toEqual({ texture: 2, strength: 0.2, specular: 0 });
  expect(cloth.sprite).toEqual({ texture: 1 });
  expect(() =>
    spriteSurface("buckle", { color: "b.png", emissionMask: "bad.png#xywh=1,2,3,4" }, load),
  ).toThrow(/buckle.*emissionMask/);
});
