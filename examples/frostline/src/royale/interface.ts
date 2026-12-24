import type { App } from "@takten/core";
import { NULL_ENTITY, type EntityId } from "@takten/ecs";
import { readInput, LiveInput } from "@takten/input";
import type { PlatformApi } from "@takten/platform";
import { Render } from "@takten/render";
import type { SceneContext } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { Box, Column, Row, Show, Text, UiApi, poll, signal } from "@takten/ui";
import { Button } from "@takten/ui-kit";
import type { RoyaleCameraRig } from "./cameraBlends";
import { controls } from "../input";
import { Aim, Intent, OperatorView, Motion, buttons } from "./control";
import { Inventory, Shield, Weapon } from "./items";
import { Deployment, Source } from "./layout";
import { lootContext } from "./loot";
import { Life, Match, Member, RecoveryRight, Squad, modes } from "./match";
import { encodeOperation, orderLayout, orders, type Order } from "./orders";
import { nearby } from "./play";
import {
  chooseQuickHeal,
  createPanelController,
  createRoyaleHud,
  type Prompts,
  type RoyaleCueHooks,
} from "./ui";

export function guardTab(platform: PlatformApi, context: SceneContext) {
  let release: (() => void) | undefined;
  const guard = (active: boolean) => {
    if (active) release ??= platform.lifecycle.preventUnload();
    else if (release) {
      release();
      release = undefined;
    }
  };
  context.onCleanup(() => guard(false));
  return guard;
}
export function playerHud(
  app: App,
  context: SceneContext,
  platform: PlatformApi,
  match: EntityId,
  actor: EntityId,
  cues: RoyaleCueHooks,
  clock: () => number,
  leave: ((replay: boolean) => void) | undefined,
  acknowledge: RoyaleCameraRig["triggerAction"],
) {
  const { world } = app,
    tables = app.get(Tables),
    render = app.get(Render),
    live = app.get(LiveInput),
    input = readInput(app, controls);
  const guard = leave ? undefined : guardTab(platform, context);
  const panels = createPanelController();
  let triggers = 0;
  context.onCleanup(
    platform.input.onEvent((event) => {
      if (event.type === "blur" || event.type === "pointercancel") triggers = 0;
      else if ("pointerType" in event && event.pointerType === "mouse" && "buttons" in event)
        triggers = event.buttons & 3;
    }),
  );
  const ctx = lootContext(app);
  const zh = platform.languages[0]?.startsWith("zh");
  const prompts: Prompts = {
    label: (en, cn) => (zh ? cn : en),
    touch: () =>
      live.activeDevice()?.kind === "touch" ||
      (!live.activeDevice() && platform.input.getCapabilities?.().hasTouch === true),
    pad: () => live.activeDevice()?.kind === "gamepad",
  };
  const { label } = prompts;
  let pending: Partial<Order> = {};
  const toggle = signal(false);
  const paused = () => panels.panel() === "pause";
  const submit = (order: Partial<Order>) => {
    if (order.menu === "again") acknowledge("replay");
    if (order.request === "draw" || order.request === "swap") acknowledge("swap");
    if (order.request === "fit" || order.request === "remove") acknowledge("attachment");
    pending = { ...pending, ...order };
  };
  const menu = () => world.getField(match, Match, "phase") === "selecting";
  const lobby = () => menu() || world.getField(match, Match, "phase") === "loading";
  const unmount = app.get(UiApi).mount(
    () => {
      const selecting = poll(lobby);
      return [
        Show(selecting, () =>
          Box(
            {
              position: "absolute",
              inset: 0,
              align: "center",
              justify: "center",
              background: "#05122570",
            },
            Column({ gap: 18, align: "center" }, [
              Text("FROSTLINE", { fontSize: 54, fontWeight: "bold", color: "#f4faff" }),
              Row(
                { gap: 10 },
                modes.map((mode, i) => {
                  const name = [
                    label("Solo", "单排"),
                    label("Duos", "双排"),
                    label("No-Fill", "单人双排"),
                  ][i]!;
                  return Button({ label: name, onPress: () => submit({ menu: mode }) }, Text(name));
                }),
              ),
              platform.name === "web" && typeof location !== "undefined"
                ? Button(
                    {
                      label: label("Online", "联机"),
                      onPress: () => {
                        const url = new URL(location.href);
                        url.searchParams.set("online", "");
                        location.assign(url.href);
                      },
                    },
                    Text(label("Online", "联机")),
                  )
                : undefined,
              Text(
                () =>
                  label(
                    "Enter · Solo    /    Space · Launch    /    X · Dive",
                    "回车 · 单排    /    空格 · 跳伞    /    X · 俯冲",
                  ),
                { fontSize: 15 },
              ),
            ]),
          ),
        ),
        Show(
          () => !selecting(),
          () => {
            const hud = createRoyaleHud({
              app,
              world,
              tables,
              match: () => match,
              actor: () => actor,
              step: clock,
              panels,
              prompts,
              cues,
              view: () => render.displayedViews.find((v) => v.kind === "3d"),
              aimSample: () => {
                const aim = world.get(actor, Aim);
                if (!aim.endX && !aim.endY && !aim.endZ) return;
                const ray = world.getField(actor, Intent, "aim") === "ray";
                return {
                  raw: ray ? { x: aim.pointerX, y: aim.pointerY } : undefined,
                  muzzleEnd: { x: aim.endX, y: aim.endY, z: aim.endZ },
                  spread: world.getField(actor, OperatorView, "spread"),
                };
              },
              commands: {
                transfer: (op, revision) =>
                  leave ? { ok: false, reason: "online" } : submit(encodeOperation(op, revision)),
                drawWeapon: (slot) =>
                  submit({
                    request: slot === "holstered" ? "holster" : "draw",
                    to: Number(slot === "secondary"),
                  }),
                useHeal: (_, slot) => submit({ request: "use", from: slot }),
                cancelHeal: () => submit({ request: "inspect" }),
                setAdsMode: (mode) => toggle.set(mode === "toggle"),
                setAdsZoom: (zoom) => submit({ zoom }),
                playAgain: () => {
                  if (!leave) return submit({ menu: "again" });
                  acknowledge("replay");
                  leave(true);
                },
                returnToLobby: () => (leave ? leave(false) : submit({ menu: "lobby" })),
              },
            });
            const status = poll(() => {
              const phase = world.getField(actor, Motion, "phase");
              if (phase === "aboard") {
                const wait = world.getField(match, Deployment, "departure") - clock();
                return wait > 0
                  ? label("Launch in ", "准备跳伞 ") + Math.ceil(wait / 60)
                  : label("Space · Launch   G · Break away", "空格 · 跳伞   G · 脱离");
              }
              if (phase === "descending" || phase === "braking")
                return label("WASD · Steer    X · Dive", "WASD · 调整方向    X · 俯冲");
              if (!world.has(actor, Inventory)) return "";
              const kit = world.get(actor, Inventory),
                life = world.get(actor, Life);
              const id =
                kit.active === "holstered"
                  ? NULL_ENTITY
                  : kit.guns[kit.active === "primary" ? 0 : 1];
              const gun = id ? world.get(id, Weapon) : undefined;
              return (
                (life.phase === "downed"
                  ? label("Downed ", "倒地 ") + life.downedHealth
                  : "HP " +
                    life.health +
                    "   EVO " +
                    (kit.evo ? world.getField(kit.evo, Shield, "charge") : 0)) +
                "    " +
                (gun ? gun.gun + "  " + gun.loaded : label("F · Pick up", "F · 拾取"))
              );
            });
            return [
              hud.children,
              Show(
                () => prompts.touch() && panels.panel() === "play" && !paused(),
                () => {
                  const buttons: Record<string, string> = {
                    sprint: label("Run", "疾跑"),
                    jump: label("Jump", "跳跃"),
                    crouch: label("Slide", "滑铲"),
                    ads: label("ADS", "开镜"),
                    fire: label("Fire", "射击"),
                    detach: label("Split", "脱离"),
                  };
                  return [
                    ...live.virtualControls.flatMap((control) => {
                      if (control.kind !== "button" || !buttons[control.action]) return [];
                      const state = poll(() => live.virtualButton(control.def));
                      const scale = () => app.get(UiApi).viewport().scale;
                      return [
                        Box(
                          {
                            position: "absolute",
                            hit: "ignoreAll",
                            left: () => (state().x - state().width / 2) / scale(),
                            top: () => (state().y - state().height / 2) / scale(),
                            width: () => state().width / scale(),
                            height: () => state().height / scale(),
                            radius: () => state().radius / scale(),
                            align: "center",
                            justify: "center",
                            background: () => (state().pressed ? "#32c9dcb0" : "#0b1a3070"),
                          },
                          Text(buttons[control.action]!, { fontSize: 13 }),
                        ),
                      ];
                    }),
                    Row({ position: "absolute", left: 22, bottom: 24, gap: 8 }, [
                      Button(
                        { label: label("Pack", "背包"), onPress: () => panels.open("inventory") },
                        Text(label("Pack", "背包")),
                      ),
                      Button(
                        { label: label("Heal", "治疗"), onPress: () => panels.open("healWheel") },
                        Text(label("Heal", "治疗")),
                      ),
                      Button(
                        { label: label("Take", "拾取"), action: "take" },
                        Text(label("Take", "拾取")),
                      ),
                      Button(
                        { label: label("Reload", "换弹"), action: "reload" },
                        Text(label("Reload", "换弹")),
                      ),
                    ]),
                  ];
                },
              ),
              Show(paused, () =>
                Box(
                  {
                    position: "absolute",
                    inset: 0,
                    align: "center",
                    justify: "center",
                    background: "#05122588",
                    hit: "block",
                  },
                  Button(
                    { label: label("Resume", "继续"), onPress: () => panels.close() },
                    Text(label("Resume", "继续")),
                  ),
                ),
              ),
              Show(
                () => panels.panel() === "play" && !!status(),
                () =>
                  Column(
                    {
                      position: "absolute",
                      bottom: 18,
                      left: "35%",
                      width: "30%",
                      gap: 4,
                      align: "center",
                      paddingY: 6,
                      radius: 10,
                      background: "#05172cc9",
                    },
                    [
                      Text(status, { fontSize: 18, fontWeight: "bold" }),
                      Show(
                        () => !prompts.touch(),
                        () =>
                          Text(
                            () =>
                              label(
                                "C · Slide    Tab · Pack    T · ADS ",
                                "C · 滑铲    Tab · 背包    T · 开镜 ",
                              ) + (toggle() ? label("Toggle", "切换") : label("Hold", "按住")),
                            { fontSize: 13 },
                          ),
                      ),
                    ],
                  ),
              ),
            ];
          },
        ),
      ];
    },
    { safeArea: false },
  );
  context.onCleanup(unmount);
  return () => {
    if (app.stepHookEnabled("input.sample") === false) return;
    const squad = world.getField(actor, Member, "squad");
    const active = !!squad && world.getField(squad, Squad, "status") === "competing";
    guard?.(active);
    const held =
      triggers |
      (Number(input.pressed("grenade")) * buttons.throw) |
      (Number(input.pressed("fire")) * buttons.fire) |
      (Number(input.pressed("ads")) * buttons.ads);
    if (!active && panels.panel.peek() === "pause") panels.close();
    if (active && input.justPressed("pause")) {
      if (panels.ownership.peek() === "play") panels.open("pause");
      else {
        panels.close();
        acknowledge("cancel");
      }
    }
    const inactive = panels.panel.peek() === "pause" || platform.lifecycle.hidden;
    if (active && !inactive && panels.ownership.peek() === "play") {
      if (input.justPressed("bag"))
        panels.open(world.getField(actor, Life, "phase") === "eliminated" ? "recap" : "inventory");
      else if (input.justPressed("map")) panels.open("map");
      else if (input.justPressed("wheel")) {
        acknowledge("wheel");
        panels.open("healWheel");
      } else if (input.justPressed("quickHeal")) {
        const choice = chooseQuickHeal(world, tables, actor);
        if (choice) submit({ request: "use", from: choice.slot });
      }
      if (input.justPressed("toggleSight")) toggle.update((v) => !v);
      if (!leave && input.justReleased("take") && world.has(actor, Inventory)) {
        const anchor = nearby(ctx, actor);
        if (
          anchor &&
          (world.has(anchor, RecoveryRight) ||
            (world.has(anchor, Source) &&
              ["bin", "package"].includes(world.getField(anchor, Source, "kind"))))
        )
          panels.open("container", anchor);
      }
    }
    const captured = inactive || panels.advanceOwnership(held) !== "play";
    orderLayout.encode(
      {
        ...orderLayout.substitute(),
        ...pending,
        captured,
        paused: inactive,
        toggle: toggle.peek(),
      },
      orders.bytes(world),
    );
    pending = {};
  };
}
