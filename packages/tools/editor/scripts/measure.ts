import type { Page } from "./page";

export interface Contrast {
  readonly checked: number;
  /** What is hard to read. */
  readonly bad: readonly string[];
}

/** Every text and icon against what is really behind it, by drawing the colours. 4.5 for text, 3 for icons. */
export const contrast = (page: Page): Promise<Contrast> =>
  page.evaluate(() => {
    type Rgb = readonly [number, number, number];
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const brush = canvas.getContext("2d", { willReadFrequently: true });
    if (!brush) throw new Error("no 2D canvas");
    const paint = (colors: readonly string[]): Rgb => {
      for (const color of ["#fff", ...colors]) {
        brush.fillStyle = color;
        brush.fillRect(0, 0, 1, 1);
      }
      const [r = 0, g = 0, b = 0] = brush.getImageData(0, 0, 1, 1).data;
      return [r, g, b];
    };
    const luminance = (color: Rgb) => {
      const linear = color.map((value) => {
        const part = value / 255;
        return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
      });
      return [0.2126, 0.7152, 0.0722].reduce((sum, k, i) => sum + k * (linear[i] ?? 0), 0);
    };
    const bad = new Map<string, string>();
    let checked = 0;
    const check = (element: Element, what: string, color: string, least: number) => {
      const { width, height } = element.getBoundingClientRect();
      const isOff = element.closest(
        "[data-disabled], [disabled], [aria-disabled=true], .canvas-host",
      );
      if (isOff || width === 0 || height === 0) return;
      checked++;
      const behind: string[] = [];
      for (let at: Element | null = element; at; at = at.parentElement) {
        behind.unshift(getComputedStyle(at).backgroundColor);
      }
      const back = paint(behind);
      const front = paint([...behind, color]);
      const [dark = 0, light = 0] = [luminance(back), luminance(front)].sort((a, b) => a - b);
      const ratio = (light + 0.05) / (dark + 0.05);
      if (ratio >= least) return;
      const name =
        element.textContent || element.closest("[aria-label]")?.getAttribute("aria-label");
      bad.set(
        `${what} ${front} ${back}`,
        `${ratio.toFixed(2)} < ${least}: ${what} "${name?.slice(0, 30)}" rgb(${front}) on rgb(${back})`,
      );
    };
    for (const element of document.querySelectorAll("body *")) {
      const style = getComputedStyle(element);
      if (style.visibility === "hidden") continue;
      const hasText = [...element.childNodes].some(
        (n) => n.nodeType === 3 && n.textContent?.trim(),
      );
      if (hasText) check(element, "text", style.color, 4.5);
      if (element.matches("input:is([type=text], [type=search], :not([type]))")) {
        check(element, "input", style.color, 4.5);
      }
      if (element instanceof SVGSVGElement && style.stroke !== "none") {
        check(element, "icon", style.color, 3);
      }
    }
    return { checked, bad: [...bad.values()] };
  });

/** Texts that end in "…" or at the edge of their box. */
export const cutOff = (page: Page): Promise<readonly string[]> =>
  page.evaluate(() => {
    const all = document.querySelectorAll<HTMLElement>(
      "button, span, p, h2, h3, label, [role=tab], [role=status], input",
    );
    const cut = [...all].filter(
      (element) =>
        element.clientWidth > 1 &&
        element.scrollWidth > element.clientWidth + 1 &&
        getComputedStyle(element).overflowX !== "visible" &&
        (element instanceof HTMLInputElement ||
          [...element.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim())),
    );
    const textOf = (element: HTMLElement) =>
      element instanceof HTMLInputElement
        ? `${element.getAttribute("aria-label")}=${element.value || element.placeholder}`
        : element.textContent;
    return [
      ...new Set(cut.map((e) => `${textOf(e)?.slice(0, 50)} (${e.clientWidth}/${e.scrollWidth})`)),
    ];
  });

/** The part of the window that the canvas has, in percent. */
export const canvasShare = (page: Page): Promise<number> =>
  page.evaluate(() => {
    const canvas = document.querySelector("[data-canvas]");
    if (!canvas) throw new Error("there is no canvas");
    const { width, height } = canvas.getBoundingClientRect();
    return (width * height * 100) / (innerWidth * innerHeight);
  });
