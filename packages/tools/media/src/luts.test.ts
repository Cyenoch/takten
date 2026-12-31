import { expect, test } from "bun:test";
import { packCube } from "./luts";

test("Cube imports report invalid samples before publication", () => {
  const read = (text: string) => packCube("grade.cube", text);
  expect(() => read("LUT_3D_SIZE 64")).toThrow("grade.cube:1");
  expect(() => read("LUT_3D_SIZE 16\n0 NaN 0")).toThrow("grade.cube:2");
  expect(() => read("DOMAIN_MIN -1 0 0")).toThrow("DOMAIN_MIN");
  expect(() => read("LUT_3D_SIZE 16\n0 0 0")).toThrow("4096 LUT entries, got 1");
  const text = 'TITLE "Grade"\r\nLUT_3D_SIZE 16\r\n' + "0 5E-1 1 # sample\r\n".repeat(4096);
  expect(read(text).slice(0, 4)).toEqual(new Uint8Array([0, 128, 255, 255]));
  expect(() => read(text + "0 0 0")).toThrow("grade.cube:4099");
});
