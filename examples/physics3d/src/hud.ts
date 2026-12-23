import type { App } from "@takten/core";
import { LiveInput } from "@takten/input";
import { Transform3D } from "@takten/transform";
import {
  Box,
  Column,
  Row,
  Show,
  Spacer,
  Text,
  UiApi,
  poll,
  pollStore,
  safeAreaPadding,
} from "@takten/ui";

import { stick } from "./controls";
import { Delivery } from "./harbor";
import { liftTop, part } from "./rules";

const ink = "#1a2138";
const cream = "#fff6db";
const yellow = "#ffdc58";

export function hud(app: App, touchPrimary = false) {
  const ui = app.get(UiApi);
  const input = app.get(LiveInput);
  const { world } = app;
  const courier = part(world, "courier"),
    lift = part(world, "lift");
  return ui.mount(
    () => {
      const phase = poll(() => world.getField(courier, Delivery, "phase"));
      const seconds = poll(() =>
        (world.getField(courier, Delivery, "elapsed") * app.stepDt).toFixed(1),
      );
      const raised = poll(() => world.getField(lift, Transform3D, "y") > liftTop - 0.03);
      const device = poll(() => input.activeDevice()?.kind);
      const touch = () => device() === "touch" || (touchPrimary && !device());
      const pad = () => device() === "gamepad";
      const hint = () => {
        switch (phase()) {
          case "loading":
            return "Push up onto the pad";
          case "boarding":
            return "Go right to the lift";
          case "riding":
            return raised() ? "Jump right to the roof" : "Ride the lift to the top";
          case "aiming":
            return "Fire at the beacon";
          case "lit":
            return "Beacon lit!";
        }
      };
      const press = (action: string) => {
        ui.input.press(action);
        ui.input.release(action);
      };
      const button = {
        background: ink,
        color: cream,
        fontWeight: "bold",
        focusable: false,
        justify: "center",
        align: "center",
        radius: 40,
        paddingX: 20,
        height: 46,
        pressStyle: { scale: 0.93 },
        hoverStyle: { background: yellow, color: ink },
      } as const;
      const rightInset = () => {
        const { width, height, safeArea, occluded } = ui.viewport();
        let inset = 0;
        for (const rect of occluded) {
          if (rect.x > width / 2 && rect.y < height / 2)
            inset = Math.max(inset, width - safeArea.right - rect.x);
        }
        return inset;
      };
      return Column(
        {
          width: "100%",
          height: "100%",
          color: cream,
          fontSize: 18,
          fontWeight: "bold",
          style: () => safeAreaPadding(ui.viewport()),
        },
        [
          Show(
            () => phase() !== "lit",
            () =>
              Row({ padding: 16, gap: 6, marginRight: rightInset }, [
                Column({ background: ink, radius: 20, paddingX: 20, paddingY: 12, gap: 3 }, [
                  Text("SUNSHIFT", { color: yellow, letterSpacing: 4, fontSize: 16 }),
                  Text(hint),
                ]),
                Spacer(),
                Box({ ...button, label: "Restart", onPress: () => press("restart") }, "Restart"),
              ]),
          ),
          Spacer(),
          Show(
            () => !touch() && phase() !== "lit",
            () =>
              Row({ justify: "center", paddingBottom: 24 }, [
                Row(
                  {
                    background: "#141932ed",
                    radius: 32,
                    paddingX: 16,
                    paddingY: 13,
                    gap: 15,
                    fontSize: 16,
                  },
                  [
                    Text(() => (pad() ? "Stick   Move" : "WASD   Move")),
                    Text(() => (pad() ? "A   Jump" : "Space   Jump")),
                    Text(() => (pad() ? "X   Fire" : "F   Fire"), {
                      color: () => (phase() === "aiming" ? yellow : cream),
                    }),
                  ],
                ),
              ]),
          ),
          Show(
            () => touch() && phase() !== "lit",
            () => {
              const pose = pollStore(() => input.joystick(stick));
              const px = (n: number) => n / ui.viewport().scale;
              const radius = () => px(pose.radius);
              const fire = () => phase() === "aiming";
              return Box({ position: "absolute", inset: 0 }, [
                Box(
                  {
                    position: "absolute",
                    hit: "ignoreAll",
                    transition: "none",
                    background: "#171e3c88",
                    left: () => px(pose.base.x) - radius(),
                    top: () => px(pose.base.y) - radius(),
                    width: () => 2 * radius(),
                    height: () => 2 * radius(),
                    radius,
                  },
                  [
                    Box({
                      position: "absolute",
                      background: cream,
                      transition: "none",
                      width: radius,
                      height: radius,
                      radius,
                      left: () => px(pose.knob.x - pose.base.x) + radius() / 2,
                      top: () => px(pose.knob.y - pose.base.y) + radius() / 2,
                    }),
                  ],
                ),
                Box(
                  {
                    ...button,
                    position: "absolute",
                    right: () => ui.viewport().safeArea.right + px(24),
                    bottom: () => ui.viewport().safeArea.bottom + px(32),
                    width: () => px(86),
                    height: () => px(86),
                    radius: () => px(43),
                    paddingX: 0,
                    background: yellow,
                    color: ink,
                    label: () => (fire() ? "Fire" : "Jump"),
                    onPressStart: (active) => {
                      if (active) press(fire() ? "fire" : "jump");
                    },
                  },
                  [Text(() => (fire() ? "Fire" : "Jump"), { fontSize: () => px(18) })],
                ),
              ]);
            },
          ),
          Show(
            () => phase() === "lit",
            () =>
              Column(
                {
                  position: "absolute",
                  inset: 0,
                  hit: "block",
                  justify: "center",
                  align: "center",
                  gap: 12,
                  background: "#1016359c",
                  enter: { opacity: 0, transition: "fast" },
                },
                [
                  Text("Beacon lit!", { fontSize: 50, color: yellow }),
                  Text(() => "Delivery time  " + seconds() + " s", { tabularNumbers: true }),
                  Box(
                    {
                      ...button,
                      background: cream,
                      color: ink,
                      onPress: () => press("restart"),
                      label: "Play again",
                    },
                    "Play again",
                  ),
                ],
              ),
          ),
        ],
      );
    },
    { safeArea: false },
  );
}
