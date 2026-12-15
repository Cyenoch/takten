import { constants, cpSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { atExit, temporaryFolder } from "@takten/tools-host";

import { Page, type Target } from "./page";

const CHECKOUT = resolve(import.meta.dir, "../../../..");

const copy = (from: string, to: string) =>
  cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    filter: (path) => !/\/(?:\.takten|dist)$/.test(path),
  });

export interface Look {
  readonly scheme: "light" | "dark";
  readonly density: "compact" | "roomy";
}

/**
 * The editor with a project of `examples` in a copy of the checkout: the work of others does not reload the page in the
 * middle of something, and nothing that is done in the editor gets into the real project.
 */
export class TestEditor {
  private server: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
  private link = "";

  private constructor(
    readonly page: Page,
    /** Of the copied checkout. */
    readonly root: string,
    /** Of the copied packages. */
    readonly packages: string,
    private project: string,
  ) {}

  static async open(project = "lampwright"): Promise<TestEditor> {
    const { path } = await temporaryFolder("takten-editor-");
    copy(join(CHECKOUT, "packages"), join(path, "packages"));
    copy(join(CHECKOUT, "examples"), join(path, "examples"));
    symlinkSync(join(CHECKOUT, "node_modules"), join(path, "node_modules"));
    await Bun.write(join(path, "package.json"), Bun.file(join(CHECKOUT, "package.json")));
    await Bun.write(
      join(path, "THIRD_PARTY_NOTICES.md"),
      Bun.file(join(CHECKOUT, "THIRD_PARTY_NOTICES.md")),
    );
    const packages = join(path, "packages");
    const editor = new TestEditor(await Page.open(1440, 900), path, packages, project);
    atExit(() => editor.server?.kill());
    return editor;
  }

  private get cli(): string {
    return join(this.packages, "tools/cli/src/main.ts");
  }

  /** In the project. */
  file(path: string): string {
    return join(this.root, "examples", this.project, path);
  }

  /** The project as it is in the checkout, opened by a new server and by somebody who was never here. */
  async restart(look: Look = { scheme: "light", density: "compact" }): Promise<void> {
    await this.stop();
    for (const folder of ["assets", "prefabs", "scenes"]) {
      const original = join(CHECKOUT, "examples", this.project, folder);
      if (!existsSync(original)) continue;
      rmSync(this.file(folder), { recursive: true });
      copy(original, this.file(folder));
    }
    await this.start(look);
  }

  /** Makes the project, for one that `examples` does not have. */
  create(): void {
    const { success, stderr } = Bun.spawnSync([process.execPath, this.cli, "new", this.file(".")]);
    if (!success) throw new Error(`[editor] no new project: ${stderr.toString()}`);
  }

  async start(look: Look = { scheme: "light", density: "compact" }): Promise<void> {
    this.server = Bun.spawn([process.execPath, this.cli, "editor", this.file("."), "--port", "0"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    this.link = await linkIn(this.server.stdout);
    // Any page of the same origin: the editor would keep what is cleared here.
    await this.page.goto(new URL("/none", this.link).href);
    await this.page.evaluate((value) => {
      sessionStorage.clear();
      localStorage.clear();
      localStorage.setItem("takten-editor.look", value);
    }, JSON.stringify(look));
    await this.load();
  }

  async load(): Promise<void> {
    await this.page.goto(this.link);
    await this.page.waitFor({ role: "treeitem" });
    // The edit view loads its images.
    await Bun.sleep(3000);
  }

  async stop(): Promise<void> {
    this.server?.kill();
    await this.server?.exited;
    this.server = undefined;
  }

  row(name: string): Target {
    return { role: "treeitem", name };
  }

  /** Runs a command by its name, or opens a file or entity. */
  async command(text: string): Promise<void> {
    await this.page.press("Meta+k");
    await this.page.waitFor({ css: "[role=dialog] input" });
    await this.page.type(text);
    // On a busy machine the list is later than the text.
    await this.page.waitFor({ css: "[role=dialog] [role=option][data-highlighted]" });
    await Bun.sleep(300);
    await this.page.press("Enter");
    await this.page.waitUntilGone({ css: "[role=dialog]" });
    await Bun.sleep(300);
  }

  /** To an entry of the zoom menu. */
  async zoom(to: string): Promise<void> {
    await this.page.click({ role: "button", name: /\d+%/, within: "[data-canvas]" });
    await this.page.click({ css: "[role^=menuitem]", name: to });
    await Bun.sleep(500);
  }

  async focusCanvas(): Promise<void> {
    await this.page.evaluate(() =>
      document.querySelector<HTMLElement>("[data-canvas] [role=application]")?.focus(),
    );
  }

  async scrollEntities(to: "top" | "bottom"): Promise<void> {
    await this.page.evaluate((place) => {
      const tree = document.querySelector("[role=tree]");
      if (tree) tree.scrollTop = place === "top" ? 0 : tree.scrollHeight;
    }, to);
    await Bun.sleep(250);
  }
}

async function linkIn(output: ReadableStream<Uint8Array>): Promise<string> {
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of output) {
    text += decoder.decode(chunk, { stream: true });
    const link = /http\S+(?=\s)/.exec(text)?.[0];
    if (link !== undefined) return link;
  }
  throw new Error(`[editor] it ended without a link: ${text}`);
}
