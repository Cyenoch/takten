import { AudioMixer, DEFAULT_BUSES, type AudioMixerApi } from "@takten/audio";
import type { App } from "@takten/core";
import { MeshWriter } from "@takten/render";
import {
  Box,
  Column,
  Drawing,
  createInteraction,
  Icon,
  Image,
  Row,
  Show,
  Text,
  createTheme,
  darkTheme,
  onCleanup,
  poll,
  useUi,
  watch,
  type UiChild,
  type Color,
  FocusScope,
} from "@takten/ui";
import { entrants, type Fighter, type Match } from "./state";

export const lime = "#d4fa38";
export const ice = "#63e6ff";
export const navy = "#071323eb";
export const theme = createTheme(darkTheme, {
  colors: {
    accent: lime,
    accentHover: "#e5ff75",
    accentPressed: "#afd02d",
    onAccent: "#0e1b23",
    neutral: "#263a50",
    neutralHover: "#3d536e",
    neutralPressed: "#1d314c",
    text: "#f7fcff",
    surface: "#0c1b30",
    border: "#b8e1ff26",
    scrim: "#030b1ab0",
    focus: "#ffffff",
  },
});
export interface Prompts {
  label: (en: string, zh: string) => string;
  touch: () => boolean;
  pad: () => boolean;
  reduced: () => boolean;
}
export function clock(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

const sound = [[3, 10, 7, 10, 12, 6, 12, 18, 7, 14, 3, 14, 3, 10]];
const audioOn = {
  strokes: [...sound, [15.5, 9.5, 16.5, 12, 15.5, 14.5], [18, 6, 20, 9, 20.5, 12, 20, 15, 18, 18]],
  width: 2,
};
const audioOff = { strokes: [...sound, [16, 10, 21, 15], [21, 10, 16, 15]], width: 2 };

function audioButton(mixer: AudioMixerApi, { label }: Prompts, compact = false) {
  const muted = poll(() => mixer.isMuted(DEFAULT_BUSES.master));
  const text = () => (muted() ? label("Sound off", "声音已关") : label("Sound on", "声音已开"));
  return Row(
    {
      role: "button",
      onPress: () => mixer.setMuted(DEFAULT_BUSES.master, !muted()),
      label: text,
      justify: "center",
      align: "center",
      gap: 9,
      height: 48,
      paddingX: compact ? 0 : 8,
      width: compact ? 48 : undefined,
      color: () => (muted() ? "#afc4dd" : "#edf7ff"),
      hoverStyle: { color: lime },
      focusStyle: { color: lime },
      pressStyle: { opacity: 0.65 },
    },
    [
      Icon({ name: () => (muted() ? audioOff : audioOn), size: compact ? 26 : 22 }),
      !compact && Text(text, { fontSize: 16, fontWeight: "bold" }),
    ],
  );
}

export function plate(color: () => Color) {
  return Drawing({
    position: "absolute",
    inset: 0,
    color,
    hit: "ignoreAll",
    draw(w, h) {
      const mesh = new MeshWriter();
      const cut = h * 0.21;
      const point = (x: number, y: number) => mesh.vertex(x, y, 0, 0);
      mesh.quad(point(cut, 0), point(w, 0), point(w - cut, h), point(0, h));
      return mesh.build();
    },
  });
}

export function fieldAction(
  text: string | (() => string),
  prompts: Prompts,
  onPress: () => void,
  compact = false,
  disabled?: () => boolean,
) {
  const ui = useUi();
  const interaction = createInteraction();
  const highlight = () => interaction.hovered() || interaction.focused();
  const pressed = () => interaction.pressed();
  return Row(
    {
      role: "button",
      interaction,
      disabled,
      focusable: true,
      opacity: () => (disabled?.() ? 0.5 : 1),
      autoFocus: !compact,
      label: text,
      height: () => (compact ? 48 : ui.viewport().height < 500 ? 53 : 63),
      width: compact ? 144 : 249,
      paddingX: compact ? 19 : 28,
      justify: "between",
      onPress,
      color: "#0a1922",
      pressStyle: { scale: prompts.reduced() ? 1 : 0.97 },
      transition: prompts.reduced() ? "none" : "fast",
    },
    [
      plate(() => (pressed() ? "#afce22" : highlight() ? "#edff83" : lime)),
      Text(text, {
        fontSize: compact ? 16 : 21,
        fontWeight: "bold",
        letterSpacing: 0.8,
        italic: true,
      }),
      Icon({
        name: {
          strokes: [
            [3, 5, 10, 12, 3, 19],
            [12, 5, 19, 12, 12, 19],
          ],
          width: 3.5,
        },
        x: () => (highlight() && !prompts.reduced() ? 4 : 0),
        transition: prompts.reduced() ? "none" : "fast",
        size: compact ? 18 : 23,
      }),
    ],
  );
}

function deploy(text: string, prompts: Prompts) {
  const ui = useUi();
  return fieldAction(text, prompts, () => {
    ui.input.press("begin");
    ui.input.release("begin");
  });
}

function guide({ label, touch, pad }: Prompts) {
  const ui = useUi();
  const small = () => ui.viewport().width < 920;
  function binding(key: string, action: string) {
    return Row({ gap: 7 }, [
      Text(key, { color: "#f4fbff", fontSize: 14, fontWeight: "bold", italic: true }),
      Text(action, { fontSize: 13, color: "#d1dfef" }),
    ]);
  }
  return Row({ justify: () => (small() || touch() ? "center" : "start") }, [
    Show(touch, () =>
      Text(
        label(
          "Left to move   ·   Aim inside the ring, push to the rim to fire",
          "左手移动   ·   右手圈内瞄准，推到外沿开火   ·   长按物资选择",
        ),
        { fontSize: 14, color: "#e6f2ff", fontWeight: "bold" },
      ),
    ),
    Show(
      () => !touch(),
      () =>
        Row({ gap: () => (small() ? 11 : 21) }, [
          Show(
            pad,
            () => [
              binding("L", label("Move", "移动")),
              binding("R", label("Aim & fire", "瞄准射击")),
              binding("A", label("Slide", "滑步")),
            ],
            () => [
              binding("WASD", label("Move", "移动")),
              binding(label("Mouse", "鼠标"), label("Aim & fire", "瞄准射击")),
              binding("Shift", label("Slide", "滑步")),
            ],
          ),
          Show(
            () => !small(),
            () =>
              Row({ gap: 19 }, [
                Show(
                  () => !pad() && ui.viewport().width > 892,
                  () => binding("Tab", label("Backpack", "背包")),
                ),
                Show(
                  pad,
                  () => binding("Y", label("Gear", "装备")),
                  () => binding("1–6", label("Gear", "装备")),
                ),
                Show(
                  pad,
                  () => binding("X", label("Reload", "换弹")),
                  () => binding("Q E", label("Rotate", "转视角")),
                ),
              ]),
          ),
        ]),
    ),
  ]);
}

export function title(mixer: AudioMixerApi, prompts: Prompts) {
  const ui = useUi();
  const { label, reduced } = prompts;
  const screen = ui.viewport;
  const left = () => screen().safeArea.left + screen().width * 0.078;
  const cover = () => Math.max(screen().width / 1672, screen().height / 941) * 1.025;
  const logo = () => Math.min(586, screen().width * 0.47);
  const inset = () => (screen().height < 540 ? 14 : 25);
  const background = {
    kind: "linear",
    angle: 90,
    stops: [
      { at: 0, color: "#030d1fa6" },
      { at: 0.63, color: "#030d1f00" },
    ],
  } as const;
  return Box(
    {
      position: "absolute",
      inset: 0,
      overflow: "hidden",
      background: "#06142b",
      hit: "block",
      exit: false,
    },
    [
      Image({
        src: "whiteout.jpg",
        position: "absolute",
        width: () => 1672 * cover(),
        height: () => 941 * cover(),
        left: () => (screen().width - 1672 * cover()) * 0.61,
        top: () => (screen().height - 941 * cover()) * 0.49,
        ref: (art) =>
          watch(() => {
            if (reduced()) return;
            const pan = 10 * cover();
            const loop = art.animate(
              { x: [-pan, pan], y: [-pan / 2, pan / 2] },
              { duration: 11, loop: "alternate", ease: "sineInOut" },
            );
            onCleanup(() => loop.stop());
          }),
      }),
      Box({ position: "absolute", inset: 0, background }),
      Box({
        position: "absolute",
        inset: 0,
        background: {
          kind: "linear",
          stops: [
            { at: 0.72, color: "#06102000" },
            { at: 1, color: "#021026d9" },
          ],
        },
      }),
      Box(
        {
          position: "absolute",
          top: () => screen().safeArea.top + inset(),
          right: () => screen().safeArea.right + inset(),
        },
        audioButton(mixer, prompts, true),
      ),
      Column(
        {
          position: "absolute",
          left: left,
          right: 0,
          top: () => screen().height * 0.455 - logo() * 0.157,
          align: "start",
          gap: 16,
        },
        [
          Row({ gap: 10, marginLeft: 4 }, [
            Image({ src: "summit.png", color: lime, width: 27, height: 27 }),
            Text(
              label(
                `SOLO ROYALE    /    ${entrants} PLAYERS`,
                `单人大逃杀    /    ${entrants} 人战场`,
              ),
              {
                fontSize: 14,
                letterSpacing: 1.75,
                fontWeight: "bold",
                textShadow: { color: "#041222bf", y: 1.5 },
              },
            ),
          ]),
          Image({
            src: "callsign.png",
            width: logo,
            height: () => (logo() * 218) / 1148,
            label: "Frostline",
          }),
        ],
      ),
      Box(
        {
          position: "absolute",
          left: left,
          right: 0,
          bottom: () => screen().height * 0.545 - logo() * 0.033 - 132,
          align: "start",
        },
        deploy(label("DEPLOY", "进入战场"), prompts),
      ),
      Box(
        {
          position: "absolute",
          left: () => (screen().width < 920 || prompts.touch() ? 0 : left()),
          right: 0,
          bottom: () => screen().safeArea.bottom + screen().height * 0.057,
        },
        guide(prompts),
      ),
    ],
  );
}

export function pauseMenu(app: App, paused: () => boolean, close: () => void, prompts: Prompts) {
  const mixer = app.get(AudioMixer);
  watch(() => {
    if (!paused()) return;
    const hold = app.time.hold(0);
    const quiet = mixer.enter({ music: { volume: 0.29, lowpass: 780 }, sfx: { volume: 0.34 } });
    onCleanup(() => {
      hold.release();
      quiet.leave();
    });
  });
  const { label, reduced, pad, touch } = prompts;
  const { viewport } = useUi();
  const small = () => viewport().height < 540;
  const side = () => viewport().width * 0.088;
  const binding = (key: string | (() => string), action: string) =>
    Row({ justify: "between", width: "100%", gap: 16 }, [
      Text(action, { fontSize: () => (small() ? 14 : 16), color: "#d1e0f2" }),
      Text(key, { fontSize: () => (small() ? 14 : 17), fontWeight: "bold", color: "#f6fbff" }),
    ]);
  const controls = () =>
    Show(
      touch,
      () => [
        binding(label("Left stick", "左摇杆"), label("Move", "移动")),
        binding(
          label("Right stick", "右摇杆"),
          label("Aim inside, fire at the rim", "外推开火，回拉停火"),
        ),
        binding(label("Release stick", "松开右摇杆"), label("Throw grenade", "投掷手雷")),
        binding(label("Hold supplies", "长按物资"), label("Select item", "切换物资")),
        binding(label("Tap minimap", "轻点小地图"), label("Tactical map", "战术地图")),
      ],
      () => [
        binding(() => (pad() ? label("Left stick", "左摇杆") : "W A S D"), label("Move", "移动")),
        binding(
          () => (pad() ? label("Right stick", "右摇杆") : label("Mouse", "鼠标")),
          label("Aim and fire", "瞄准开火"),
        ),
        binding(() => (pad() ? "A" : "Shift"), label("Slide", "滑步")),
        binding(() => (pad() ? "X" : "R"), label("Reload", "换弹")),
        binding(() => (pad() ? "LB   RB" : "Q   E"), label("Rotate view", "旋转视角")),
        binding(() => (pad() ? "Y" : "1 – 6"), label("Switch gear", "切换装备")),
        binding(
          () => (pad() ? label("Hold Y", "长按 Y") : label("Hold V", "长按 V")),
          label("Gear wheel", "装备轮盘"),
        ),
        binding(() => (pad() ? "↓" : "Tab"), label("Backpack", "背包")),
        binding(() => (pad() ? "↑" : "M"), label("Tactical map", "战术地图")),
      ],
    );
  return Show(paused, () =>
    FocusScope(
      {
        role: "dialog",
        label: label("Paused", "已暂停"),
        position: "absolute",
        inset: 0,
        onBack: () => {
          close();
          return true;
        },
        wrapFocus: true,
        hit: "block",
        direction: "row",
        align: "center",
        justify: "between",
        paddingLeft: () => side() + viewport().safeArea.left,
        paddingRight: () => side() + viewport().safeArea.right,
        background: {
          kind: "linear",
          angle: 96,
          stops: [
            { at: 0, color: "#020d20f2" },
            { at: 0.46, color: "#071933ac" },
            { at: 1, color: "#020c20ed" },
          ],
        },
        enter: reduced() ? false : { opacity: 0, transition: "fast" },
        exit: reduced() ? false : { opacity: 0, transition: "fast" },
      },
      () => [
        Column(
          {
            gap: () => (small() ? 11 : 21),
            align: "start",
            enter: reduced() ? false : { opacity: 0, x: -16, transition: "fast" },
          },
          [
            Image({
              src: "callsign.png",
              width: () => (small() ? 175 : 224),
              height: () => (small() ? 33 : 43),
            }),
            Text(label("PAUSED", "已暂停"), {
              fontSize: () => (small() ? 52 : 77),
              fontWeight: "bold",
              italic: true,
              lineHeight: 1.04,
              marginBottom: () => (small() ? 12 : 22),
            }),
            fieldAction(label("RESUME", "继续战斗"), prompts, close),
            audioButton(mixer, prompts),
          ],
        ),
        Column(
          {
            gap: () => (small() ? 12 : 19),
            width: () => Math.min(354, viewport().width * 0.333),
            enter: reduced() ? false : { opacity: 0, x: 16, transition: "fast" },
          },
          controls(),
        ),
      ],
    ),
  );
}

export function results(match: Match, hero: Fighter, prompts: Prompts): UiChild {
  const ui = useUi();
  const { label, reduced } = prompts;
  const win = match.phase === "victory";
  const accent = win ? lime : "#ff9074";
  const compact = () => ui.viewport().height < 525;
  function cause() {
    if (match.eliminatedBy === entrants) return label("Caught in the storm", "倒在风暴中");
    if (match.eliminatedBy === 0) return label("Caught in your own blast", "被自己的手雷炸伤倒地");
    const id = String(match.eliminatedBy).padStart(2, "0");
    return label("Eliminated by Warden " + id, "被守卫 " + id + " 淘汰");
  }
  function stat(name: string, value: string) {
    return Column({ gap: 2, align: "start" }, [
      Text(value, { fontSize: 23, fontWeight: "bold", tabularNumbers: true }),
      Text(name, { fontSize: 13, color: "#b7cae0" }),
    ]);
  }
  return Box(
    {
      position: "absolute",
      inset: 0,
      justify: "center",
      hit: "block",
      align: "start",
      paddingLeft: () => ui.viewport().width * 0.092,
      background: {
        kind: "linear",
        angle: 90,
        stops: [
          { at: 0, color: "#031123fa" },
          { at: 0.42, color: "#061226d6" },
          { at: 1, color: "#0d163552" },
        ],
      },
      exit: false,
    },
    Column(
      {
        align: "start",
        gap: () => (compact() ? 12 : 20),
        enter: reduced() ? false : { opacity: 0, y: 15 },
      },
      [
        Row({ gap: 10 }, [
          Image({ src: "summit.png", color: accent, width: 26, height: 26 }),
          Text(win ? label("VICTORY", "最后的幸存者") : label("ELIMINATED", "已被淘汰"), {
            fontWeight: "bold",
            color: accent,
            letterSpacing: 1.7,
            fontSize: 17,
          }),
        ]),
        Row({ align: "end", gap: 12 }, [
          Text("#" + match.alive, {
            fontSize: () => (compact() ? 63 : 86),
            fontWeight: "bold",
            italic: true,
            lineHeight: 1.03,
          }),
          Text(`/ ${entrants}`, {
            fontWeight: "bold",
            fontSize: 24,
            color: "#bccee7",
            marginBottom: 9,
          }),
        ]),
        !win && Text(cause(), { color: "#caddf3", fontSize: 15 }),
        Row({ gap: 34, marginBottom: 10 }, [
          stat(label("Kills", "淘汰"), String(hero.kills)),
          stat(label("Damage", "伤害"), String(match.damage)),
          stat(label("Survived", "生存时间"), clock(Math.floor(match.elapsed / 60))),
        ]),
        deploy(label("REDEPLOY", "再来一局"), prompts),
      ],
    ),
  );
}
