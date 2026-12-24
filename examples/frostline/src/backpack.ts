import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { detHypot } from "@takten/math";
import { MeshWriter } from "@takten/render";
import { Transform3D } from "@takten/transform";
import {
  Box,
  Column,
  Drawing,
  FocusScope,
  Icon,
  Image,
  Row,
  Show,
  Text,
  createInteraction,
  poll,
  pollStore,
  useUi,
  type Color,
  type FocusShortcuts,
} from "@takten/ui";
import { vitals } from "./battlefield";
import { capacityOf, feedback, icons, itemName } from "./equipment";
import { canRestore, nearbyLoot, takeAction } from "./inventory";
import {
  clock,
  fieldAction,
  lime,
  padButton,
  plate,
  topRightClearance,
  type Prompts,
} from "./menus";
import { gridCells, radar } from "./radar";
import {
  guns,
  isGun,
  mapSize,
  slots,
  supplies,
  type Equipment,
  type Fighter,
  type Match,
} from "./state";
import { exposed } from "./storm";
import type { CombatMenus } from "./wheel";

export function fieldPanel(
  app: App,
  player: EntityId,
  match: Match,
  hero: Fighter,
  prompts: Prompts,
  menu: CombatMenus,
  portrait: number,
) {
  const { label, pad, touch, reduced } = prompts;
  const ui = useUi();
  const area = ui.viewport;
  const compact = () => area().height < 540;
  const tall = () => area().height - area().safeArea.top - area().safeArea.bottom;
  const edge = () => (compact() ? 21 : 38);
  const controls: FocusShortcuts = {
    bag: {
      keys: ["Tab"],
      gamepadButtons: [13],
      navigation: true,
      onPress: () => menu.toggle("bag"),
    },
    map: {
      keys: ["KeyM"],
      gamepadButtons: [12],
      navigation: true,
      onPress: () => menu.toggle("map"),
    },
  };
  function back(key: string, autoFocus = false) {
    return Row(
      {
        role: "button",
        label: () => label("Back to battle", "返回战场"),
        autoFocus,
        focusable: true,
        height: 48,
        paddingX: 10,
        gap: 9,
        color: "#edf7ff",
        hoverStyle: { color: lime },
        focusStyle: { color: lime, outlineWidth: 2, outlineColor: "#ffffff", outlineOffset: 2 },
        pressStyle: { opacity: 0.62 },
        onPress: menu.close,
        transition: () => (reduced() ? "none" : "fast"),
      },
      [
        Icon({ name: "chevronLeft", size: 19 }),
        Text(() => label("BACK", "返回"), { fontWeight: "bold", fontSize: 16, letterSpacing: 1.1 }),
        Show(
          () => !touch(),
          () =>
            Text(() => (pad() ? `[${padButton(prompts, 1)}]` : "[" + key + "]"), {
              fontSize: 14,
              fontWeight: "bold",
            }),
        ),
      ],
    );
  }

  function scope(shortcuts: FocusShortcuts) {
    return {
      position: "absolute",
      inset: 0,
      align: "center",
      justify: "center",
      hit: "block",
      role: "dialog",
      wrapFocus: true,
      shortcuts,
      onBack: () => {
        menu.close();
        return true;
      },
    } as const;
  }

  function chart() {
    const size = () => Math.min(area().height, area().width);
    const inset = () => area().safeArea.left + edge();
    const distance = poll(() => {
      const px = app.world.getField(player, Transform3D, "x");
      const pz = app.world.getField(player, Transform3D, "z");
      return Math.max(
        0,
        Math.ceil(detHypot(px - match.nextX, pz - match.nextZ) - match.nextRadius),
      );
    });
    const closing = () => match.ring === "closing";
    const status = () => {
      if (match.ring === "final") return label("Storm engulfed", "全域风暴");
      const stage = match.stage + 1;
      return closing()
        ? label("Ring " + stage + " closing", "第 " + stage + " 圈收缩中")
        : label("Ring " + stage + " in", "距第 " + stage + " 次缩圈");
    };
    const legendItem = (swatch: Color, text: () => string, ring = false) =>
      Row({ gap: 7, align: "center" }, [
        Box({
          width: 11,
          height: 11,
          radius: "full",
          background: ring ? "transparent" : swatch,
          ...(ring && { borderWidth: 2, borderColor: swatch }),
        }),
        Text(text, { fontSize: 12, color: "#cfe2f7", fontWeight: "bold", textWrap: "none" }),
      ]);
    const fade = reduced() ? false : { opacity: 0, transition: "fast" as const };
    return FocusScope(
      {
        ...scope(controls),
        label: () => label("Tactical map", "战术地图"),
        background: {
          kind: "linear",
          angle: 90,
          stops: [
            { at: 0, color: "#041123ad" },
            { at: 0.22, color: "#061322" },
            { at: 0.78, color: "#061322" },
            { at: 1, color: "#041123ad" },
          ],
        },
        enter: fade,
        exit: fade,
      },
      () => [
        radar(app, player, match, hero, size, label),
        Column(
          {
            position: "absolute",
            left: inset,
            top: () => area().safeArea.top + edge(),
            gap: 5,
            align: "start",
            enter: reduced() ? false : { x: -12, opacity: 0, transition: "fast" },
          },
          [
            Row({ gap: 6, color: () => (closing() ? "#ffd07c" : "#d3e5fa") }, [
              Image({ src: "bolt.png", width: 17, height: 17 }),
              Text(status, { fontSize: 16, fontWeight: "bold" }),
            ]),
            Show(
              () => match.ring !== "final",
              () =>
                Text(() => clock(Math.ceil(match.countdown / 60)), {
                  fontSize: () => (compact() ? 40 : 54),
                  italic: true,
                  fontWeight: "bold",
                  tabularNumbers: true,
                  lineHeight: 1.08,
                }),
            ),
            Show(
              () => match.nextRadius > 0,
              () =>
                Row({ gap: 7, color: () => (distance() ? "#ffdc97" : lime) }, [
                  Image({ src: "target.png", width: 17, height: 17 }),
                  Text(
                    () =>
                      distance()
                        ? label(distance() + " m to safety", "距安全区 " + distance() + " 米")
                        : label("Inside next ring", "已在下一圈内"),
                    { fontWeight: "bold", fontSize: 14 },
                  ),
                ]),
            ),
            Row({ gap: 14, marginTop: 8, align: "center" }, [
              Row({ gap: 5, align: "center" }, [
                Image({ src: "helmet.png", width: 16, height: 16, color: "#edf6ff" }),
                Text(() => String(match.alive), {
                  fontSize: 16,
                  fontWeight: "bold",
                  tabularNumbers: true,
                }),
                Text(() => label("Alive", "存活"), { fontSize: 12, color: "#b7cce4" }),
              ]),
              Row({ gap: 5, align: "center" }, [
                Image({ src: "target.png", width: 15, height: 15, color: lime }),
                Text(() => String(hero.kills), {
                  fontSize: 16,
                  fontWeight: "bold",
                  tabularNumbers: true,
                }),
                Text(() => label(hero.kills === 1 ? "Kill" : "Kills", "淘汰"), {
                  fontSize: 12,
                  color: "#b7cce4",
                }),
              ]),
            ]),
          ],
        ),
        Column(
          {
            position: "absolute",
            left: inset,
            bottom: () => area().safeArea.bottom + edge(),
            align: "center",
            gap: 3,
            color: "#e1f1ff",
          },
          [
            Text(() => label(mapSize / gridCells + " m", mapSize / gridCells + " 米"), {
              fontSize: 13,
              fontWeight: "bold",
            }),
            Box({
              width: () => size() / gridCells,
              height: 6,
              borderWidth: [0, 1.5, 1.5, 1.5],
              borderColor: "#e1f1ff",
            }),
          ],
        ),
        Column(
          {
            position: "absolute",
            right: () => area().safeArea.right + edge(),
            bottom: () => area().safeArea.bottom + edge(),
            align: "start",
            gap: 5,
            paddingX: 11,
            paddingY: 8,
            radius: 4,
            background: "#061425cc",
            borderWidth: 1,
            borderColor: "#b8e1ff24",
            hit: "ignoreAll",
          },
          [
            legendItem("#b96aff", () => label("Storm front", "风暴前线")),
            legendItem("#ffffff", () => label("Next safe zone", "下一安全区"), true),
            legendItem(lime, () => label("You", "当前位置")),
            legendItem("#ff5c38", () => label("Gunfire", "交火声源")),
          ],
        ),
        Box(
          {
            position: "absolute",
            top: () => topRightClearance(area(), edge() - 12, edge() - 10).top,
            right: () => topRightClearance(area(), edge() - 12, edge() - 10).right,
          },
          back("M", true),
        ),
      ],
    );
  }

  function bag() {
    const nearby = nearbyLoot(app);
    // Throttle/cache ground loot raycasts: only re-query when moved, picked up, or every 10 ticks.
    let cachedGround: ReturnType<typeof nearby> = [];
    let lastX = Number.NaN;
    let lastZ = Number.NaN;
    let lastPickup = -1;
    let lastTick = -100;
    const ground = pollStore(() => {
      const px = app.world.getField(player, Transform3D, "x");
      const pz = app.world.getField(player, Transform3D, "z");
      const moved = Number.isNaN(lastX) || Math.abs(px - lastX) + Math.abs(pz - lastZ) > 0.15;
      const tick = match.elapsed;
      const picked = match.pickup;
      if (moved || picked !== lastPickup || tick < lastTick || tick - lastTick >= 10) {
        lastX = px;
        lastZ = pz;
        lastPickup = picked;
        lastTick = tick;
        cachedGround = nearby({ x: px, y: 0, z: pz });
      }
      return cachedGround;
    });
    const canDrop = () => !isGun(hero.weapon) && hero[hero.weapon] > 0 && !hero.busy;
    function use() {
      if (hero.busy) return;
      if (hero.weapon === "medic" || hero.weapon === "plate") menu.pulse("use");
      menu.close();
    }
    const keys: FocusShortcuts = {
      ...controls,
      ...Object.fromEntries(
        slots.map((slot, i) => [
          slot,
          {
            keys: ["Digit" + (i + 1)],
            onPress: () => {
              if (isGun(slot) || hero[slot]) {
                const target = ui.focus.byId(slot);
                if (target) ui.focus.set(target);
              }
              menu.pulse(slot);
            },
          },
        ]),
      ),
      drop: {
        keys: ["KeyX"],
        gamepadButtons: [15],
        navigation: true,
        onPress: () => {
          if (canDrop()) menu.pulse("drop");
        },
      },
      take: {
        keys: ["KeyF"],
        gamepadButtons: [14],
        navigation: true,
        onPress: () => menu.pulse("take"),
      },
    };
    const inset = () => Math.round(tall() * 0.061);
    const left = () => area().safeArea.left + inset();
    const right = () => area().safeArea.right + inset();
    const center = () => area().safeArea.top + tall() * 0.488;
    const unit = () => tall() / 675;
    const line = () => Math.floor(tall() * 0.204);
    const top = () => Math.round(center() - line() * 1.5);
    const portraitSize = () => Math.round(Math.min(tall() * 0.85, area().width * 0.42));
    const xCenter = () => area().width * 0.513;
    const outside = poll(() =>
      exposed(match, {
        x: app.world.getField(player, Transform3D, "x"),
        z: app.world.getField(player, Transform3D, "z"),
      }),
    );
    const takingFire = () => hero.hurt > 0 && match.elapsed - hero.hurt < 42;
    const blocked = () =>
      !!hero.busy ||
      (!isGun(hero.weapon) &&
        hero.weapon !== "grenade" &&
        (!!hero.dash || !canRestore(hero, hero.weapon)));
    const fade = reduced() ? false : { opacity: 0, transition: "fast" as const };
    const transition = () => (reduced() ? ("none" as const) : ("fast" as const));

    function choice(slot: Equipment) {
      const gun = isGun(slot);
      const active = () => hero.weapon === slot;
      const empty = () => !gun && !hero[slot];
      const title = () => itemName(slot, prompts);
      const interaction = createInteraction();
      const pointed = () => interaction.focused() || interaction.hovered();
      const highlight = () => (active() ? lime : pointed() ? "#ffffff" : "#acc2dc");
      const width = () =>
        Math.round(Math.min(tall() * (gun ? 0.505 : 0.456), area().width * (gun ? 0.31 : 0.29)));
      const number = String(slots.indexOf(slot) + 1);
      const iconSize = () => line() * (gun ? 0.58 : 0.596);
      const amount = Row({ gap: 4, align: "baseline", color: highlight }, [
        Text(() => String(hero[slot]), {
          fontSize: () => (gun ? 21 : 28) * unit(),
          fontWeight: "bold",
          italic: true,
          tabularNumbers: true,
        }),
        Text("/ " + capacityOf(slot), {
          fontSize: () => Math.max(13, 15 * unit()),
          fontWeight: "bold",
          color: "#b9cde3",
        }),
      ]);
      const name = Text(title, {
        fontSize: () => Math.max(14, 19 * unit()),
        fontWeight: "bold",
        color: () => (active() ? lime : "#eef6ff"),
        textWrap: "none",
      });
      const art = Image({
        src: icons[slot],
        width: () => (gun ? width() * 0.78 : iconSize()),
        height: iconSize,
        scale: () => (!reduced() && pointed() ? 1.06 : 1),
        transition,
      });
      return Row(
        {
          role: "button",
          label: title,
          focusable: true,
          focusId: slot,
          interaction,
          autoFocus: active(),
          disabled: empty,
          width,
          height: line,
          gap: () => 13 * unit(),
          onPress: () => {
            if (!active()) menu.pulse(slot);
            else if (!blocked()) use();
          },
          opacity: () => (empty() ? 0.42 : 1),
          opacityMode: "cascade",
          pressStyle: () => ({ scale: reduced() ? 1 : 0.97 }),
          paddingX: () => 13 * unit(),
          transition,
        },
        [
          Drawing({
            position: "absolute",
            inset: 0,
            hit: "ignoreAll",
            opacity: () => (interaction.pressed() ? 1 : pointed() ? 0.8 : active() ? 0.58 : 0),
            transition,
            draw(w, h) {
              const mesh = new MeshWriter();
              const tint = active() ? 0xbad96e00 : 0x97d4ff00;
              // A tapered sweep points towards the item whose slot is in focus.
              const x0 = h * 0.14;
              function streak(left: number, right: number, alpha: number) {
                const p = (x: number, y: number, a: number) => mesh.vertex(x, y, 0, 0, tint + a);
                mesh.quad(
                  p(left + x0, h * 0.07, alpha),
                  p(right + x0, h * 0.07, 0),
                  p(right, h * 0.93, 0),
                  p(left, h * 0.93, alpha),
                );
              }
              streak(0, w - x0, 96);
              for (let i = 1; i <= 3; i++)
                streak(w * 0.54 + i * h * 0.08, w * 0.54 + i * h * 0.08 + h * 0.052, 35);
              return mesh.build();
            },
          }),
          Box(
            {
              align: "center",
              justify: "center",
              width: () => 38 * unit(),
              height: () => 33 * unit(),
              color: () => (active() || pointed() ? "#07182a" : highlight()),
            },
            [
              plate(() => (active() ? lime : pointed() ? "#deefff" : "#bcdcff16")),
              Text(number, {
                fontSize: () => Math.max(15, 21 * unit()),
                fontWeight: "bold",
                italic: true,
              }),
            ],
          ),
          gun
            ? Column({ gap: 1, align: "center", grow: 1 }, [
                art,
                Row({ justify: "center", gap: () => 18 * unit() }, [name, amount]),
              ])
            : Row({ gap: () => 18 * unit() }, [
                art,
                Column({ align: "start", gap: 2 }, [name, amount]),
              ]),
        ],
      );
    }

    function nearbyItems() {
      return Row(
        {
          position: "absolute",
          bottom: () => area().safeArea.bottom + inset() * 0.55,
          height: 48,
          gap: 7,
          enter: fade,
          exit: fade,
        },
        [
          Text(
            () =>
              (touch() ? "" : pad() ? `[${padButton(prompts, 14)}] ` : "[F] ") +
              label("Pick up", "拾取"),
            {
              fontSize: 14,
              color: "#deecff",
              fontWeight: "bold",
            },
          ),
          ...supplies.map((item) =>
            Show(
              () => ground.some((g) => g.kind === item),
              () =>
                Row(
                  {
                    role: "button",
                    focusable: true,
                    label: () => itemName(item, prompts),
                    height: 48,
                    gap: 3,
                    paddingX: 4,
                    onPress: () => menu.pulse(takeAction[item]),
                    hoverStyle: { color: lime },
                    focusStyle: { color: lime },
                    pressStyle: { opacity: 0.58 },
                  },
                  [
                    Image({
                      src: icons[item],
                      width: () => (compact() ? 30 : 39),
                      height: () => (compact() ? 30 : 39),
                    }),
                    Text(() => "×" + ground.filter((g) => g.kind === item).length, {
                      fontSize: 14,
                      fontWeight: "bold",
                    }),
                  ],
                ),
            ),
          ),
        ],
      );
    }

    const actionName = () => {
      if (hero.weapon === "medic")
        return hero.health === 100 ? label("Full HP", "生命已满") : label("Heal", "治疗");
      if (hero.weapon === "plate")
        return hero.armor === 75 ? label("Full", "护甲已满") : label("Repair", "补甲");
      return label("Equip", "装备");
    };

    return FocusScope(
      {
        ...scope(keys),
        label: () => label("Backpack", "背包"),
        enter: fade,
        exit: fade,
        background: {
          kind: "radial",
          center: [0.52, 0.45],
          radius: [0.61, 0.86],
          stops: [
            { at: 0, color: "#406891c7" },
            { at: 0.42, color: "#132b46d6" },
            { at: 0.85, color: "#051226f2" },
            { at: 1, color: "#020d1df2" },
          ],
        },
      },
      () => [
        Box({
          position: "absolute",
          left: () => xCenter() - portraitSize() * 0.36,
          top: () => center() + portraitSize() * 0.293,
          width: () => portraitSize() * 0.72,
          height: () => portraitSize() * 0.12,
          background: {
            kind: "radial",
            stops: [
              { at: 0, color: "#010d18ce" },
              { at: 1, color: "#030d1800" },
            ],
          },
        }),
        Image({
          src: portrait,
          position: "absolute",
          left: () => xCenter() - portraitSize() / 2,
          top: () => center() - portraitSize() / 2,
          width: portraitSize,
          height: portraitSize,
          enter: reduced() ? false : { opacity: 0, scale: 0.96, transition: "fast" },
          hit: "ignoreAll",
        }),
        Row(
          { position: "absolute", left, top: () => area().safeArea.top + inset() * 0.76, gap: 12 },
          [
            Image({
              src: "summit.png",
              width: () => 35 * unit(),
              height: () => 35 * unit(),
              color: lime,
            }),
            Text(() => label("LOADOUT", "作战装备"), {
              fontSize: () => Math.round(36 * unit()),
              italic: true,
              fontWeight: "bold",
              letterSpacing: 1.4,
            }),
          ],
        ),
        Box(
          {
            position: "absolute",
            top: () => topRightClearance(area(), inset() * 0.76 - 6, inset() - 9).top,
            right: () => topRightClearance(area(), inset() * 0.76 - 6, inset() - 9).right,
          },
          back("Tab"),
        ),
        Show(
          () => outside() || takingFire(),
          () =>
            Row(
              {
                position: "absolute",
                top: () => area().safeArea.top + inset() * 0.76,
                gap: 7,
                enter: fade,
                exit: fade,
                color: () => (takingFire() ? "#ff947c" : "#f4baff"),
                textShadow: { color: "#011326", y: 2 },
              },
              [
                Image({
                  src: () => (takingFire() ? "target.png" : "bolt.png"),
                  width: 19,
                  height: 19,
                }),
                Text(
                  () =>
                    takingFire() && outside()
                      ? label("TAKING FIRE · IN STORM", "遭到攻击 · 圈外受伤")
                      : takingFire()
                        ? label("TAKING FIRE", "遭到攻击")
                        : label("IN STORM", "圈外受伤"),
                  { fontWeight: "bold", fontSize: 16, letterSpacing: 1.1 },
                ),
              ],
            ),
        ),
        Column(
          {
            position: "absolute",
            left: () => left() - 3,
            top,
            enter: reduced() ? false : { opacity: 0, x: -16, transition: "fast" },
          },
          guns.map(choice),
        ),
        Column(
          {
            position: "absolute",
            right: () => right() - 3,
            top,
            enter: reduced() ? false : { opacity: 0, x: 16, transition: "fast" },
          },
          supplies.map(choice),
        ),
        Box(
          { position: "absolute", left, bottom: () => area().safeArea.bottom + inset() * 0.55 + 4 },
          vitals(hero, compact, prompts),
        ),
        Row(
          {
            position: "absolute",
            right,
            bottom: () => area().safeArea.bottom + inset() * 0.55,
            gap: 10,
          },
          [
            Show(canDrop, () =>
              Row(
                {
                  role: "button",
                  label: () => label("Drop", "丢弃"),
                  focusable: true,
                  height: 48,
                  paddingX: 7,
                  onPress: () => menu.pulse("drop"),
                  hoverStyle: { color: lime },
                  focusStyle: { color: lime },
                  pressStyle: { opacity: 0.62 },
                  transition,
                },
                Text(
                  () =>
                    (touch() ? "" : pad() ? `[${padButton(prompts, 15)}] ` : "[X] ") +
                    label("Drop", "丢弃"),
                  {
                    fontSize: 14,
                    fontWeight: "bold",
                  },
                ),
              ),
            ),
            fieldAction(actionName, prompts, use, true, blocked),
          ],
        ),
        Show(() => ground.length > 0, nearbyItems),
        Show(
          () => match.pickup > 0 && match.elapsed - match.pickup < 76,
          () =>
            Text(() => feedback(match, prompts), {
              position: "absolute",
              bottom: () => area().safeArea.bottom + inset() * 0.55 + (ground.length ? 51 : 14),
              fontSize: 15,
              fontWeight: "bold",
              color: "#f6fcff",
              textShadow: { color: "#030f20", y: 1.5 },
              enter: fade,
              exit: fade,
            }),
        ),
      ],
    );
  }
  return [
    Show(() => menu.mode().kind === "bag", bag),
    Show(() => menu.mode().kind === "map", chart),
  ];
}
