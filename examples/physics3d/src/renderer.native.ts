import type { AnyAppBuilder } from "@takten/core";
import { MeshWriter } from "@takten/render";
import { nativeRender, nativeText, nativeUi } from "@takten/render-native";
import { onSceneEnter } from "@takten/scene/runtime";
import { Transform3D } from "@takten/transform";
import { Drawing, poll, UiApi } from "@takten/ui";
import { Collider3D } from "@takten/physics3d";
import { Delivery, harbor, ramp } from "./harbor";
import { Flare, part } from "./rules";

export const renderer = () => nativeRender();

export function attach(builder: AnyAppBuilder) {
  builder.use(nativeText()).use(nativeUi());
  // The native 2D renderer shows a harbor chart of the same solved bodies.
  builder.startup((app) => {
    const { world } = app;
    onSceneEnter(app, ({ file, context }) => {
      if (file !== harbor) return;
      const ui = app.get(UiApi);
      const courier = part(world, "courier");
      const flares = world.query(Flare);
      context.onCleanup(
        ui.mount(
          () => {
            const step = poll(() => app.stepIndex);
            return Drawing({
              width: "100%",
              height: "100%",
              background: "#138393",
              color: "#ffffff",
              hit: "ignoreAll",
              draw(width, height) {
                step();
                const mesh = new MeshWriter();
                const unit = Math.min(width / 24, height / 13);
                const pose = (name: string) => world.get(part(world, name), Transform3D);
                function box(
                  x: number,
                  y: number,
                  z: number,
                  hx: number,
                  hz: number,
                  color: number,
                ) {
                  const cx = width / 2 + (x - 1.4) * unit;
                  const cy = height / 2 + (z + 1.4 - y * 0.65) * unit;
                  const point = (dx: number, dz: number) =>
                    mesh.vertex(cx + dx * unit, cy + dz * unit, 0, 0, color);
                  mesh.quad(point(-hx, -hz), point(hx, -hz), point(hx, hz), point(-hx, hz));
                }
                const deck = (name: string, color: number) => {
                  const { x, y, z } = pose(name);
                  const { hx, hy, hz } = world.get(part(world, name), Collider3D);
                  box(x, y + hy, z, hx, hz, color);
                };
                deck("floor", 0xfff3d1ff);
                const slope = pose("ramp");
                box(
                  slope.x,
                  slope.y + ramp.rise / 2,
                  slope.z,
                  ramp.width / 2,
                  ramp.depth / 2,
                  0x245580ff,
                );
                deck("lift", 0xffbc23ff);
                deck("roof", 0xfff3d1ff);
                const phase = world.getField(courier, Delivery, "phase");
                const pad = pose("plate");
                box(pad.x, 0, pad.z, 0.87, 0.76, phase === "loading" ? 0x162941ff : 0x39f3cbff);
                deck("crate", 0xffbc23ff);
                const post = pose("post"),
                  gate = pose("gate");
                for (let i = 0; i <= 16; i++)
                  box(
                    post.x + ((gate.x - post.x) * i) / 8,
                    0,
                    post.z + ((gate.z - post.z) * i) / 8,
                    0.16,
                    0.16,
                    i % 2 ? 0xf24c42ff : 0x162941ff,
                  );
                const target = pose("beacon");
                box(
                  target.x,
                  target.y,
                  target.z,
                  0.64,
                  0.64,
                  phase === "lit" ? 0x39f3cbff : 0xf24c42ff,
                );
                const player = pose("courier");
                box(player.x, player.y, player.z, 0.38, 0.38, 0x162941ff);
                box(player.x, player.y, player.z, 0.24, 0.24, 0x39f3cbff);
                flares.each((id) => {
                  const flare = world.get(id, Transform3D);
                  box(flare.x, flare.y, flare.z, 0.13, 0.13, 0xffbc23ff);
                });
                return mesh.build();
              },
            });
          },
          { safeArea: false },
        ),
      );
    });
  });
}
