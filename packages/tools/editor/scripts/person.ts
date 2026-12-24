import { t } from "../src/client/messages";
import type { TestEditor } from "./editor";
import type { Page, Target } from "./page";

export { t };

/** Of the page: what is in the panels at the right, and in those below the canvas. */
export const inspector = '[data-region="right"]';
export const below = '[data-region="bottom"]:not([data-strip])';
export const PLAY = "Meta+Enter";

export function expect(what: string, is: string, wanted: string): void {
  if (is !== wanted) throw new Error(`${what} is "${is}", not "${wanted}"`);
}

export type Person = ReturnType<typeof personAt>;

/** Somebody does this, in the workbench fixture with `scenes/cellar` open. It throws if something is wrong. */
export interface Task {
  readonly title: string;
  readonly run: () => Promise<void>;
  /** Title of a task in the same file that has to come first. */
  readonly after?: string;
}

/** Uses the editor and counts what that takes. Anything that does not count is done with `page` and `editor`. */
export function personAt(editor: TestEditor) {
  const { page } = editor;
  const spent = { clicks: 0, drags: 0, keys: 0 };

  async function click(target: Parameters<Page["click"]>[0], how?: Parameters<Page["click"]>[1]) {
    spent.clicks++;
    await page.click(target, how);
    await Bun.sleep(350);
  }
  async function key(keys: string) {
    spent.keys++;
    await page.press(keys);
    await Bun.sleep(350);
  }
  async function type(text: string) {
    spent.keys += text.length;
    await page.type(text);
    await Bun.sleep(300);
  }
  async function hold(letter: string, ms: number) {
    spent.keys++;
    await page.down(letter);
    await Bun.sleep(ms);
    await page.up(letter);
  }
  const input = (name: string): Target => ({ role: "textbox", name });
  async function fill(target: Target, text: string) {
    await click(target);
    await key("Meta+a");
    await type(text);
    await key("Enter");
  }

  /** In a field, or as plain text while the game runs. */
  async function valueOf(name: string): Promise<string> {
    await page.waitFor({ css: "input, output", name });
    return page.evaluate((label) => {
      const field = document.querySelector<HTMLInputElement | HTMLOutputElement>(
        `:is(input, output)[aria-label="${label}"]`,
      );
      return field?.value ?? "";
    }, name);
  }
  const textOf = (css: string): Promise<string> =>
    page.evaluate(
      (selector) =>
        [...document.querySelectorAll<HTMLElement>(selector)]
          .map((element) => element.innerText.replace(/\s+/g, " "))
          .join(" | "),
      css,
    );

  /** Opens what the task begins with, which does not count. */
  async function openScene(): Promise<void> {
    await editor.command("scenes/cellar");
    await Bun.sleep(1000);
    await editor.zoom(t.viewport.fit);
    await page.evaluate(
      (css) => document.querySelector<HTMLElement>(css)?.click(),
      `${inspector} [aria-label="${t.app.clearSearch}"]`,
    );
    await editor.scrollEntities("top");
  }

  return { editor, page, spent, click, key, type, hold, input, fill, valueOf, textOf, openScene };
}
