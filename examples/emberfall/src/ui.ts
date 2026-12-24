import { AudioMixer, DEFAULT_BUSES } from "@takten/audio";
import { LocalCamera, SHAKES } from "@takten/camera";
import type { Plugin } from "@takten/core";
import { Read, With } from "@takten/ecs";
import { LiveInput, readInput } from "@takten/input";
import type { PlatformApi } from "@takten/platform";

import {
  Box,
  Column,
  createTheme,
  darkTheme,
  FloatingNumberLayer,
  FloatingNumbers,
  Icon,
  Image,
  onCleanup,
  poll,
  Row,
  Show,
  signal,
  Spacer,
  Text,
  UiApi,
  watch,
  type UiChild,
} from "@takten/ui";
import { Button, Modal, TouchControls } from "@takten/ui-kit";
import { actions, moveStick } from "./setup";
import { Altar, Enemy, Impact, Keeper, Phase, Species, Watch } from "./state";

const theme = createTheme(darkTheme, {
  colors: {
    accent: "#ffc864",
    accentHover: "#ffdc8b",
    accentPressed: "#ed9a4d",
    onAccent: "#281833",
    neutral: "#353052",
    neutralHover: "#48446a",
    surface: "#191932",
    text: "#fff4d9",
    focus: "#ffe79e",
  },
});
const ink = { color: "#17152e", width: 3 } as const;
const panel = "#14132cd9";

