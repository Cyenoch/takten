import { Read, With } from "@takten/ecs";
import { AudioMixer, DEFAULT_BUSES } from "@takten/audio";
import { LocalCamera } from "@takten/camera";
import type { App, Plugin } from "@takten/core";
import { bindingLabel, LiveInput, playerBindings, readInput } from "@takten/input";
import type { PlatformApi } from "@takten/platform";
import { Render } from "@takten/render";
import { onCleanup, watch, type Signal } from "@takten/signals";
import { Transform2D } from "@takten/transform";
import {
  Box,
  Column,
  createTheme,
  darkTheme,
  FocusScope,
  Icon,
  Image,
  poll,
  Row,
  Show,
  signal,
  Spacer,
  Switch,
  Text,
  UiApi,
  useFrame,
  type IconShape,
  type UiChild,
} from "@takten/ui";
import { Button, Modal, Select, Slider, TouchControls } from "@takten/ui-kit";

import { Hero, Run, Stage, Vital } from "./components";
import { LANGUAGES, Texts, type Language } from "./messages";
import { RoomLoading } from "./preload";
import type { Saves } from "./saves";
import { actions } from "./setup";

const theme = createTheme(darkTheme, {
  colors: {
    surface: "#241c33",
    sunken: "#171122",
    border: "#4a3d63",
    neutral: "#3a2e50",
    neutralHover: "#4a3c65",
    neutralPressed: "#2c2240",
    accent: "#ffb54a",
    textMuted: "#b9aecb",
  },
});

export const uiViews = (platform: PlatformApi, { settings, progress }: Saves): Plugin => ({
  name: "lampwright.ui",
  requires: ["ui", "lampwright.rooms"],
  build(b) {
    b.startup((app) => {
      const ui = app.get(UiApi);
      ui.theme.set(theme);
      const mixer = app.get(AudioMixer);
      const apply = () => {
        mixer.setLevel(DEFAULT_BUSES.master, settings.value.volume);
        app.get(LocalCamera).strength = settings.value.shake;
        const { language } = settings.value;
        if (language) void app.get(Texts).setLocale(language);
      };
      settings.subscribe(apply);
      apply();

      const paused = signal(false);
      const configuring = signal(false);
      const pause = () => {
        if (app.world.resource(Run).stage === Stage.playing) paused.set(true);
      };
      const input = readInput(app, actions);
      app.onAfterStep(() => input.justPressed("pause") && pause());
      platform.lifecycle.onHide(pause);
      ui.mount(() => Hud(app, pause));
      ui.mount(() => Touch(app), { safeArea: false });
      ui.mount(() => Screens(app, progress, () => configuring.set(true)));
      ui.mount(() => PauseMenu(app, paused, () => configuring.set(true)));
      ui.mount(() => SettingsMenu(app, settings, configuring));
      ui.mount(() => Waiting(app));
      ui.mount(() => Offline(app));
    });
  },
});

/** Two bars. */
const PAUSE: IconShape = {
  strokes: [
    [8, 5, 8, 19],
    [16, 5, 16, 19],
  ],
  width: 4,
};

