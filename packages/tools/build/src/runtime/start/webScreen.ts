import type { StartProblem, StartScreen } from "@takten/platform";

import { TAKTEN_MARK_SVG, TAKTEN_SPLASH_EMBLEM_SVG } from "./taktenBrand";

const DEFAULT_ACCENT = "#22b8cf";
const DEFAULT_APPEAR_DELAY_MS = 200;
const FADE_OUT_MS = 240;

const ERROR_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4.5"/><circle cx="12" cy="17.2" r="0.6" fill="currentColor" stroke="none"/></svg>`;

/** Picks high-contrast button ink (`#090d14` or `#f8fafc`) for any `#rrggbb` button surface. */
export function contrastInk(hex: string): string {
  const match = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(hex);
  if (!match) return "#090d14";
  const channel = (s: string) => {
    const v = Number.parseInt(s, 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum =
    0.2126 * channel(match[1] as string) +
    0.7152 * channel(match[2] as string) +
    0.0722 * channel(match[3] as string);
  return lum > 0.34 ? "#090d14" : "#f8fafc";
}

export const WEB_START_SCREEN_CSS = `
.engine-start{
  position:fixed;inset:0;z-index:1000;
  display:flex;flex-direction:column;align-items:center;
  overflow:auto;box-sizing:border-box;
  padding:max(28px,env(safe-area-inset-top)) max(24px,env(safe-area-inset-right)) max(18px,env(safe-area-inset-bottom)) max(24px,env(safe-area-inset-left));
  font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",system-ui,sans-serif;
  text-align:center;-webkit-font-smoothing:antialiased;
  isolation:isolate;
  transition:opacity ${FADE_OUT_MS}ms cubic-bezier(.22,1,.36,1),transform ${FADE_OUT_MS}ms cubic-bezier(.22,1,.36,1);
}
.engine-start::before{
  content:"";position:fixed;inset:0;z-index:-2;pointer-events:none;
  background:radial-gradient(ellipse 72% 52% at 50% 38%,color-mix(in srgb,var(--tk-accent) 13%,transparent),transparent 72%);
}
.engine-start.tk-leaving{opacity:0;transform:scale(1.014);pointer-events:none}
.engine-start .tk-bg{
  position:fixed;inset:0;z-index:-3;pointer-events:none;
  background-size:cover;background-position:center;background-repeat:no-repeat;
}
.engine-start .tk-bg::after{
  content:"";position:absolute;inset:0;
  background:radial-gradient(ellipse 80% 70% at 50% 42%,rgba(0,0,0,.28) 0%,rgba(0,0,0,.72) 100%);
}
.engine-start .tk-stage{
  margin:auto;width:100%;max-width:420px;
  display:flex;flex-direction:column;align-items:center;
  animation:tk-appear 280ms cubic-bezier(.22,1,.36,1) var(--tk-delay,200ms) both;
}
.engine-start.tk-failed .tk-stage{animation-delay:0ms}
.engine-start .tk-emblem{
  width:76px;height:76px;display:flex;align-items:center;justify-content:center;
  filter:drop-shadow(0 12px 28px rgba(0,0,0,.42));
  transition:width 180ms ease,height 180ms ease;
}
.engine-start.tk-failed .tk-emblem{width:48px;height:48px}
.engine-start .tk-emblem svg{width:100%;height:100%;display:block}
.engine-start:not(.tk-failed) .tk-b1{animation:tk-beat 1.65s ease-in-out 0s infinite}
.engine-start:not(.tk-failed) .tk-b2{animation:tk-beat 1.65s ease-in-out .22s infinite}
.engine-start:not(.tk-failed) .tk-b3{animation:tk-beat 1.65s ease-in-out .44s infinite}
.engine-start .tk-logo{
  display:block;max-width:min(300px,72vw);max-height:152px;width:auto;height:auto;
  object-fit:contain;filter:drop-shadow(0 10px 26px rgba(0,0,0,.38));
}
.engine-start.tk-failed .tk-logo{max-height:76px}
.engine-start .tk-title{
  margin:20px 0 0;font-size:clamp(21px,3.4vw,29px);font-weight:700;
  letter-spacing:-.025em;line-height:1.18;max-width:100%;overflow-wrap:anywhere;
}
.engine-start .tk-sub{
  margin:6px 0 0;font-size:13px;font-weight:500;letter-spacing:.03em;
  opacity:.62;max-width:100%;overflow-wrap:anywhere;
}
.engine-start .tk-progress-wrap{
  width:100%;display:flex;flex-direction:column;align-items:center;margin-top:26px;
}
.engine-start [role=progressbar]{
  width:min(264px,74vw);height:4px;border-radius:999px;overflow:hidden;position:relative;
  background:rgba(255,255,255,.14);
  background:color-mix(in srgb,currentColor 15%,transparent);
}
.engine-start [role=progressbar] i{
  display:block;height:100%;width:0%;border-radius:999px;
  background:var(--tk-accent);
  transition:width 220ms cubic-bezier(.22,1,.36,1);
}
.engine-start [role=progressbar] i.waits{
  width:34%;animation:tk-wait 1.25s cubic-bezier(.45,.05,.55,.95) infinite alternate;
}
.engine-start .tk-meta{
  margin-top:11px;font-size:12px;font-weight:500;letter-spacing:.02em;
  font-variant-numeric:tabular-nums;opacity:.66;min-height:18px;
}
.engine-start .tk-err-icon{
  width:28px;height:28px;margin-top:14px;color:var(--tk-accent);
  display:flex;align-items:center;justify-content:center;
}
.engine-start .tk-err-icon svg{width:100%;height:100%;display:block}
.engine-start p{
  margin:14px 0 0;font-size:15px;font-weight:500;line-height:1.5;
  max-width:360px;overflow-wrap:anywhere;
}
.engine-start small{
  display:block;margin-top:6px;font-size:13px;opacity:.64;
  white-space:pre-line;word-break:break-word;user-select:text;
}
.engine-start.tk-failed small{
  margin-top:10px;width:100%;max-width:360px;box-sizing:border-box;
  padding:9px 12px;border-radius:8px;
  font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  opacity:.78;
  background:rgba(255,255,255,.06);
  background:color-mix(in srgb,currentColor 7%,transparent);
  border:1px solid rgba(255,255,255,.12);
  border-color:color-mix(in srgb,currentColor 14%,transparent);
  max-height:128px;overflow:auto;text-align:left;
}
.engine-start .tk-actions{
  display:flex;flex-wrap:wrap;justify-content:center;gap:10px;margin-top:22px;
}
.engine-start button{
  min-width:124px;min-height:44px;padding:10px 22px;border-radius:10px;
  font:600 14px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif;
  letter-spacing:.01em;cursor:pointer;
  border:1px solid rgba(255,255,255,.24);
  border-color:color-mix(in srgb,currentColor 26%,transparent);
  color:inherit;background:transparent;
  transition:transform 120ms ease,filter 140ms ease,background-color 140ms ease,border-color 140ms ease;
}
.engine-start button:hover{
  background:rgba(255,255,255,.08);
  background:color-mix(in srgb,currentColor 9%,transparent);
}
.engine-start button:active{transform:scale(.98)}
.engine-start button:focus-visible{outline:2px solid var(--tk-accent);outline-offset:3px}
.engine-start button.tk-primary{
  background:var(--tk-accent);color:var(--tk-accent-ink);border-color:transparent;
}
.engine-start button.tk-primary:hover{filter:brightness(1.08);background:var(--tk-accent)}
.engine-start .tk-badge{
  flex:none;margin-top:18px;
  display:flex;align-items:center;justify-content:center;gap:6px;pointer-events:none;user-select:none;
  opacity:.42;font-size:11px;font-weight:600;letter-spacing:.09em;text-transform:uppercase;
  animation:tk-appear 320ms ease var(--tk-delay,200ms) both;
}
.engine-start .tk-badge svg{width:13px;height:13px;display:block;flex:none}
.engine-start [hidden]{display:none!important}
@keyframes tk-appear{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes tk-wait{from{transform:translateX(-12%)}to{transform:translateX(206%)}}
@keyframes tk-beat{0%,100%{opacity:1}50%{opacity:.66}}
@media (prefers-reduced-motion:reduce){
  .engine-start,.engine-start .tk-stage,.engine-start .tk-badge,
  .engine-start [role=progressbar] i,.engine-start .tk-b1,.engine-start .tk-b2,.engine-start .tk-b3{
    animation:none!important;transition-duration:1ms!important;
  }
  .engine-start.tk-leaving{transform:none}
}`;

/** Modern, self-contained HTML start screen with Takten brand defaults and declarative customization. */
export const startScreen: StartScreen = ({
  background,
  foreground,
  accent = DEFAULT_ACCENT,
  title,
  subtitle,
  logoUrl,
  backgroundImageUrl,
  engineBadge = true,
  showProgressText = true,
  appearDelayMs = DEFAULT_APPEAR_DELAY_MS,
  minDisplayMs = 0,
  language,
  texts,
}) => {
  const add = <K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, name: K) =>
    parent.appendChild(document.createElement(name));

  const root = add(document.body, "div");
  root.className = "engine-start";
  root.lang = language;
  root.style.background = background;
  root.style.color = foreground;
  root.style.setProperty("--tk-accent", accent);
  root.style.setProperty("--tk-accent-ink", contrastInk(accent));
  root.style.setProperty("--tk-delay", `${Math.max(0, appearDelayMs)}ms`);
  add(root, "style").textContent = WEB_START_SCREEN_CSS;

  if (backgroundImageUrl) {
    const bg = add(root, "div");
    bg.className = "tk-bg";
    bg.style.backgroundImage = `url(${JSON.stringify(backgroundImageUrl)})`;
  }

  const stage = add(root, "div");
  stage.className = "tk-stage";

  if (logoUrl) {
    const logo = add(stage, "img");
    logo.className = "tk-logo";
    logo.src = logoUrl;
    logo.alt = "";
    logo.decoding = "async";
  } else {
    const emblem = add(stage, "div");
    emblem.className = "tk-emblem";
    emblem.innerHTML = TAKTEN_SPLASH_EMBLEM_SVG;
  }

  if (title) {
    const heading = add(stage, "h1");
    heading.className = "tk-title";
    heading.textContent = title;
  }

  if (subtitle) {
    const sub = add(stage, "div");
    sub.className = "tk-sub";
    sub.textContent = subtitle;
  }

  const progressWrap = add(stage, "div");
  progressWrap.className = "tk-progress-wrap";
  const bar = add(progressWrap, "div");
  bar.setAttribute("role", "progressbar");
  bar.ariaLabel = texts.loading;
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  const fill = add(bar, "i");
  const meta = add(progressWrap, "div");
  meta.className = "tk-meta";
  meta.hidden = !showProgressText;

  const errorIcon = add(stage, "div");
  errorIcon.className = "tk-err-icon";
  errorIcon.innerHTML = ERROR_ICON_SVG;
  errorIcon.hidden = true;

  const message = add(stage, "p");
  message.hidden = true;
  const detail = add(stage, "small");
  detail.hidden = true;

  const actions = add(stage, "div");
  actions.className = "tk-actions";
  actions.hidden = true;

  const retry = add(actions, "button");
  retry.type = "button";
  retry.className = "tk-primary";
  retry.textContent = texts.retry;
  retry.hidden = true;

  const playAnyway = add(actions, "button");
  playAnyway.type = "button";
  playAnyway.textContent = texts.playAnyway;
  playAnyway.hidden = true;

  if (engineBadge) {
    const badge = add(root, "div");
    badge.className = "tk-badge";
    badge.setAttribute("aria-hidden", "true");
    badge.innerHTML = TAKTEN_MARK_SVG;
    const label = add(badge, "span");
    label.textContent = "Takten";
  }

  const shownAt = Date.now();
  let leaving = false;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let removeTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelExit = () => {
    if (holdTimer !== undefined) {
      clearTimeout(holdTimer);
      holdTimer = undefined;
    }
    if (removeTimer !== undefined) {
      clearTimeout(removeTimer);
      removeTimer = undefined;
    }
    leaving = false;
    root.classList.remove("tk-leaving");
  };

  const write = (problem: StartProblem | undefined, more: string | undefined) => {
    message.textContent = problem?.text ?? "";
    message.hidden = !problem;
    detail.textContent = more ?? "";
    detail.hidden = !more;
  };

  const offer = (button: HTMLButtonElement, action: (() => void) | undefined) => {
    button.hidden = !action;
    button.onclick = action ?? null;
  };

  return (state) => {
    if (state.status === "started") {
      if (leaving) return;
      leaving = true;
      fill.className = "";
      fill.style.width = "100%";
      bar.ariaValueNow = "100";
      if (showProgressText) meta.textContent = `${texts.loading} · 100%`;
      const beginFade = () => {
        holdTimer = undefined;
        root.classList.add("tk-leaving");
        removeTimer = setTimeout(() => {
          removeTimer = undefined;
          root.remove();
        }, FADE_OUT_MS);
      };
      const remaining = Math.max(0, minDisplayMs - (Date.now() - shownAt));
      if (remaining > 0) holdTimer = setTimeout(beginFade, remaining);
      else beginFade();
      return;
    }

    if (leaving) cancelExit();
    const failed = state.status === "failed";
    const isNew = failed && retry.hidden;
    root.classList.toggle("tk-failed", failed);
    root.setAttribute("role", failed ? "alertdialog" : "status");
    if (failed) root.setAttribute("aria-modal", "true");
    else root.removeAttribute("aria-modal");

    progressWrap.hidden = failed;
    errorIcon.hidden = !failed;

    if (!failed) {
      const percent = Math.max(0, Math.min(100, Math.round(state.progress * 100)));
      fill.className = percent === 0 ? "waits" : "";
      fill.style.width = percent === 0 ? "" : `${percent}%`;
      if (percent > 0) bar.ariaValueNow = `${percent}`;
      else bar.removeAttribute("aria-valuenow");
      if (showProgressText) {
        meta.textContent = percent === 0 ? texts.loading : `${texts.loading} · ${percent}%`;
      }
    }

    write(state.problem, failed ? state.problem.detail : state.problem && texts.retrying);
    offer(retry, failed ? state.retry : undefined);
    offer(playAnyway, failed ? state.playAnyway : undefined);
    actions.hidden = retry.hidden && playAnyway.hidden;
    if (isNew && !retry.hidden) retry.focus();
  };
};
