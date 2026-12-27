import { expect, test } from "bun:test";
import { Triangle, Vector3 } from "three";
import { certifyDeviation } from "./spatialLevels";

const panel = (x: number, y: number, size = 1) =>
  new Triangle(new Vector3(x, y, 0), new Vector3(x + size, y, 0), new Vector3(x, y + size, 0));

test("dense panels certify in either order and reject a missing panel in either level", () => {
  const rows = Array.from({ length: 2500 }, (_, i) => panel(2 * (i % 50), 2 * Math.floor(i / 50)));
  const reversed = [...rows].reverse();
  certifyDeviation(rows, reversed, 0.1, "facade");
  const missing = reversed.slice(1);
  expect(() => certifyDeviation(rows, missing, 0.1, "facade")).toThrow("facade: deviation exceeds");
  expect(() => certifyDeviation(missing, rows, 0.1, "facade")).toThrow("facade: deviation exceeds");
});

test("three matching corners cannot certify a missing interior", () => {
  const corners = [panel(0, 0, 0.04), panel(0.96, 0, 0.04), panel(0, 0.96, 0.04)];
  expect(() => certifyDeviation([panel(0, 0)], corners, 0.1, "roof")).toThrow(
    "roof: deviation exceeds",
  );
});

test("exterior walls on opposite model bounds certify up to the declared deviation", () => {
  const wall = (x: number) =>
    new Triangle(new Vector3(x, 0, 0), new Vector3(x, 1, 0), new Vector3(x, 0, 1));
  const shell = [wall(-14), wall(14)];
  certifyDeviation(shell, [wall(-14), wall(14.5)], 0.5, "shell");
  expect(() => certifyDeviation(shell, [wall(-14), wall(14.51)], 0.5, "shell")).toThrow(
    "shell: deviation exceeds",
  );
});
