import { openWebView } from "@takten/tools-host";

export interface Target {
  readonly role?: string;
  /** Its whole accessible name, or a pattern for a part of it. */
  readonly name?: string | RegExp;
  readonly css?: string;
  /** Selector of something around it. */
  readonly within?: string;
  /** Of several; default the first. Negative numbers count from the end. */
  readonly nth?: number;
}

interface Spot {
  readonly x: number;
  readonly y: number;
}

interface Found extends Spot {
  readonly count: number;
  readonly isFree: boolean;
}

interface Wanted {
  readonly css: string;
  readonly name: string | null;
  readonly pattern: string | null;
  readonly within: string | null;
  readonly nth: number;
}

type Modifier = "Alt" | "Control" | "Meta" | "Shift";

const TIMEOUT_MS = 10_000;
const MODIFIERS: Readonly<Record<Modifier, number>> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const KEY_CODES: Readonly<Record<string, number>> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  " ": 32,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};

const ROLES: Readonly<Record<string, string>> = {
  button: "button:not([role]), [role=button]",
  textbox: "input:not([type]), input[type=text], input[type=search], textarea, [role=textbox]",
};

const wantedOf = ({ role, name, css, within, nth = 0 }: Target): Wanted => ({
  css: css ?? (role === undefined ? "*" : (ROLES[role] ?? `[role=${role}]`)),
  name: typeof name === "string" ? name : null,
  pattern: name instanceof RegExp ? name.source : null,
  within: within ?? null,
  nth,
});

/** Runs in the page. Scrolls to the element, and says where its centre is once it has stopped moving. */
async function locate({ css, name, pattern, within, nth }: Wanted): Promise<Found | null> {
  const nameOf = (element: HTMLElement) => {
    const by = element.getAttribute("aria-labelledby");
    const label = by === null ? null : document.getElementById(by)?.innerText;
    const text = element.getAttribute("aria-label") ?? label ?? element.innerText;
    return text.replace(/\s+/g, " ").trim();
  };
  const all = [...document.querySelectorAll<HTMLElement>(css)].filter((element) => {
    if (!element.checkVisibility({ visibilityProperty: true })) return false;
    if (within !== null && !element.closest(within)) return false;
    if (name !== null) return nameOf(element) === name;
    return pattern === null || new RegExp(pattern).test(nameOf(element));
  });
  const element = all.at(nth);
  if (!element) return null;
  element.scrollIntoView({ block: "nearest", inline: "nearest" });
  const before = element.getBoundingClientRect();
  await new Promise((resolve) => setTimeout(resolve, 60));
  const { x, y, width, height } = element.getBoundingClientRect();
  if (x !== before.x || y !== before.y || width === 0 || height === 0) return null;
  const at = { x: x + width / 2, y: y + height / 2 };
  const top = document.elementFromPoint(at.x, at.y);
  return {
    ...at,
    count: all.length,
    isFree: element.contains(top) || top?.contains(element) === true,
  };
}

/** A page in Chrome without a window, used like a person does: with the mouse and the keyboard. */
export class Page implements Disposable {
  /** Errors and warnings of the page. */
  readonly logs: string[] = [];

  private constructor(private readonly view: Bun.WebView) {}

  static async open(width: number, height: number): Promise<Page> {
    const page = new Page(await openWebView({ width, height, chrome: true }));
    await page.resize(width, height);
    await page.watchLogs();
    return page;
  }

  [Symbol.dispose](): void {
    this.view.close();
  }

  resize(width: number, height: number): Promise<unknown> {
    const size = { width, height, deviceScaleFactor: 1, mobile: false };
    return this.view.cdp("Emulation.setDeviceMetricsOverride", size);
  }

  /** Also when only the part behind `#` differs. */
  async goto(url: string): Promise<void> {
    await this.view.navigate("about:blank");
    await this.view.navigate(url);
  }

  reload(): Promise<void> {
    return this.view.reload();
  }

  async evaluate<A extends readonly unknown[], R>(
    run: (...args: A) => R,
    ...args: A
  ): Promise<Awaited<R>> {
    const given = args.map((arg) => JSON.stringify(arg)).join(", ");
    return (await this.view.evaluate(`(${run.toString()})(${given})`)) as Awaited<R>;
  }

  async waitFor(target: Target): Promise<Spot> {
    const wanted = wantedOf(target);
    const end = Date.now() + TIMEOUT_MS;
    let found: Found | null = null;
    while (Date.now() < end) {
      found = await this.evaluate(locate, wanted);
      if (found?.isFree) return found;
      await Bun.sleep(50);
    }
    const { name, ...rest } = target;
    const what = JSON.stringify({ ...rest, ...(name !== undefined && { name: String(name) }) });
    throw new Error(`[page] ${found ? "something covers" : "there is no"} ${what}`);
  }

