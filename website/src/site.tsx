import * as stylex from "@stylexjs/stylex";
import { useEffect, useRef, useState } from "react";
import { Icon } from "../../packages/tools/editor/src/ui/icon";
import {
  color,
  font,
  motion,
  radius,
  space,
} from "../../packages/tools/editor/src/ui/tokens.stylex";
import { games } from "./games";

const repo = "https://github.com/Cyenoch/takten";
const command = "bunx takten@alpha new my-game\ncd my-game\nbunx takten@alpha dev";
const arrow = { path: "M2 8h12M9 3l5 5-5 5" };
const external = { path: "M3 13 13 3M4 3h9v9" };
const styles = stylex.create({
  page: { fontFamily: font.ui, backgroundColor: color.frame, color: "#fff" },
  row: { display: "flex", alignItems: "center", gap: space.xl },
  action: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.l,
    minHeight: 50,
    paddingInline: { default: 22, "@media (max-width: 740px)": "clamp(8px, 3.5vw, 15px)" },
    whiteSpace: "nowrap",
    borderRadius: radius.panel,
    fontWeight: font.strong,
    backgroundColor: { default: "rgba(12,17,35,.62)", ":hover": "rgba(44,55,79,.85)" },
    boxShadow: "inset 0 0 0 1px #ffffff50",
    transitionDuration: motion.normal,
    transitionProperty: "background-color",
  },
  primary: {
    backgroundColor: { default: "#70edfa", ":hover": "#acf7ff" },
    color: color.onAccent,
    boxShadow: "none",
  },
  github: { paddingInline: 14, minHeight: 42 },
  round: { paddingInline: 0, width: 44, minHeight: 44, borderRadius: "50%" },
  selected: { outline: "2px solid #70edfa", outlineOffset: 3 },
  track: { display: "flex", height: "100%", transitionTimingFunction: motion.ease },
  link: { color: { default: "#70edfa", ":hover": "white" }, fontWeight: font.strong },
  code: {
    fontFamily: font.code,
    backgroundColor: color.rail,
    borderRadius: radius.panel,
    color: color.ink,
  },
  muted: { color: color.inkSecondary },
});

function Setup({ zh }: { zh: boolean }) {
  const [status, setStatus] = useState<"ready" | "copied" | "failed">("ready");
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  }
  return (
    <section id="start">
      <div>
        <h2>{zh ? "新建项目" : "Start a project"}</h2>
        <p>
          {zh
            ? "安装 Bun 1.5 或更高版本，运行这三行命令。打开终端输出的网址，用方向键移动角色。"
            : "With Bun 1.5 or later, run these commands. Open the URL in your terminal and move with the arrow keys."}
        </p>
        <a {...stylex.props(styles.link)} href={repo + "#quickstart"}>
          {zh ? "快速入门" : "Quickstart guide"} <Icon name={external} />
        </a>
      </div>
      <div {...stylex.props(styles.code)}>
        <div className="terminal">
          <span>Terminal</span>
          <button onClick={copy} {...stylex.props(styles.row)}>
            <Icon name={status === "copied" ? "check" : "copy"} />
            <span aria-live="polite">
              {status === "copied"
                ? zh
                  ? "已复制"
                  : "Copied"
                : status === "failed"
                  ? zh
                    ? "请手动复制"
                    : "Select code to copy"
                  : zh
                    ? "复制"
                    : "Copy"}
            </span>
          </button>
        </div>
        <pre>
          <code>{command}</code>
        </pre>
      </div>
    </section>
  );
}

function Atmosphere({ id, index }: { id: string; index: number }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = host.current!;
    const controller = new AbortController();
    void import("./atmosphere")
      .then(({ atmosphere }) => {
        return controller.signal.aborted ? undefined : atmosphere(element, controller.signal);
      })
      .catch((error) => window.reportError(error));
    return () => controller.abort();
  }, []);
  return (
    <div ref={host} className="atmosphere" data-game={id} style={{ left: index * 100 + "%" }} />
  );
}

