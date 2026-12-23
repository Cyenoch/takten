import type { App } from "@takten/core";
import { Render } from "@takten/render";
import { Box, Column, Row, Spacer, Text, UiApi, poll } from "@takten/ui";
import type { controls } from "./controls";
import { Guardian, abilities } from "./rules";

export const scale = ({ width, height }: { width: number; height: number }) =>
  Math.min(width / 480, height / 540);

export function mountHud(app: App, input: ReturnType<typeof controls>) {
  const hud = app.get(UiApi);
  const guardians = app.world.query(Guardian);
  const render = app.get(Render);
  const center = (axis: "x" | "y") => {
    const { width, height } = render.size;
    return (
      ((axis === "x" ? width : height) / 2 + input.aim[axis] * Math.min(width, height)) /
      scale(render.size)
    );
  };
  const crosshair = hud.mount(
    () =>
      Box({
        position: "absolute",
        left: poll(() => center("x") - 3),
        top: poll(() => center("y") - 3),
        width: 6,
        height: 6,
        radius: 3,
        background: "#fff6d4",
      }),
    { safeArea: false },
  );
  const panel = hud.mount(() => {
    const selected = poll(() => app.world.getField(guardians.first(), Guardian, "selected"));
    const health = poll(() => app.world.getField(guardians.first(), Guardian, "playerHp"));
    const hp = poll(() => app.world.getField(guardians.first(), Guardian, "hp"));
    return Column(
      {
        width: "100%",
        height: "100%",
        color: "#ffeccc",
      },
      [
        Row({ padding: 20, align: "center", gap: 6 }, [
          Text(() => (hp() ? "Guardian   " + hp() + " / 6" : "Guardian defeated"), {
            fontWeight: "bold",
            fontSize: 20,
          }),
          Spacer(),
          Text(() => "HP  " + health(), { fontSize: 16 }),
          Box(
            {
              label: "Dodge",
              background: "#192641dc",
              radius: 20,
              paddingX: 14,
              paddingY: 10,
              onPress: input.dodge,
            },
            "Dodge",
          ),
          Box(
            {
              background: "#192641dc",
              paddingX: 18,
              paddingY: 10,
              radius: 20,
              label: "Reset",
              onPress: input.reset,
            },
            "Reset",
          ),
        ]),
        Spacer(),
        Row({ align: "center", gap: 4, padding: 10 }, [
          Spacer(),
          ...abilities.map((name, index) =>
            Box(
              {
                label: name,
                paddingX: 11,
                paddingY: 10,
                radius: 18,
                style: () => ({
                  background: selected() === index ? "#37667b" : "#0b192bd9",
                }),
                onPress: () => input.select(index),
              },
              Text(name, { fontSize: 14 }),
            ),
          ),
          Spacer(),
        ]),
      ],
    );
  });
  return () => {
    crosshair();
    panel();
  };
}