  async waitUntilGone(target: Target): Promise<void> {
    const end = Date.now() + TIMEOUT_MS;
    while ((await this.count(target)) > 0) {
      if (Date.now() > end) throw new Error(`[page] ${JSON.stringify(target)} does not go away`);
      await Bun.sleep(50);
    }
  }

  async count(target: Target): Promise<number> {
    return (await this.evaluate(locate, wantedOf(target)))?.count ?? 0;
  }

  async click(
    target: Target | Spot,
    { button = "left", held = [] }: { button?: "left" | "right"; held?: readonly Modifier[] } = {},
  ): Promise<void> {
    const at = "x" in target ? target : await this.waitFor(target);
    const modifiers = held.reduce((sum, key) => sum | MODIFIERS[key], 0);
    await this.mouse("mouseMoved", at, { modifiers });
    await this.mouse("mousePressed", at, { button, clickCount: 1, modifiers });
    await this.mouse("mouseReleased", at, { button, clickCount: 1, modifiers });
  }

  async move(to: Spot): Promise<void> {
    await this.mouse("mouseMoved", to);
  }

  /** Replaces the text of a field. */
  async fill(target: Target, text: string): Promise<void> {
    await this.click(target);
    await this.press("Meta+a");
    await this.type(text);
    await this.press("Enter");
  }

  async drag(from: Spot, to: Spot, beforeRelease?: () => Promise<void>): Promise<void> {
    const steps = 10;
    await this.mouse("mouseMoved", from);
    await this.mouse("mousePressed", from, { button: "left", clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      const x = from.x + ((to.x - from.x) * i) / steps;
      const y = from.y + ((to.y - from.y) * i) / steps;
      await this.mouse("mouseMoved", { x, y }, { button: "left", buttons: 1 });
    }
    // A browser only drops where the drag has rested for a moment.
    await Bun.sleep(60);
    await this.mouse("mouseMoved", to, { button: "left", buttons: 1 });
    await Bun.sleep(60);
    try {
      await beforeRelease?.();
    } finally {
      await this.mouse("mouseReleased", to, { button: "left", clickCount: 1 });
    }
  }

  /** For example `Meta+Shift+z`. */
  async press(keys: string): Promise<void> {
    await this.down(keys);
    await this.up(keys);
  }

  async down(keys: string): Promise<void> {
    const { key, ...event } = keyEvent(keys);
    const text =
      key === "Enter" ? "\r" : key.length === 1 && event.modifiers === 0 ? key : undefined;
    // Chrome leaves these to the menu of the app, which a page without a window does not have.
    const commands = keys === "Meta+a" ? ["selectAll"] : [];
    const type = text === undefined ? "rawKeyDown" : "keyDown";
    await this.view.cdp("Input.dispatchKeyEvent", { type, key, text, commands, ...event });
  }

  async up(keys: string): Promise<void> {
    await this.view.cdp("Input.dispatchKeyEvent", { type: "keyUp", ...keyEvent(keys) });
  }

  async type(text: string): Promise<void> {
    for (const letter of text) {
      if (/[\w ]/.test(letter) && letter < "\u007f") await this.press(letter);
      else await this.view.cdp("Input.insertText", { text: letter });
    }
  }

  async screenshot(path: string): Promise<void> {
    const { data } = await this.view.cdp<{ data: string }>("Page.captureScreenshot", {
      format: "png",
    });
    await Bun.write(path, Buffer.from(data, "base64"));
  }

  private mouse(type: string, at: Spot, more: Readonly<Record<string, unknown>> = {}) {
    return this.view.cdp("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, ...more });
  }

  private async watchLogs(): Promise<void> {
    type Value = { readonly value?: unknown; readonly description?: string };
    const textOf = (values: readonly Value[]) =>
      values.map(({ value, description }) => String(value ?? description)).join(" ");
    this.view.addEventListener("Runtime.consoleAPICalled", (event) => {
      const { type, args } = (event as MessageEvent<{ type: string; args: Value[] }>).data;
      if (type === "error" || type === "warning") this.logs.push(`${type}: ${textOf(args)}`);
    });
    this.view.addEventListener("Runtime.exceptionThrown", (event) => {
      type Thrown = { exceptionDetails: { text: string; exception?: Value } };
      const { text, exception } = (event as MessageEvent<Thrown>).data.exceptionDetails;
      this.logs.push(`thrown: ${exception?.description ?? text}`);
    });
    await this.view.cdp("Runtime.enable");
  }
}

function keyEvent(keys: string) {
  const parts = keys.split("+");
  const key = parts.pop() as string;
  const isLetter = /^[a-z]$/i.test(key);
  const isDigit = /^\d$/.test(key);
  return {
    key,
    code: isLetter
      ? `Key${key.toUpperCase()}`
      : isDigit
        ? `Digit${key}`
        : key === " "
          ? "Space"
          : key,
    modifiers: parts.reduce((sum, part) => sum | MODIFIERS[part as Modifier], 0),
    windowsVirtualKeyCode: KEY_CODES[key] ?? key.toUpperCase().charCodeAt(0),
  };
}
