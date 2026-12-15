import { expect, test } from "bun:test";
import { join } from "node:path";

import { editorStyles } from "./styles";

test("every variable that the styles use has a value", async () => {
  const styles = editorStyles();
  const { success } = await Bun.build({
    entrypoints: [join(import.meta.dir, "ui/index.ts")],
    target: "browser",
    plugins: [styles.plugin],
  });
  expect(success).toBe(true);
  const css = await styles.css();
  // Base UI sets the others on its elements, and StyleX those with a second dash.
  const used = new Set(css.match(/(?<=var\()--x\w+/g));
  const defined = new Set(css.match(/(?<=[{;])--[\w-]+(?=:)/g));
  expect(used.size).toBeGreaterThan(5);
  expect([...used].filter((name) => !defined.has(name))).toEqual([]);
});