export function Site({ zh }: { zh: boolean }) {
  const [motion, setMotion] = useState<"system" | "playing" | "paused">("system");
  useEffect(() => {
    const preference = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setMotion(preference.matches ? "system" : "playing");
    update();
    preference.addEventListener("change", update);
    return () => preference.removeEventListener("change", update);
  }, []);
  const [index, select] = useState(0);
  const [offset, drag] = useState(0);
  const origin = useRef<{ x: number; time: number; pointer: number } | null>(null);
  const game = games[index]!;
  const lang = zh ? 1 : 0;
  function step(delta: number) {
    select((current) => (current + delta + games.length) % games.length);
  }
  function stop() {
    origin.current = null;
    drag(0);
  }

  return (
    <div {...stylex.props(styles.page)}>
      <main>
        <div
          className="hero"
          id="home"
          role="region"
          aria-label={zh ? "示例游戏" : "Featured games"}
          onKeyDown={(e) => {
            if (games.length <= 1 || e.metaKey || e.altKey || e.ctrlKey) return;
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              e.preventDefault();
              const delta = e.key === "ArrowRight" ? 1 : -1;
              const buttons = Array.from(
                e.currentTarget.querySelectorAll<HTMLButtonElement>(".thumbs button"),
              );
              const focused = buttons.indexOf(e.target as HTMLButtonElement);
              if (focused === -1) step(delta);
              else {
                const next = (focused + delta + games.length) % games.length;
                buttons[next]!.focus();
                select(next);
              }
            }
          }}
          onPointerDown={(e) => {
            if (
              games.length <= 1 ||
              !e.isPrimary ||
              e.button !== 0 ||
              (e.target as Element).closest("a,button")
            )
              return;
            e.currentTarget.setPointerCapture(e.pointerId);
            origin.current = { x: e.clientX, time: e.timeStamp, pointer: e.pointerId };
          }}
          onPointerMove={(e) => {
            if (
              games.length <= 1 ||
              origin.current?.pointer !== e.pointerId ||
              matchMedia("(prefers-reduced-motion: reduce)").matches
            )
              return;
            const dx = e.clientX - origin.current.x;
            const edge = (index === 0 && dx > 0) || (index === games.length - 1 && dx < 0);
            drag(edge ? dx * 0.14 : dx);
          }}
          onPointerUp={(e) => {
            const start = origin.current;
            if (start?.pointer !== e.pointerId) return;
            const dx = e.clientX - start.x;
            const flick = Math.abs(dx) > 25 && Math.abs(dx) > (e.timeStamp - start.time) * 0.6;
            if (flick || Math.abs(dx) > Math.min(72, e.currentTarget.clientWidth * 0.14)) {
              select(Math.max(0, Math.min(games.length - 1, index - Math.sign(dx))));
            }
            stop();
          }}
          onLostPointerCapture={(e) => {
            if (origin.current?.pointer === e.pointerId) stop();
          }}
        >
          <div className="view" aria-hidden="true">
            <div
              {...stylex.props(styles.track)}
              style={{
                transform: `translateX(calc(${-100 * index}% + ${offset}px))`,
                transitionDuration: offset ? "0s" : "480ms",
              }}
            >
              {games.map(({ id }, i) => (
                <img
                  key={id}
                  src={"/" + id + ".webp"}
                  alt=""
                  draggable={false}
                  fetchPriority={i === 0 ? "high" : "low"}
                />
              ))}
              {motion === "playing" && <Atmosphere id={game.id} index={index} />}
            </div>
          </div>
          <header>
            <a href="#home" className="brand">
              <img src="/icon.png" alt="" width="44" height="44" />
              Takten
            </a>
            <nav>
              <a href="#engine">{zh ? "引擎" : "Engine"}</a>
              <a href="#games">{zh ? "示例" : "Examples"}</a>
              <a href={repo + "#quickstart"}>
                {zh ? "文档" : "Docs"} <Icon name={external} size={13} />
              </a>
            </nav>
            <div className="utility">
              <a href={zh ? "/" : "/zh/"} lang={zh ? "en" : "zh-CN"}>
                {zh ? "EN" : "中文"}
              </a>
              <a href={repo} {...stylex.props(styles.action, styles.github)}>
                GitHub <Icon name={external} size={15} />
              </a>
            </div>
          </header>
          <div className="intro">
            <h1>Takten</h1>
            <strong className="tagline">
              {zh ? "开源 2D 与 3D 游戏引擎" : "Open-source game engine"}
            </strong>
            <p>
              {zh
                ? "在编辑器里搭场景、调动画，随时试玩和回放。一个项目，发布到网页、微信和抖音小游戏。"
                : "Build scenes, tune animations and replay a run in the editor. Publish to the web, WeChat and Douyin from one project."}
            </p>
            <div {...stylex.props(styles.row)}>
              <a {...stylex.props(styles.action, styles.primary)} href="#start">
                {zh ? "开始使用" : "Get started"} <Icon name={arrow} size={19} />
              </a>
              <a
                {...stylex.props(styles.action)}
                href={"/play/" + game.id + "/"}
                aria-label={(zh ? "试玩游戏 " : "Play demo ") + game.title}
              >
                <Icon name="play" size={20} />
                {zh ? "试玩游戏" : "Play demo"}
              </a>
            </div>
          </div>
          <div className="picker">
            <div className="thumbs">
              {games.map(({ id, title }, i) => (
                <button
                  key={id}
                  aria-label={title}
                  aria-pressed={i === index}
                  {...stylex.props(index === i && styles.selected)}
                  onClick={() => select(i)}
                >
                  <img src={"/" + id + ".webp"} alt="" draggable={false} />
                </button>
              ))}
            </div>
            <div className="caption" aria-live="polite" aria-atomic="true">
              <div key={index}>
                <strong>{game.title}</strong>
                <span>{game.genre[lang]}</span>
              </div>
            </div>
            <div {...stylex.props(styles.row)}>
              {motion !== "system" && (
                <button
                  {...stylex.props(styles.action, styles.round)}
                  aria-label={
                    motion === "playing"
                      ? zh
                        ? "暂停背景动画"
                        : "Pause background motion"
                      : zh
                        ? "播放背景动画"
                        : "Resume background motion"
                  }
                  onClick={() => setMotion(motion === "playing" ? "paused" : "playing")}
                >
                  <Icon name={motion === "playing" ? "pause" : "play"} size={18} />
                </button>
              )}
              {games.length > 1 && (
                <>
                  <button
                    {...stylex.props(styles.action, styles.round)}
                    onClick={() => step(-1)}
                    aria-label={zh ? "上一个示例" : "Previous game"}
                  >
                    <Icon name="back" size={20} />
                  </button>
                  <button
                    {...stylex.props(styles.action, styles.round)}
                    onClick={() => step(1)}
                    aria-label={zh ? "下一个示例" : "Next game"}
                  >
                    <Icon name="forward" size={20} />
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
        <section id="engine">
          <div>
            <h2>{zh ? "场景编辑与回放" : "Inside the editor"}</h2>
            <p>
              {zh
                ? "在场景中摆放角色，调节灯光，直接运行游戏。暂停后沿时间轴回看，检查每个实体的组件。"
                : "Place characters, adjust lights and play the scene. Pause and scrub the timeline to inspect an entity’s components at a specific step."}
            </p>
            <p>
              {zh
                ? "引擎按固定步长推进模拟。记录一次操作，就能在相同的初始状态下重现这一局，也能把它用作自动化测试。"
                : "Fixed simulation steps let you replay the same inputs from the same starting state. Reproduce a bug or run the game headless in a test."}
            </p>
            <a {...stylex.props(styles.link)} href={repo + "/tree/main/packages/tools/editor"}>
              {zh ? "编辑器文档" : "Editor guide"} <Icon name={external} />
            </a>
          </div>
          <a href="/editor.png">
            <img
              loading="lazy"
              src="/editor.png"
              width="1660"
              height="860"
              alt={
                zh
                  ? "放大查看 Takten 编辑器中的场景树、灯光和时间轴"
                  : "Enlarge the scene tree, lighting and timeline in the Takten editor"
              }
            />
          </a>
        </section>
        <section id="games">
          <h2>{zh ? "试玩示例" : "Play the examples"}</h2>
          {games.map((g) => (
            <article key={g.id}>
              <a
                className="gameShot"
                href={"/play/" + g.id + "/"}
                aria-label={(zh ? "试玩 " : "Play ") + g.title}
              >
                <img
                  loading="lazy"
                  src={"/" + g.id + "-game.webp"}
                  alt={g.title + (zh ? " 游戏实景" : " gameplay")}
                  width="1280"
                  height="720"
                />
              </a>
              <div className="gameTitle">
                <div>
                  <h3>{g.title}</h3>
                  <span {...stylex.props(styles.muted)}>{g.genre[lang]}</span>
                </div>
                <a
                  {...stylex.props(styles.action)}
                  aria-label={(zh ? "试玩 " : "Play ") + g.title}
                  href={"/play/" + g.id + "/"}
                >
                  <Icon name="play" />
                  {zh ? "试玩" : "Play"}
                </a>
              </div>
              <p>{g.description[lang]}</p>
              <small {...stylex.props(styles.muted)}>{g.features[lang]}</small>
            </article>
          ))}
        </section>
        <Setup zh={zh} />
      </main>
      <footer>
        <strong>Takten</strong>
        <a href={repo + "/blob/main/LICENSE"}>Apache 2.0</a>
        <a href={repo}>GitHub</a>
        <a href={repo + "/blob/main/CHANGELOG.md"}>{zh ? "更新日志" : "Changelog"}</a>
      </footer>
    </div>
  );
}
