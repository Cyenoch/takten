import { matchLocale } from "@takten/i18n/locales";
import { Effect } from "effect";
import type { StartConfig } from "./start";
import { GAME_SCRIPT } from "./web";
import { contrastInk } from "./webScreen";

const messages = {
  en: {
    computer: "Continue on a computer",
    small: "This screen is too small to play comfortably. Open the game link in a desktop browser.",
    copy: "Copy game link",
    copied: "Game link copied",
    manual: "Select and copy the link below.",
    enlarge: "Enlarge your window",
    rotate: "Rotate your device",
    ready: "The game will start as soon as there’s enough room.",
  },
  "zh-CN": {
    computer: "请在电脑上继续",
    small: "屏幕太小，操作起来不方便。请复制游戏链接，在电脑浏览器里打开。",
    copy: "复制游戏链接",
    copied: "已复制游戏链接",
    manual: "请手动复制下方链接。",
    enlarge: "请放大浏览器窗口",
    rotate: "请旋转设备",
    ready: "空间足够时，游戏会自动开始。",
  },
};

type Prompt = "computer" | "enlarge" | "rotate";

function guidance(config: StartConfig, prompt: Prompt) {
  const language = matchLocale(navigator.languages, ["en", "zh-CN"] as const) ?? "en";
  const text = messages[language];
  const root = document.createElement("main");
  root.id = "viewport-guide";
  root.lang = language;
  root.style.setProperty("--ink", config.foreground);
  root.style.setProperty("--base", config.background);
  root.style.setProperty("--shade", `${config.background}d1`);
  if (config.backgroundImageUrl) {
    root.style.setProperty("--art", `url(${JSON.stringify(config.backgroundImageUrl)})`);
  }
  root.innerHTML = `<style>
    #viewport-guide {
      position: fixed; inset: 0; overflow: auto; display: flex; flex-direction: column;
      color: var(--ink); background: var(--base) var(--art, none) 65% 30% / cover;
      font: 16px/1.5 system-ui, sans-serif; overflow-wrap: anywhere;
    }
    #viewport-guide section {
      --fade: clamp(48px, 20vh, 160px);
      margin-top: auto; padding: var(--fade) max(7vw, 24px, env(safe-area-inset-right))
        max(9vh, 24px, env(safe-area-inset-bottom)) max(7vw, 24px, env(safe-area-inset-left));
      background: linear-gradient(transparent, var(--shade) var(--fade), var(--base));
    }
    #viewport-guide h1 { margin: 0; font-size: clamp(26px, 5vw, 44px); line-height: 1.15; text-wrap: balance; }
    #viewport-guide p { margin: 12px 0 0; max-width: 42ch; text-wrap: pretty; }
    #viewport-guide :is(button, input) {
      box-sizing: border-box; min-height: 48px; max-width: 100%; margin-top: 24px;
      font: inherit; color: inherit; padding: 10px 22px; border: 0; border-radius: 8px;
    }
    #viewport-guide button { cursor: pointer; font-weight: 700; }
    #viewport-guide button:hover { filter: brightness(1.08); }
    #viewport-guide button:active { transform: scale(.98); }
    #viewport-guide input {
      width: min(100%, 42ch); background: var(--base);
      background-color: color-mix(in srgb, currentColor 12%, transparent);
    }
    #viewport-guide :focus-visible { outline: 2px solid var(--ink); outline-offset: 4px; }
  </style>
  <section aria-live="polite"><h1></h1><p></p></section>`;
  const section = root.querySelector("section")!;
  section.querySelector("h1")!.textContent = text[prompt];
  const detail = section.querySelector("p")!;
  detail.textContent = prompt === "computer" ? text.small : text.ready;
  if (prompt !== "computer") return root;

  const button = section.appendChild(document.createElement("button"));
  const accent = config.accent ?? config.foreground;
  button.style.backgroundColor = accent;
  button.style.color = contrastInk(accent);
  button.textContent = text.copy;
  button.onclick = async () => {
    const link = location.origin + location.pathname;
    button.disabled = true;
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      if (!root.isConnected) return;
      detail.textContent = text.manual;
      const input = document.createElement("input");
      input.readOnly = true;
      input.value = link;
      input.setAttribute("aria-label", text.copy);
      button.replaceWith(input);
      input.focus();
      input.select();
      return;
    }
    button.textContent = text.copied;
    button.disabled = false;
  };
  return root;
}

export interface ViewportRequirements {
  readonly width: number;
  readonly height: number;
  readonly aspect: number | null;
  readonly touchQuery: string;
  readonly rotationQuery: string | undefined;
}

function fits(frame: DOMRect, safe: DOMRect, minimum: ViewportRequirements) {
  return (
    Math.min(frame.right, safe.right) - Math.max(frame.left, safe.left) >= minimum.width &&
    Math.min(frame.bottom, safe.bottom) - Math.max(frame.top, safe.top) >= minimum.height
  );
}

/** Predict only the prompt. Always remeasure the actual surface before starting. */
function fitsRotated(safe: DOMRect, minimum: ViewportRequirements) {
  const { aspect } = minimum;
  const width = aspect ? Math.min(innerHeight, innerWidth * aspect) : innerHeight;
  const height = aspect ? Math.min(innerWidth, innerHeight / aspect) : innerWidth;
  return fits(
    new DOMRect((innerHeight - width) / 2, (innerWidth - height) / 2, width, height),
    new DOMRect(safe.top, safe.left, safe.height, safe.width),
    minimum,
  );
}

/** Wait before opening the loading screen or letting the browser request the game. */
export function waitForViewport(config: StartConfig, minimum: ViewportRequirements) {
  const game = document.getElementById("game")!;
  const safe = document.body.appendChild(document.createElement("div"));
  safe.style.cssText =
    "position:fixed;visibility:hidden;inset:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
  const touch = matchMedia(minimum.touchQuery);
  const rotate = minimum.rotationQuery ? matchMedia(minimum.rotationQuery) : undefined;

  return Effect.runPromise(
    Effect.callback<void>((resume) => {
      let current: Prompt | undefined;
      let guide: HTMLElement | undefined;
      const observer = new ResizeObserver(update);
      const cleanup = () => {
        observer.disconnect();
        touch.removeEventListener("change", update);
        rotate?.removeEventListener("change", update);
        guide?.remove();
        safe.remove();
      };

      function update() {
        const bounds = safe.getBoundingClientRect();
        if (!rotate?.matches && fits(game.getBoundingClientRect(), bounds, minimum)) {
          cleanup();
          resume(Effect.void);
          return;
        }
        const prompt = !touch.matches
          ? "enlarge"
          : (!rotate || rotate.matches) && fitsRotated(bounds, minimum)
            ? "rotate"
            : "computer";
        if (prompt === current) return;
        current = prompt;
        guide?.remove();
        guide = document.body.appendChild(guidance(config, prompt));
      }

      touch.addEventListener("change", update);
      rotate?.addEventListener("change", update);
      observer.observe(game);
      observer.observe(safe);
      update();
      return Effect.sync(cleanup);
    }),
  );
}

/** The loading screen binds its error handler to this empty module before we set src. */
export function loadGame() {
  document.getElementById("rotate")?.removeAttribute("hidden");
  const script = document.getElementById(GAME_SCRIPT) as HTMLScriptElement;
  script.src = script.dataset.src!;
}
