import type { AuthoringScript } from "@takten/commands";
import { createRng } from "@takten/math";

import type * as authoring from "../src/authoring";

const placeLamps: AuthoringScript<typeof authoring> = ({ files, args, seed }) => {
  const file = "scenes/cellar.scene";
  if (!files[file]) throw new Error(`Missing ${file}`);
  const spacing = args.spacing ?? 160;
  if (typeof spacing !== "number" || spacing <= 0) throw new Error("Expected positive spacing");
  const random = createRng(seed);
  return Array.from({ length: 12 }, (_, i) => ({
    name: "prefab.instantiate" as const,
    input: {
      file,
      entity: `hall-lamp-${i + 1}`,
      prefab: "prefabs/lamp",
      ...(i > 0 ? { parent: "hall-lamp-1" } : {}),
      overrides: {
        lamp: {
          Transform2D: {
            x: i === 0 ? 256 : i * spacing,
            y: i === 0 ? 320 : Math.floor(random() * 32),
          },
        },
      },
    },
  }));
};

export default placeLamps;