const time = (steps: number): string => {
  const tenths = Math.floor(steps / 6);
  const seconds = Math.floor(tenths / 10);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.${tenths % 10}`;
};

const stageOf = (app: App) => poll(() => app.world.resource(Run).stage);

function Hud(app: App, onPause: () => void): UiChild {
  const { t } = app.get(Texts);
  const heroes = app.world.query(Vital, Hero);
  const stage = stageOf(app);
  const flame = poll(() => {
    const [vital] = heroes.cursors;
    if (heroes.count() === 0) return 0;
    heroes.seek(0);
    return vital.hp;
  });
  const lamps = poll(() => app.world.resource(Run).lamps);
  const lit = poll(() => app.world.resource(Run).lit);
  const fresh = poll(() => {
    const run = app.world.resource(Run);
    return run.room === 0 && run.strikes < 2;
  });
  const waiting = poll(() => app.get(RoomLoading).state !== "ready");
  const keyboard = poll(() => app.get(LiveInput).activeDevice()?.kind !== "touch");
  const key = (action: "strike" | "dash") =>
    playerBindings(app, actions, 0)
      .get(action)
      .slice(0, 1)
      .map((binding) => bindingLabel(binding))
      .join("");

  const hint = (action: "strike" | "dash") =>
    Row({ gap: "sm", align: "center" }, [
      Box({ paddingX: "sm", paddingY: "xs", radius: "sm", background: "neutral" }, [
        Text(() => key(action), { fontSize: 15, fontWeight: "bold" }),
      ]),
      Text(() => t(`hud.${action}`), { color: "textMuted" }),
    ]);

  return Show(
    () => stage() === Stage.playing,
    () =>
      Column({ width: "100%", height: "100%", padding: "lg" }, [
        Row({ gap: "lg", align: "start", width: "100%" }, [
          Row(
            { gap: "xs" },
            Array.from({ length: 5 }, (_, i) =>
              Image({
                src: "flame.png",
                width: 30,
                height: 39,
                transition: "bouncy",
                opacity: () => (flame() > i ? 1 : 0.18),
                scale: () => (flame() > i ? 1 : 0.72),
              }),
            ),
          ),
          Spacer(),
          Row({ gap: "xs" }, () =>
            Array.from({ length: lamps() }, (_, i) =>
              Image({
                src: () => (lit() > i ? "lamp-lit.png" : "lamp-cold.png"),
                width: 30,
                height: 50,
                opacity: () => (lit() > i ? 1 : 0.6),
                transition: "bouncy",
                scale: () => (lit() > i ? 1.1 : 1),
              }),
            ),
          ),
          Button(
            { variant: "ghost", label: () => t("hud.pause"), onPress: onPause },
            Icon({ name: PAUSE }),
          ),
        ]),
        Spacer(),
        Show(
          () => fresh() && keyboard() && !waiting(),
          () => Row({ alignSelf: "center", gap: "xl" }, [hint("strike"), hint("dash")]),
        ),
      ]),
  );
}

/** A flame, when the next room takes longer than a blink. */
function Waiting(app: App): UiChild {
  const { t } = app.get(Texts);
  const rooms = app.get(RoomLoading);
  const state = poll(() => rooms.state);
  const slow = signal(false);
  let seconds = 0;
  useFrame((dt) => {
    seconds = rooms.state === "loading" || rooms.state === "offline" ? seconds + dt : 0;
    slow.set(seconds > 0.3);
  });
  return Show(slow, () => {
    const flame = Image({ src: "flame.png", width: 48, height: 62 });
    flame.animate({ scale: [0.8, 1.1] }, { duration: 0.5, ease: "sineInOut", loop: "alternate" });
    return Column(
      {
        width: "100%",
        height: "100%",
        justify: "end",
        align: "center",
        padding: "xl",
        gap: "sm",
        enter: { opacity: 0 },
        exit: { opacity: 0 },
      },
      [
        flame,
        Show(
          () => state() === "offline",
          () =>
            Box(
              {
                paddingX: "md",
                paddingY: "xs",
                radius: "md",
                background: "surface",
                enter: { opacity: 0, y: 8 },
                exit: { opacity: 0 },
              },
              [Text(() => t("offline.title"))],
            ),
        ),
      ],
    );
  });
}

/** Once the game has given up trying by itself. */
function Offline(app: App): UiChild {
  const { t } = app.get(Texts);
  const rooms = app.get(RoomLoading);
  return Modal({ open: poll(() => rooms.state === "stopped"), width: 340, gap: "md" }, () => [
    Text(() => t("offline.title"), { fontSize: 28, fontWeight: "bold" }),
    Button(
      { variant: "primary", autoFocus: true, onPress: () => rooms.tryAgain() },
      Text(() => t("offline.retry")),
    ),
  ]);
}

function Touch(app: App): UiChild {
  const input = app.get(LiveInput);
  const stage = stageOf(app);
  const touching = poll(() => input.activeDevice()?.kind === "touch");
  return Show(
    () => touching() && stage() === Stage.playing,
    () =>
      TouchControls({
        input,
        content: {
          strike: () => Image({ src: "flame.png", width: 34, height: 44 }),
          dash: () => Icon({ name: "chevronRight" }),
        },
      }),
  );
}

/** What covers the room while nobody plays: the title, and how a run ended. */
function Screens(app: App, progress: Saves["progress"], onSettings: () => void): UiChild {
  const { t } = app.get(Texts);
  const rooms = app.get(RoomLoading);
  const stage = stageOf(app);
  const saved = poll(() => progress.value);
  const run = () => app.world.resource(Run);

  const awayFromHero = (): "left" | "right" => {
    const render = app.get(Render);
    const hero = app.world.query(Read(Transform2D), With(Hero)).first();
    const { x, y } = app.world.get(hero, Transform2D);
    return render.worldToScreen(x, y).x > render.size.width * 0.55 ? "left" : "right";
  };
  const panel = (side: "left" | "right", children: UiChild[]) => {
    const away = side === "left" ? -40 : 40;
    return FocusScope({ width: "100%", height: "100%", wrapFocus: true }, () =>
      Column(
        {
          position: "absolute",
          [side]: 0,
          top: 0,
          bottom: 0,
          width: 440,
          paddingX: 48,
          background: "#0f0b1ae0",
          justify: "center",
          gap: "md",
          enter: { opacity: 0, x: away },
          exit: { opacity: 0, x: away },
          stagger: 0.05,
        },
        children,
      ),
    );
  };
  const settings = () =>
    Button(
      { onPress: onSettings },
      Text(() => t("settings.title")),
    );

  return Switch(stage, {
    [Stage.title]: () =>
      panel("right", [
        Text(() => t("title.name"), { fontSize: 56, fontWeight: "bold", color: "accent" }),
        Show(
          () => saved().best > 0,
          () => Text(() => t("title.best", { time: time(saved().best) }), { color: "textMuted" }),
        ),
        Show(
          () => saved().reached,
          () =>
            Button(
              {
                action: "resume",
                onPressStart: () => rooms.waitFor(1),
                variant: "primary",
                size: "lg",
                autoFocus: true,
              },
              Text(() => t("title.resume")),
            ),
        ),
        Button(
          {
            action: "begin",
            onPressStart: () => rooms.waitFor(0),
            variant: () => (saved().reached ? "secondary" : "primary"),
            size: "lg",
            autoFocus: !saved().reached,
          },
          Text(() => t("title.new")),
        ),
        settings(),
      ]),
    [Stage.fallen]: () =>
      panel(awayFromHero(), [
        Text(() => t("fallen.title"), { fontSize: 36, fontWeight: "bold" }),
        Button(
          { action: "retry", variant: "primary", size: "lg", autoFocus: true },
          Text(() => t("fallen.retry")),
        ),
        Button(
          { action: "quit", onPressStart: () => rooms.waitFor(0) },
          Text(() => t("pause.quit")),
        ),
      ]),
    [Stage.won]: () =>
      panel(awayFromHero(), [
        Text(() => t("won.title"), { fontSize: 44, fontWeight: "bold", color: "accent" }),
        Text(() => t("won.time", { time: time(run().steps) }), { fontSize: 24 }),
        Show(
          () => run().whole && run().steps === saved().best,
          () => Text(() => t("won.record"), { color: "accent" }),
        ),
        Button(
          {
            action: "begin",
            onPressStart: () => rooms.waitFor(0),
            variant: "primary",
            size: "lg",
            autoFocus: true,
          },
          Text(() => t("won.again")),
        ),
        Button(
          { action: "quit", onPressStart: () => rooms.waitFor(0) },
          Text(() => t("pause.quit")),
        ),
      ]),
  });
}

function PauseMenu(app: App, open: Signal<boolean>, onSettings: () => void): UiChild {
  const { t } = app.get(Texts);
  const mixer = app.get(AudioMixer);
  watch(() => {
    if (!open()) return;
    const hold = app.time.hold(0);
    const quiet = mixer.enter({ music: { volume: 0.4, lowpass: 900 } });
    onCleanup(() => {
      hold.release();
      quiet.leave();
    });
  });
  const close = () => open.set(false);
  return Modal({ open, onClose: close, width: 340, gap: "md" }, () => [
    Text(() => t("pause.title"), { fontSize: 28, fontWeight: "bold" }),
    Button(
      { variant: "primary", autoFocus: true, onPress: close },
      Text(() => t("pause.resume")),
    ),
    Button(
      { onPress: onSettings },
      Text(() => t("settings.title")),
    ),
    // The press is sampled by the first step after the pause.
    Button(
      {
        action: "quit",
        onPressStart: () => app.get(RoomLoading).waitFor(0),
        onPress: close,
      },
      Text(() => t("pause.quit")),
    ),
  ]);
}

function SettingsMenu(app: App, settings: Saves["settings"], open: Signal<boolean>): UiChild {
  const i18n = app.get(Texts);
  const { t } = i18n;
  const now = poll(() => settings.value);
  const close = () => open.set(false);
  const row = (label: Parameters<typeof t>[0] & string, control: UiChild) =>
    Column({ gap: "xs" }, [
      Text(() => t(label as "settings.volume"), { color: "textMuted" }),
      control,
    ]);
  return Modal({ open, onClose: close, width: 400, gap: "md" }, () => [
    Text(() => t("settings.title"), { fontSize: 28, fontWeight: "bold" }),
    row(
      "settings.volume",
      Slider({
        value: () => now().volume,
        onChange: (v) => settings.edit((s) => void (s.volume = v)),
      }),
    ),
    row(
      "settings.shake",
      Slider({
        value: () => now().shake,
        onChange: (v) => settings.edit((s) => void (s.shake = v)),
      }),
    ),
    row(
      "settings.language",
      Select<Language>({
        value: () => now().language ?? (i18n.locale as Language),
        onChange: (v) => settings.edit((s) => void (s.language = v)),
        options: Object.entries(LANGUAGES).map(([value, label]) => ({
          value: value as Language,
          label,
        })),
      }),
    ),
    Button(
      { variant: "primary", onPress: close },
      Text(() => t("close")),
    ),
  ]);
}
