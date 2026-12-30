import { Assets } from "@takten/assets";
import type { Plugin } from "@takten/core";
import { bool, defineBinaryResource, defineTag, u8, u16, With } from "@takten/ecs";
import { button, defineActions, readInput } from "@takten/input";
import {
  NavAgent,
  NAV_ARRIVED,
  NAV_FLOW,
  NAV_IDLE,
  setDestination,
  stopAgent,
} from "@takten/navigation";
import { defineLayers } from "@takten/render";
import { Sprite } from "@takten/sprite";
import { TileLayer, Tilemaps, packCell, EMPTY } from "@takten/tilemap";
import { addTransform, Transform2D } from "@takten/transform";
import { uiKey } from "@takten/ui";

export const layers = defineLayers("sea", "land", "actors", "cursor", {
  name: "ui",
  space: "screen",
});
export const names = { navigation: ["workers"], layer: layers.defs.map((l) => l.name) };
export const actions = defineActions({
  select: button({ keys: ["KeyQ", uiKey("select")], gamepadButtons: [2] }),
  bridge: button({ keys: ["KeyB", uiKey("bridge")], gamepadButtons: [0] }),
  port: button({ keys: ["KeyP", uiKey("port")], gamepadButtons: [3] }),
  retry: button({ keys: ["KeyR", uiKey("retry")], gamepadButtons: [9] }),
});
export const BRIDGE_COST = 20;
export const PORT_COST = 32;
export const REFUND = 14;
export const GOAL = 240;
export enum Season {
  Planning,
  Shipping,
  Won,
  Lost,
}
export const Harbor = defineBinaryResource("Harbor", {
  phase: u8(),
  remaining: u16(1800),
  wood: u16(38),
  goods: u16(),
  north: bool(true),
  south: bool(),
  selectedNorth: bool(),
  port: bool(),
  shortage: u8(),
});
const Marker = defineTag("Marker");
const Port = defineTag("Port");
export const gameComponents = [
  [Marker, {}],
  [Port, {}],
] as const;
const bridge = packCell({ source: 1, column: 3, row: 0 });
const port = packCell({ source: 1, column: 4, row: 0 });
const MARKET_X = 330;
const PORT_X = 450;

export const game: Plugin = {
  name: "reedport",
  build(b) {
    b.component(Marker, Port).resource(Harbor);
    b.system("update", "trading", (app) => {
      const { world } = app;
      const keys = readInput(app, actions);
      const map = app.get(Tilemaps);
      const worker = app.get(Assets).texture("hand.png");
      const agents = world.query(NavAgent, Transform2D, Sprite);
      const land = world.query(With(TileLayer));
      const cursor = world.query(With(Marker));
      const warehouse = world.query(With(Port));
      const state = world.resource(Harbor);
      function crossing(row: number, built: boolean) {
        for (let x = 17; x < 20; x++) map.setCell(land.first(), x, row, built ? bridge : EMPTY);
        // Return workers on a dismantled span to the nearer bank before the grid updates.
        if (!built)
          agents.each((_, __, p) => {
            if (p.x >= 204 && p.x < 240 && Math.floor(p.y / 12) === row)
              p.x = p.x < 222 ? 198 : 246;
          });
      }
      function expand() {
        for (let y = 8; y < 13; y++)
          for (let x = 32; x < 39; x++) map.setCell(land.first(), x, y, port);
        state.port = true;
        world.setField(warehouse.first(), Sprite, "visible", true);
      }
      function populate() {
        for (let i = 0; i < 120; i++) {
          const id = world.spawn();
          addTransform(world, id, { x: 66 + (i % 12) * 10, y: 55 + Math.floor(i / 12) * 15 });
          world.add(id, NavAgent, {
            mode: NAV_FLOW,
            radius: 1,
            speed: 54 + (i % 13) * 3,
            stopDistance: 2,
            partial: false,
          });
          world.add(id, Sprite, {
            texture: worker,
            layer: layers.index("actors"),
            tint: i % 2 ? 0xffffff : 0xadefff,
          });
        }
      }
      function reset() {
        map.reset(land.first());
        world.setField(warehouse.first(), Sprite, "visible", false);
        Object.assign(state, {
          phase: Season.Planning,
          remaining: 1800,
          wood: 38,
          goods: 0,
          north: true,
          south: false,
          port: false,
          selectedNorth: false,
          shortage: 0,
        });
        let i = 0;
        agents.each((id, _, p, face) => {
          stopAgent(world, id);
          p.x = 66 + (i % 12) * 10;
          p.y = 55 + Math.floor(i / 12) * 15;
          face.flipX = false;
          i++;
        });
      }
      return () => {
        if (!land.count()) return;
        if (!agents.count()) populate();
        if (keys.justPressed("retry")) reset();
        if (state.phase === Season.Won || state.phase === Season.Lost) return;
        if (keys.justPressed("select")) state.selectedNorth = !state.selectedNorth;
        world.setField(cursor.first(), Transform2D, "y", state.selectedNorth ? 90 : 162);
        if (state.shortage) state.shortage--;
        const edit = keys.justPressed("bridge");
        const extend = keys.justPressed("port") && !state.port;
        if (edit || extend) {
          const span = state.selectedNorth ? "north" : "south";
          const cost = edit ? (state[span] ? -REFUND : BRIDGE_COST) : PORT_COST;
          if (state.wood < cost) state.shortage = 75;
          else {
            state.phase = Season.Shipping;
            state.shortage = 0;
            state.wood -= cost;
            if (edit) {
              state[span] = !state[span];
              crossing(state.selectedNorth ? 7 : 13, state[span]);
            } else expand();
          }
        }
        if (state.phase !== Season.Shipping) return;
        let i = 0;
        agents.each((id, a, _, face) => {
          // An arrival belongs to the destination reached, even if the port opens on this step.
          const outbound = a.goalX === MARKET_X || a.goalX === PORT_X;
          if (a.status === NAV_ARRIVED && outbound) {
            if (a.goalX === PORT_X) state.goods++;
            else state.wood++;
            setDestination(world, id, 66 + (i % 8) * 12, 66 + (i % 8) * 18);
          } else if (a.status === NAV_IDLE || a.status === NAV_ARRIVED) {
            setDestination(
              world,
              id,
              state.port ? PORT_X : MARKET_X,
              state.port ? 126 : 78 + (i % 8) * 12,
            );
          } else if (state.port && a.goalX === MARKET_X) {
            setDestination(world, id, PORT_X, 126);
          }
          face.flipX = a.vx < 0;
          i++;
        });
        if (--state.remaining % 60 === 0) state.wood++;
        if (state.goods >= GOAL) state.phase = Season.Won;
        else if (!state.remaining) state.phase = Season.Lost;
        if (state.phase !== Season.Shipping) agents.each((id) => stopAgent(world, id));
      };
    });
  },
};