export const interfacePlugin = (platform: PlatformApi): Plugin => ({
  name: "emberfall.ui",
  requires: ["emberfall", "ui", "camera", "audio"],
  build(b) {
    b.startup((app) => {
      const { world } = app;
      const ui = app.get(UiApi);
      ui.theme.set(theme);
      const mixer = app.get(AudioMixer);
      mixer.setVolume(DEFAULT_BUSES.music, 0.36);
      void mixer.playMusic("ambience.wav", { crossfade: 1 });
      const camera = app.get(LocalCamera);
      const live = app.get(LiveInput);
      const input = readInput(app, actions);
      // Each separate hit costs one or two points. Pin just their glyphs and the minus sign.
      const numbers = new FloatingNumbers({ max: 12, merge: 0, characters: "-12" });
      app.onceEvent(
        Impact,
        (hit) => hit.entity,
        (hit) => {
          const heavy = hit.fatal || hit.damage > 1;
          app.time.freeze({ seconds: hit.keeper ? 0.065 : heavy ? 0.045 : 0.023 });
          camera.impact(hit.keeper ? SHAKES.hurt : SHAKES.heavyHit, {
            scale: hit.keeper ? 0.85 : heavy ? 0.52 : 0.25,
          });
          live.rumble(0, { strong: hit.keeper ? 0.55 : 0.18, weak: 0.25, duration: 0.08 });
          numbers.add({
            value: -hit.damage,
            target: hit.entity,
            x: hit.x,
            y: hit.y,
            look: hit.damage > 1 ? "strong" : "normal",
          });
        },
      );
      const zh = platform.languages[0]?.startsWith("zh");
      const label = (en: string, cn: string) => (zh ? cn : en);
      const paused = signal(false);
      const phase = () => world.resource(Watch).phase;
      const pause = () => {
        if (phase() === Phase.hunt || phase() === Phase.escape) paused.set(true);
      };
      app.onDispose(platform.lifecycle.onHide(pause));
      app.onAfterStep(() => {
        if (input.justPressed("pause")) pause();
      });
      const hero = world.query(With(Keeper));
      const enemies = world.query(Read(Enemy));
      const altars = world.query(With(Altar));
      const touch = () =>
        live.activeDevice()?.kind === "touch" ||
        (!live.activeDevice() && platform.input.getCapabilities?.().hasTouch === true);
      ui.mount(
        () => [
          FloatingNumberLayer(numbers),
          Show(
            poll(
              () =>
                touch() &&
                (phase() === Phase.ready || phase() === Phase.hunt || phase() === Phase.escape),
            ),
            () => [
              Box(
                {
                  position: "absolute",
                  left: () => ui.viewport().safeArea.left + 28 / ui.viewport().scale,
                  bottom: () => ui.viewport().safeArea.bottom + 38 / ui.viewport().scale,
                  width: () => 76 / ui.viewport().scale,
                  height: () => 76 / ui.viewport().scale,
                  radius: "full",
                  hit: "ignoreAll",
                  align: "center",
                  justify: "center",
                  opacity: poll(() => (live.joystick(moveStick).active ? 0 : 1)),
                  background: "#24172a6b",
                  outlineColor: "#ffd58f99",
                  outlineWidth: 2,
                },
                Icon({
                  name: {
                    width: 2,
                    strokes: [
                      [9, 5, 12, 2, 15, 5],
                      [9, 19, 12, 22, 15, 19],
                      [5, 9, 2, 12, 5, 15],
                      [19, 9, 22, 12, 19, 15],
                    ],
                  },
                  color: "#fff0cdbf",
                  size: 44,
                }),
              ),
              TouchControls({
                input: live,
                content: {
                  pulse: () => Image({ src: "flame.png", width: 31, height: 40 }),
                  dash: () =>
                    Icon({
                      opacity: poll(() =>
                        hero.count() && world.getField(hero.first(), Keeper, "dashWait") > 0
                          ? 0.3
                          : 1,
                      ),
                      name: {
                        strokes: [
                          [4, 5, 11, 12, 4, 19],
                          [13, 5, 20, 12, 13, 19],
                        ],
                        width: 3,
                      },
                      size: 30,
                    }),
                },
              }),
            ],
          ),
        ],
        { safeArea: false },
      );
      ui.mount(() => {
        const short = () => ui.viewport().height < 640;
        const ready = poll(() => phase() === Phase.ready);
        const active = poll(() => phase() === Phase.hunt || phase() === Phase.escape);
        const hp = poll(() => (hero.count() ? world.getField(hero.first(), Keeper, "health") : 0));
        const hint = poll(() => {
          const { fires, charged, phase } = world.resource(Watch);
          if (phase === Phase.escape) return label("Enter the gate", "穿过山门");
          if (fires === altars.count()) {
            let health = 0;
            enemies.each((_id, enemy) => {
              if (enemy.kind === Species.warden) health = enemy.health;
            });
            return label("Defeat the Warden", "击败守卫") + "  ·  " + health;
          }
          const task = charged
            ? label("Pulse by an altar", "靠近祭坛放光")
            : label("Collect an ember", "拾取火种");
          return task + "   " + fires + " / " + altars.count();
        });
        const guide = poll(() => {
          const { fires, phase } = world.resource(Watch);
          if (phase === Phase.escape) return "";
          if (fires === altars.count())
            return label(
              "Pulse near a lit altar for double hits",
              "引守卫入灯阵，放光造成双倍伤害",
            );
          if (fires === 2)
            return label("Last altar breaks the shield", "点亮最后一座祭坛，破除守卫护盾");
          if (fires === 1)
            return label("Every lit altar echoes your pulse", "点亮的祭坛会随你一起放光");
          if (touch())
            return label(
              "Drag to move   ·   Hold flame   ·   Slide to » to dash",
              "左侧拖动   ·   按住火焰放光   ·   滑向 » 冲刺",
            );
          if (live.activeDevice()?.kind === "gamepad")
            return label(
              "Left stick   ·   A  Pulse   ·   B  Dash",
              "左摇杆移动   ·   A 放光   ·   B 冲刺",
            );
          return label(
            "WASD  Move     Space  Pulse     Shift  Dash",
            "WASD 移动     空格 放光     Shift 冲刺",
          );
        });
        const tip = () =>
          Box(
            { background: panel, radius: "full", paddingX: 14, paddingY: 7 },
            Text(guide, {
              fontSize: () => (short() ? 16 : 17),
              fontWeight: "bold",
              textAlign: "center",
            }),
          );
        return Column(
          {
            width: "100%",
            height: "100%",
            paddingX: () => (short() ? 14 : 26),
            paddingY: () => (short() ? 10 : 18),
          },
          [
            Show(ready, () =>
              Column(
                {
                  align: "start",
                  gap: 6,
                  enter: { opacity: 0, y: -10 },
                },
                [
                  Image({
                    src: "wordmark.png",
                    width: () => (short() ? 216 : 332),
                    height: () => (short() ? 39 : 60),
                  }),
                  Text(label("Carry the embers to three altars", "将火种带到三座祭坛"), {
                    fontSize: 19,
                    fontWeight: "bold",
                    textOutline: ink,
                  }),
                ],
              ),
            ),
            Show(active, () =>
              Row({ width: "100%", align: "center", gap: 10 }, [
                Column({ gap: 3, align: "start" }, [
                  Row(
                    { gap: 2 },
                    Array.from({ length: 5 }, (_, i) =>
                      Image({
                        src: "flame.png",
                        width: 24,
                        height: 31,
                        opacity: () => (hp() > i ? 1 : 0.23),
                        scale: () => (hp() > i ? 1 : 0.74),
                        transition: "bouncy",
                      }),
                    ),
                  ),
                  Text(hint, { fontSize: 19, fontWeight: "bold", textOutline: ink }),
                ]),
                Spacer(),
                Button(
                  {
                    onPress: pause,
                    label: label("Pause", "暂停"),
                    style: { radius: "full", background: panel, paddingX: 13 },
                  },
                  Icon({
                    name: {
                      strokes: [
                        [8, 5, 8, 19],
                        [16, 5, 16, 19],
                      ],
                      width: 4,
                    },
                  }),
                ),
              ]),
            ),
            Spacer(),
            Show(
              () => ready() || active(),
              () =>
                Column(
                  {
                    align: "center",
                    gap: 10,
                  },
                  [
                    Show(
                      () => ready() && !short(),
                      () =>
                        Button(
                          {
                            variant: "primary",
                            action: "begin",
                            size: "lg",
                            style: { radius: "full", paddingX: 35 },
                          },
                          Text(label("Begin watch", "开始守夜")),
                        ),
                    ),
                    Show(() => Boolean(guide()), tip),
                  ],
                ),
            ),
          ],
        );
      });
      ui.mount(() => {
        watch(() => {
          if (!paused()) return;
          const hold = app.time.hold(0);
          const quiet = mixer.enter({ music: { volume: 0.35, lowpass: 850 } });
          onCleanup(() => {
            hold.release();
            quiet.leave();
          });
        });
        const close = () => paused.set(false);
        const toggle = (
          status: () => boolean,
          change: (next: boolean) => void,
          on: string,
          off: string,
        ): UiChild => {
          const enabled = poll(status);
          return Button(
            { onPress: () => change(!status()) },
            Text(() => (enabled() ? on : off)),
          );
        };
        return Modal({ open: paused, onClose: close, width: 300, gap: 10 }, () => [
          Text(label("Paused", "已暂停"), { fontSize: 28, fontWeight: "bold" }),
          Button(
            { variant: "primary", autoFocus: true, onPress: close },
            Text(label("Resume", "继续")),
          ),
          toggle(
            () => !mixer.isMuted(DEFAULT_BUSES.master),
            (on) => mixer.setMuted(DEFAULT_BUSES.master, !on),
            label("Sound on", "声音已开"),
            label("Sound off", "声音已关"),
          ),
          toggle(
            () => camera.strength > 0,
            (on) => {
              camera.strength = on ? 1 : 0;
            },
            label("Shake on", "镜头震动开"),
            label("Shake off", "镜头震动关"),
          ),
        ]);
      });
      ui.mount(() => {
        const ended = poll(() => phase() === Phase.lost || phase() === Phase.dawn);
        return Modal({ open: ended, width: 320, gap: 14 }, () => {
          const win = phase() === Phase.dawn;
          const { elapsed, fires } = world.resource(Watch);
          return [
            Text(win ? label("Daybreak", "破晓") : label("Light lost", "灯火熄灭"), {
              fontSize: 34,
              color: "accent",
              fontWeight: "bold",
            }),
            Text(
              win
                ? label("Watch time  ", "守夜用时  ") + (elapsed / 60).toFixed(1) + " s"
                : label("Altars lit  ", "已点亮祭坛  ") + fires + " / " + altars.count(),
            ),
            Button(
              { action: "begin", autoFocus: true, variant: "primary" },
              Text(win ? label("Play again", "再玩一次") : label("Try again", "重试")),
            ),
          ];
        });
      });
    });
  },
});
