import type { StartProblem, StartScreen } from "@takten/platform";

/** Quick starts show nothing but the background. */
const APPEARS_AFTER = 0.3;
const FADES_FOR = 0.2;

const CSS = `
.engine-start{position:fixed;inset:0;z-index:1000;display:flex;overflow:auto;box-sizing:border-box;
  padding:max(24px,env(safe-area-inset-top)) max(24px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(24px,env(safe-area-inset-left));
  font:16px/1.5 system-ui,sans-serif;text-align:center;transition:opacity ${FADES_FOR}s}
.engine-start>div{margin:auto;width:100%;max-width:400px;animation:engine-start-appear .2s ${APPEARS_AFTER}s both}
.engine-start p{margin:16px 0 0;overflow-wrap:anywhere}
.engine-start small{display:block;margin-top:8px;font-size:13px;opacity:.6;white-space:pre-line;user-select:text}
.engine-start [role=progressbar]{width:min(240px,100%);height:4px;margin:auto;border-radius:2px;overflow:hidden;position:relative}
.engine-start [role=progressbar]::before{content:"";position:absolute;inset:0;background:currentColor;opacity:.2}
.engine-start i{display:block;height:100%;border-radius:2px;background:currentColor;transition:width .2s}
.engine-start i.waits{width:30%;animation:engine-start-wait 1.2s ease-in-out infinite alternate}
.engine-start button{min-width:120px;min-height:44px;margin:24px 6px 0;padding:8px 20px;border:1px solid currentColor;border-radius:8px;font:inherit;color:inherit;background:none;cursor:pointer}
.engine-start [hidden]{display:none}
@keyframes engine-start-appear{from{opacity:0}}
@keyframes engine-start-wait{to{transform:translateX(233%)}}`;

/** Plain HTML over the page: no image and no font to load. */
export const startScreen: StartScreen = ({ background, foreground, language, texts }) => {
  const add = <K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, name: K) =>
    parent.appendChild(document.createElement(name));
  const root = add(document.body, "div");
  root.className = "engine-start";
  root.lang = language;
  Object.assign(root.style, { background, color: foreground });
  add(root, "style").textContent = CSS;
  const box = add(root, "div");
  const bar = add(box, "div");
  bar.setAttribute("role", "progressbar");
  bar.ariaLabel = texts.loading;
  const fill = add(bar, "i");
  const message = add(box, "p");
  const detail = add(box, "small");
  const retry = add(box, "button");
  retry.textContent = texts.retry;
  Object.assign(retry.style, {
    background: foreground,
    color: background,
    borderColor: foreground,
  });
  const playAnyway = add(box, "button");
  playAnyway.textContent = texts.playAnyway;
  retry.hidden = playAnyway.hidden = true;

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
      root.style.opacity = "0";
      root.style.pointerEvents = "none";
      setTimeout(() => root.remove(), FADES_FOR * 1000);
      return;
    }
    const failed = state.status === "failed";
    const isNew = failed && retry.hidden;
    root.setAttribute("role", failed ? "alertdialog" : "status");
    bar.hidden = failed;
    if (!failed) {
      const percent = Math.round(state.progress * 100);
      fill.className = percent === 0 ? "waits" : "";
      fill.style.width = percent === 0 ? "" : `${percent}%`;
      if (percent > 0) bar.ariaValueNow = `${percent}`;
    }
    write(state.problem, failed ? state.problem.detail : state.problem && texts.retrying);
    offer(retry, failed ? state.retry : undefined);
    offer(playAnyway, failed ? state.playAnyway : undefined);
    if (isNew && !retry.hidden) retry.focus();
  };
};
