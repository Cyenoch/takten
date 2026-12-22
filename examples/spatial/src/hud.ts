import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { project3D, Render } from "@takten/render";
import {
  Box,
  Column,
  Image,
  poll,
  Row,
  safeAreaPadding,
  Show,
  Spacer,
  Text,
  UiApi,
} from "@takten/ui";

import type { Controls } from "./controls";
import { goal, Hunt, restart, seconds, stones } from "./rules";

export const scale = ({ width, height }: { width: number; height: number }) =>
  Math.min(width / 540, height / 640);

export function hud(app: App, fox: EntityId, input: Controls, spatial: boolean) {
  const render = app.get(Render);
  const ui = app.get(UiApi);
  return ui.mount(
    () => {
      const gold = poll(() => app.world.getField(fox, Hunt, "gold"));
      const phase = poll(() => app.world.getField(fox, Hunt, "phase"));
      const score = poll(() => app.world.getField(fox, Hunt, "score"));
      const timer = poll(() =>
        Math.ceil(seconds - app.world.getField(fox, Hunt, "elapsed") * app.stepDt),
      );
      const end = () => phase() === "won" || phase() === "lost";
      const reset = () => input.select(restart);
      const button = {
        radius: 24,
        paddingX: 20,
        paddingY: 11,
        fontWeight: "bold",
        onPress: reset,
        pressStyle: { scale: 0.95 },
        hoverStyle: { background: "#ffc465", color: "#182b38" },
      } as const;
      // Inset the flow layout while keeping projected buttons in full-canvas coordinates.
      const menuInset = () => {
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
          color: "#fff9e9",
          fontSize: 18,
          style: () => safeAreaPadding(ui.viewport()),
        },
        [
          !spatial &&
            Image({
              src: "dusk.png",
              position: "absolute",
              inset: 0,
              fit: "cover",
              color: "#545985",
            }),
          Row({ padding: 24, gap: 12, align: "center", marginRight: menuInset }, [
            !spatial && Image({ src: "firefly.png", width: 72, height: 72 }),
            Column({ marginLeft: spatial ? 108 : 0 }, [
              Text("FOXFIRE", {
                fontSize: 26,
                fontWeight: "bold",
                letterSpacing: 3,
                color: "#ffe598",
              }),
              Text(() => score() + " / " + goal + " caught", {
                fontWeight: "bold",
                tabularNumbers: true,
              }),
            ]),
            Spacer(),
            Text(() => timer() + "s", {
              fontWeight: "bold",
              fontSize: 28,
              tabularNumbers: true,
              color: () => (timer() < 5 ? "#ff9367" : "#fff9e9"),
            }),
            Box({ ...button, background: "#14263adb", label: "Restart" }, "Restart"),
          ]),
          ...stones.map(({ x, z }, i) => {
            const number = i + 1;
            const position = () => {
              const view = render.views[0];
              const size = render.size;
              const unit = scale(size);
              if (view?.kind === "3d") {
                const point = project3D(view, { x, y: 1.96, z });
                if (point.kind === "visible") return { x: point.x / unit, y: point.y / unit };
              }
              return {
                x: (size.width / unit) * (x < 0 ? 0.32 : 0.68),
                y: (size.height / unit) * (z < 0 ? 0.35 : 0.65),
              };
            };
            const left = poll(() => position().x);
            const top = poll(() => position().y);
            const active = () => gold() === number;
            const radius = spatial ? 17 : 44;
            return Box(
              {
                position: "absolute",
                left: () => left() - radius,
                top: () => top() - radius,
                width: radius * 2,
                height: radius * 2,
                radius,
                justify: "center",
                align: "center",
                fontWeight: "bold",
                fontSize: spatial ? 17 : 28,
                transition: "none",
                background: () => (active() ? "#ffda72" : "#172d3ed9"),
                color: () => (active() ? "#4c3012" : "#bcf9fa"),
                onPress: () => input.select(number),
                label: "Stone " + number,
                hoverStyle: { scale: 1.12 },
                pressStyle: { scale: 0.94 },
              },
              String(number),
            );
          }),
          Spacer(),
          Row({ justify: "center", paddingBottom: 24 }, [
            Box({ background: "#0e2035dc", paddingX: 22, paddingY: 12, radius: 24 }, [
              Text(
                spatial
                  ? "Catch the gold firefly   ·   Tap or press 1–4"
                  : "Pick the gold number   ·   Tap or press 1–4",
                { fontWeight: "bold" },
              ),
            ]),
          ]),
          Show(end, () =>
            Column(
              {
                position: "absolute",
                inset: 0,
                background: "#071526b3",
                enter: { opacity: 0, transition: "fast" },
                hit: "block",
                align: "center",
                justify: "center",
                gap: 16,
              },
              [
                Text(() => (phase() === "won" ? "All caught!" : "Time’s up"), {
                  fontSize: 52,
                  fontWeight: "bold",
                }),
                Text(() =>
                  phase() === "won"
                    ? "Finished in " +
                      (app.world.getField(fox, Hunt, "elapsed") * app.stepDt).toFixed(1) +
                      "s"
                    : score() + " of " + goal + " fireflies",
                ),
                Box(
                  { ...button, background: "#ffda72", color: "#342414", label: "Play again" },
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
