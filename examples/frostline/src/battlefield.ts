import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { LiveInput } from "@takten/input";
import { detHypot } from "@takten/math";
import type { PlatformApi } from "@takten/platform";
import { MeshWriter, viewRefOf } from "@takten/render";
import { Transform3D } from "@takten/transform";
import {
  Box,
  Column,
  Drawing,
  FloatingNumberLayer,
  FloatingNumbers,
  Icon,
  Image,
  Offscreen,
  Row,
  Show,
  Switch,
  Text,
  computed,
  flash,
  on,
  onCleanup,
  poll,
  pop,
  signal,
  watch,
  type Color,
  type UiNode,
  useUi,
  type UiChild,
} from "@takten/ui";
import { Button, Cooldown, Joystick } from "@takten/ui-kit";
import { aimStick, fireBand, moveStick } from "./input";
import { clock, ice, lime, plate, topRightClearance, type Prompts } from "./menus";
import type { CombatMenus } from "./wheel";
import { capacityOf, feedback, icons, itemName, progressName } from "./equipment";
import { compass, radar, sights } from "./radar";
import {
  Hit,
  duration,
  guns,
  slots,
  weapons,
  isGun,
  type Equipment,
  type Item,
  type Fighter,
  type Match,
} from "./state";
import { exposed } from "./storm";

const lettering = {
  textOutline: { color: "#051425ce", width: 1.25 },
  textShadow: { color: "#031024ed", y: 1.75 },
} as const;

function reactTo(value: () => string | number | boolean, { reduced }: Prompts, scale = 1.16) {
  return (node: UiNode) =>
    watch(
      on(
        computed(value),
        () => {
          if (!reduced()) pop(node, { scale, duration: 0.21, bounce: 0.21 });
        },
        { defer: true },
      ),
    );
}
const dash = {
  strokes: [
    [3, 5, 10, 12, 3, 19],
    [12, 5, 19, 12, 12, 19],
  ],
  width: 3.4,
};
const reload = {
  strokes: [
    [20, 10, 17, 5, 12, 4, 7, 5, 4, 10, 4, 14, 7, 19, 12, 20, 17, 19, 20, 15],
    [14, 10, 20, 10, 20, 4],
  ],
  width: 2.6,
};
const pauseIcon = {
  strokes: [
    [8, 5, 8, 19],
    [16, 5, 16, 19],
  ],
  width: 4,
};

export function vitals(hero: Fighter, small: () => boolean, prompts: Prompts) {
  function meter(health: boolean) {
    const value = () => (health ? hero.health : hero.armor);
    const color = () => (health ? (hero.health < 31 ? "#ff8063" : lime) : ice);
    const fill = () => value() / (health ? 100 : 75);
    return Row({ gap: 6 }, [
      Image({
        src: health ? "cross.png" : "shield.png",
        width: 16,
        height: 16,
        color,
        ref: reactTo(value, prompts, 1.32),
      }),
      Text(() => String(value()), {
        width: 33,
        textWrap: "none",
        fontSize: 15,
        fontWeight: "bold",
        tabularNumbers: true,
        ref: reactTo(value, prompts),
      }),
      Box(
        {
          width: () => (small() ? 63 : 128),
          height: 8,
          radius: 3,
          background: "#0211239c",
          outlineWidth: 1,
          outlineColor: "#0415258f",
        },
        [
          Box({
            position: "absolute",
            inset: 0,
            radius: 3,
            background: health ? "#ff754f" : "#d4fbff",
            reveal: fill,
            transition: () =>
              prompts.reduced() ? "none" : { duration: 0.38, delay: 0.07, ease: "cubicOut" },
          }),
          Box({ position: "absolute", inset: 0, radius: 3, background: color, reveal: fill }),
        ],
      ),
    ]);
  }
  return Column({ gap: 2, hit: "ignoreAll" }, [meter(false), meter(true)]);
}

// Each notch represents one round. The spent notch kicks out, while the
// reload sweep follows the simulation even if a swap interrupts it.
function magazine(hero: Fighter, { reduced }: Prompts) {
  return Drawing({
    width: "100%",
    height: 9,
    color: "#ffffff",
    hit: "ignoreAll",
    draw(width, height) {
      const mesh = new MeshWriter();
      const count = hero[hero.weapon];
      const capacity = capacityOf(hero.weapon);
      const pitch = (width - 2) / capacity;
      const sweep = hero.busy ? (1 - hero.busy / duration(hero.weapon)) * capacity : 0;
      const kick = reduced() || hero.busy ? 0 : Math.min(1, hero.recoil);
      const fill = count <= capacity / 5 ? 0xff916bff : 0xf0f9ffff;
      for (let i = 0; i < capacity; i++) {
        const spent = i === count && kick > 0;
        const left = i * pitch + (i % 5 === 0 && capacity === 30 ? 0.8 : 0);
        const right = (i + 1) * pitch - (capacity === 30 ? 1 : 2.5);
        const y = spent ? 7 * (kick - 1) : 0;
        const color = spent ? 0xffbc47ff : i < sweep ? 0xc1ff42ff : i < count ? fill : 0x081b328c;
        const v = (x: number, dy: number) => mesh.vertex(x, y + dy, 0, 0, color);
        mesh.quad(v(left + 2, 0), v(right + 2, 0), v(right, height), v(left, height));
      }
      return mesh.build();
    },
  });
}

function armory(hero: Fighter, small: () => boolean, prompts: Prompts) {
  const { reduced } = prompts;
  const reloading = computed(() => hero.busy > 0);
  const count = () => hero[hero.weapon];
  const weapon = Image({
    src: () => icons[hero.weapon],
    width: () => (small() ? 62 : 84),
    height: () => (small() ? 29 : 34),
  });
  watch(
    on(
      computed(() => hero.weapon),
      () => {
        if (!reduced())
          weapon.animate({ x: [10, 0], opacity: [0.2, 1], rotate: [-0.19, 0] }, "fast");
      },
      { defer: true },
    ),
  );
  const rounds = Text(() => String(count()).padStart(2, "0"), {
    fontWeight: "bold",
    fontSize: () => (small() ? 26 : 35),
    lineHeight: 1,
    tabularNumbers: true,
    textWrap: "none",
    width: () => (small() ? 38 : 50),
    textAlign: "end",
    color: () => (count() <= capacityOf(hero.weapon) * 0.2 ? "#ff9871" : "#ffffff"),
  });
  watch(
    on(
      computed(count),
      (now, before) => {
        if (reduced() || before === undefined) return;
        if (now < before) {
          rounds.animate({ y: [-2.6, 0], scale: [1.11, 1] }, { duration: 0.096, ease: "quadOut" });
        } else {
          pop(rounds, { scale: 1.22, duration: 0.27 });
          flash(rounds, { color: lime, duration: 0.2 });
        }
      },
      { defer: true },
    ),
  );
  return Column({ width: () => (small() ? 132 : 168), gap: 4, hit: "ignoreAll" }, [
    Row({ align: "center", justify: "between" }, [
      Column({ align: "center" }, [
        weapon,
        Text(
          () => (reloading() ? progressName(hero.weapon, prompts) : itemName(hero.weapon, prompts)),
          {
            fontSize: 12,
            fontWeight: "bold",
            textWrap: "none",
            width: () => (small() ? 82 : 96),
            textAlign: "center",
            color: () => (reloading() ? lime : "#e0edf9"),
            ref: reactTo(reloading, prompts),
          },
        ),
      ]),
      Row({ align: "end", gap: 3 }, [
        rounds,
        Text(() => "/ " + capacityOf(hero.weapon), {
          fontWeight: "bold",
          fontSize: 12,
          marginBottom: 2,
          color: "#d1e2f2",
          width: 27,
          textWrap: "none",
        }),
      ]),
    ]),
    magazine(hero, prompts),
  ]);
}

function weaponBar(
  hero: Fighter,
  prompts: Prompts,
  menu: CombatMenus,
  items: readonly Equipment[],
) {
  const ui = useUi();
  const compact = items.length > 3;
  const width = () =>
    compact ? Math.min(82, ui.viewport().width * 0.082) : Math.min(116, ui.viewport().width * 0.12);
  const height = () =>
    compact ? Math.max(54, 42 / ui.viewport().scale) : Math.max(62, 46 / ui.viewport().scale);
  return Row(
    { gap: 2 },
    items.map((item, index) => {
      const gun = isGun(item);
      const selected = () => hero.weapon === item;
      const empty = () => hero[item] === 0;
      const low = () => (gun ? hero[item] <= weapons[item].magazine * 0.2 : empty());
      const color = () => (selected() ? lime : empty() ? "#8da3ba" : "#e0ecff");
      const rounds = Text(() => (gun ? String(hero[item]) : "×" + hero[item]), {
        fontSize: compact ? 14 : 16,
        fontWeight: "bold",
        tabularNumbers: true,
        textWrap: "none",
        width: 24,
        textAlign: "end",
        color: () => (low() ? "#ff9472" : color()),
      });
      watch(
        on(
          computed(() => hero[item]),
          () => {
            if (!prompts.reduced()) pop(rounds, { scale: 1.22, duration: 0.12 });
          },
          { defer: true },
        ),
      );
      return Box(
        {
          width,
          height,
          role: "button",
          focusable: false,
          hit: "block",
          label: itemName(item, prompts),
          align: "center",
          justify: "center",
          onPress: () => {
            if (!selected()) menu.pulse(item);
          },
          pressStyle: { scale: prompts.reduced() ? 1 : 0.95 },
          hoverStyle: { opacity: 1 },
          opacity: () => (selected() ? 1 : empty() ? 0.56 : 0.82),
          opacityMode: "cascade",
        },
        [
          plate(() => (selected() ? "#bdea403e" : "#06132894")),
          Image({
            src: icons[item],
            width: () => (gun ? width() * 0.84 : 26),
            height: gun ? (compact ? 26 : 36) : 26,
            ref: reactTo(selected, prompts, 1.08),
          }),
          Show(
            () => !prompts.touch() && !prompts.pad(),
            () =>
              Text(String(index + 1), {
                position: "absolute",
                top: 3,
                left: compact ? 10 : 14,
                fontSize: 11,
                fontWeight: "bold",
                color: () => (selected() ? lime : "#acc3d8"),
              }),
          ),
          Row({ align: "center", gap: 3 }, [
            rounds,
            ...(gun
              ? [
                  Text("/ " + weapons[item].magazine, {
                    fontSize: compact ? 11 : 12,
                    color: "#b8cbe0",
                    fontWeight: "bold",
                  }),
                ]
              : []),
          ]),
          Show(selected, () =>
            Icon({
              position: "absolute",
              top: -7,
              size: 14,
              name: { strokes: [[5, 7, 12, 14, 19, 7]], width: 4 },
              color: lime,
            }),
          ),
        ],
      );
    }),
  );
}

function touchButtons(
  hero: Fighter,
  prompts: Prompts,
  menu: CombatMenus,
  units: (px: number) => number,
) {
  const { label } = prompts;
  const ui = useUi();
  const diameter = () => units(48);
  // Offsets are measured from the safe corner to the centre of each target.
  function at(right: number, bottom: number, child: UiChild) {
    return Box(
      {
        position: "absolute",
        right: () => ui.viewport().safeArea.right + units(right - 24),
        bottom: () => ui.viewport().safeArea.bottom + units(bottom - 24),
      },
      child,
    );
  }
  function action(key: string, name: string, symbol: typeof dash, body?: UiChild) {
    return Button(
      {
        action: key,
        label: name,
        width: diameter,
        height: diameter,
        radius: "full",
        size: "sm",
        paddingX: 0,
        background: "#08193358",
        outlineWidth: 1.25,
        outlineColor: "#cceaff5a",
        pressStyle: { background: "#5b7c9e85", scale: prompts.reduced() ? 1 : 0.94 },
      },
      [Icon({ name: symbol, size: 24, color: key === "dash" ? lime : "#f8fbff" }), body],
    );
  }
  function supply(side: "left" | "right", item: () => Item) {
    const selected = () => hero.weapon === item();
    return Box(
      {
        position: "absolute",
        [side]: () => ui.viewport().safeArea[side] + units(122),
        bottom: () => ui.viewport().safeArea.bottom + units(72),
        width: diameter,
        height: diameter,
        radius: "full",
        align: "center",
        justify: "center",
        hit: "block",
        role: "button",
        label: () => itemName(item(), prompts),
        background: () => (selected() ? "#88ac2b59" : "#08193379"),
        outlineWidth: 1.25,
        outlineColor: () => (selected() ? lime : "#cceaff65"),
        ...menu.touch(item),
      },
      [
        Image({
          src: () => icons[item()],
          width: 38,
          height: 38,
          opacity: () => (hero[item()] ? 1 : 0.42),
        }),
        Text(() => String(hero[item()]), {
          position: "absolute",
          right: 2,
          bottom: 0,
          fontSize: 16,
          fontWeight: "bold",
          color: () => (selected() ? lime : "#ffffff"),
        }),
        Icon({
          name: { strokes: [[6, 15, 12, 9, 18, 15]], width: 3 },
          size: 16,
          position: "absolute",
          top: -7,
        }),
      ],
    );
  }
  const medicine = (): Item => {
    if (hero.weapon === "plate" || hero.weapon === "medic") return hero.weapon;
    return hero.plate && (!hero.medic || (hero.health === 100 && hero.armor < 75))
      ? "plate"
      : "medic";
  };
  return [
    supply("left", medicine),
    supply("right", () => "grenade"),
    at(
      103,
      158,
      Switch(
        () => (isGun(hero.weapon) ? "gun" : hero.weapon === "grenade" ? "grenade" : "supply"),
        {
          gun: () => action("reload", label("Reload", "换弹"), reload),
          grenade: () =>
            action("use", label("Throw", "投掷"), {
              strokes: [
                [3, 19, 5, 11, 8, 7, 12, 5, 16, 6, 20, 10],
                [20, 5, 20, 10, 15, 10],
              ],
              width: 2.5,
            }),
          supply: () =>
            action("use", label("Use supply", "使用物资"), {
              strokes: [
                [4, 12, 20, 12],
                [12, 4, 12, 20],
              ],
              width: 3.2,
            }),
        },
      ),
    ),
    at(
      39,
      170,
      action(
        "dash",
        label("Slide", "滑步"),
        dash,
        Cooldown({ left: () => hero.dashWait / 112, radius: 48 }),
      ),
    ),
  ];
}

function slideStatus(hero: Fighter, prompts: Prompts) {
  const { pad, label } = prompts;
  const waiting = computed(() => hero.dashWait > 0);
  return Row({ gap: 6, height: 26, hit: "ignoreAll", ref: reactTo(waiting, prompts, 1.1) }, [
    Box({ width: 19, height: 19, radius: 10 }, [
      Icon({ name: dash, size: 19, color: () => (waiting() ? "#8194a7" : lime) }),
      Cooldown({ left: () => hero.dashWait / 112, radius: 10 }),
    ]),
    Text(() => (pad() ? "A" : "Shift"), { fontSize: 13, fontWeight: "bold" }),
    Text(label("Slide", "滑步"), { fontSize: 13, color: "#c5daec" }),
  ]);
}

function notice(match: Match, prompts: Prompts) {
  const { label } = prompts;
  const kill = computed(() => match.lastKill > 0 && match.elapsed - match.lastKill < 95);
  const loot = computed(() => match.pickup > 0 && match.elapsed - match.pickup < 80);
  const badge = (
    icon: () => "target.png" | "shield.png" | "cross.png",
    color: () => Color,
    borderColor: () => Color,
    text: () => string,
  ) =>
    Row(
      {
        ...lettering,
        paddingX: 10,
        paddingY: 5,
        gap: 6,
        radius: 4,
        background: "#061426a8",
        borderWidth: 1,
        borderColor,
        hit: "ignoreAll",
        enter: prompts.reduced() ? false : { opacity: 0, y: 7, scale: 0.91, transition: "fast" },
        exit: prompts.reduced() ? false : { opacity: 0, y: -8, transition: "fast" },
      },
      [
        Image({ src: icon, width: 15, height: 15, color }),
        Text(text, { fontWeight: "bold", fontSize: 14 }),
      ],
    );
  return Column({ gap: 4, align: "center", hit: "ignoreAll" }, [
    Show(kill, () =>
      badge(
        () => "target.png",
        () => lime,
        () => "#d4fa3866",
        () => label("Eliminated", "淘汰对手"),
      ),
    ),
    Show(loot, () =>
      badge(
        () => (match.item === "plate" ? "shield.png" : "cross.png"),
        () => (match.item === "plate" ? ice : lime),
        () => (match.item === "plate" ? "#63e6ff66" : "#d4fa3866"),
        () => feedback(match, prompts),
      ),
    ),
  ]);
}

export function battlefield(
  app: App,
  player: EntityId,
  match: Match,
  hero: Fighter,
  prompts: Prompts,
  menu: CombatMenus,
  platform: PlatformApi,
) {
  const ui = useUi();
  const { label, touch } = prompts;
  const tight = () => ui.viewport().height < 540;
  const edge = () => (tight() ? 12 : 22);
  const inset = (side: "top" | "bottom" | "left" | "right") => () =>
    ui.viewport().safeArea[side] + edge();
  const topRight = computed(() => topRightClearance(ui.viewport(), edge(), edge()));
  const size = () => (tight() ? 86 : 130);
  const outside = poll(() =>
    exposed(match, {
      x: app.world.getField(player, Transform3D, "x"),
      z: app.world.getField(player, Transform3D, "z"),
    }),
  );
  const closing = () => match.ring === "closing";
  const time = computed(() => clock(Math.ceil(match.countdown / 60)));
  const warning = () => (outside() ? "#f5b5ff" : closing() ? "#ffcf77" : "#e5f5ff");
  const hits = new FloatingNumbers<"normal" | "broken" | "killed">({
    looks: {
      normal: {
        color: "#ffffff",
        fontSize: 21,
        duration: 0.55,
        pop: 1.24,
        rise: prompts.reduced() ? 0 : 28,
        priority: 1,
      },
      broken: {
        color: "#63efff",
        fontSize: 22,
        duration: 0.55,
        pop: 1.28,
        rise: prompts.reduced() ? 0 : 30,
        priority: 2,
      },
      killed: {
        color: "#ff7858",
        fontSize: 24,
        duration: 0.65,
        pop: 1.35,
        rise: prompts.reduced() ? 0 : 34,
        priority: 3,
      },
    },
    max: 16,
    merge: 0.3,
  });
  onCleanup(
    app.onceEvent(
      Hit,
      (ev) => ev.victim,
      (ev, step, nth) => {
        if (menu.mode().kind !== "play") return;
        const view = ui.services.mainView();
        if (view.kind !== "3d") return;
        hits.push3D({
          space: "3d",
          at: { x: ev.x, y: 1.7, z: ev.z },
          value: ev.damage,
          look: ev.kind,
          target: { world: "game", entity: ev.victim },
          view: viewRefOf(view, { game: app.world, presentation: app.presentation }),
          occurrence: `${step}:${ev.victim}:${nth}`,
        });
      },
    ),
  );
  const safeMeters = signal("");
  let safeArrowNode: UiNode | undefined;
  let lastSafeAngle = Number.NaN;
  return Box(
    {
      position: "absolute",
      inset: 0,
      ...lettering,
      opacity: () => {
        const { kind } = menu.mode();
        return kind === "play" || kind === "holding" || kind === "wheel" ? 1 : 0;
      },
      opacityMode: "cascade",
      transition: prompts.reduced() ? "none" : "fast",
      exit: prompts.reduced() ? false : { opacity: 0, transition: "fast" },
      enter: prompts.reduced() ? false : { opacity: 0, transition: "fast" },
      overflow: "hidden",
    },
    [
      Show(
        () => menu.mode().kind === "play",
        () => sights(app, player, hero, match, prompts, platform),
      ),
      FloatingNumberLayer(hits, { view: () => ui.services.mainView() }),
      Offscreen(
        {
          space: "3d",
          hit: "ignoreAll",
          label: "Safe zone direction",
          inset: 34,
          at: () =>
            match.nextRadius > 0 ? { x: match.nextX, y: 1.06, z: match.nextZ } : undefined,
          view: () => {
            const view = ui.services.mainView();
            return view.kind === "3d" ? view : undefined;
          },
          visible: () => {
            if (menu.mode().kind !== "play" || match.ring !== "closing" || match.nextRadius <= 0) {
              return false;
            }
            const px = app.world.getField(player, Transform3D, "x");
            const pz = app.world.getField(player, Transform3D, "z");
            return detHypot(match.nextX - px, match.nextZ - pz) > match.nextRadius + 1;
          },
          onDirection: (angle, distance) => {
            if (safeArrowNode && !(Math.abs(angle - lastSafeAngle) < 1e-3)) {
              lastSafeAngle = angle;
              safeArrowNode.animate({ rotate: angle }, "none");
            }
            const text = `${Math.max(1, Math.round(distance))}m`;
            if (safeMeters.peek() !== text) safeMeters.set(text);
          },
        },
        () =>
          Column({ align: "center", gap: 2, hit: "ignoreAll" }, [
            Icon({
              name: "direction",
              size: 18,
              color: "#b3fffe",
              ref: (node) => {
                safeArrowNode = node;
              },
            }),
            Text(safeMeters, {
              width: 44,
              textAlign: "center",
              textWrap: "none",
              fontSize: 11,
              fontWeight: "bold",
              tabularNumbers: true,
              color: "#b3fffe",
            }),
          ]),
      ),
      compass(match),
      Show(
        () => !touch() && !tight(),
        () =>
          Box(
            {
              position: "absolute",
              left: inset("left"),
              bottom: () => ui.viewport().safeArea.bottom + edge() + 48,
            },
            slideStatus(hero, prompts),
          ),
      ),
      Column(
        {
          position: "absolute",
          top: inset("top"),
          left: inset("left"),
          right: inset("right"),
          bottom: inset("bottom"),
          justify: "between",
        },
        [
          Row(
            {
              align: "start",
              justify: "between",
              enter: prompts.reduced() ? false : { y: -10, opacity: 0, transition: "normal" },
            },
            [
              Box(
                {
                  direction: "row",
                  align: "start",
                  gap: () => (tight() ? 5 : 11),
                },
                [
                  Box(
                    {
                      role: "button",
                      hit: "block",
                      label: label("Tactical map", "战术地图"),
                      focusable: false,
                      onPress: () => menu.toggle("map"),
                      hoverStyle: { opacity: 0.88 },
                    },
                    radar(app, player, match, hero, size),
                  ),
                  Column({ gap: 3, align: "start", hit: "ignoreAll" }, [
                    Row({ height: 30, paddingX: 4, gap: 6 }, [
                      Image({ src: "helmet.png", width: 22, height: 22, color: "#edf6ff" }),
                      Text(() => String(match.alive), {
                        ref: reactTo(() => match.alive, prompts, 1.09),
                        fontSize: 20,
                        fontWeight: "bold",
                        tabularNumbers: true,
                        textWrap: "none",
                        width: 27,
                      }),
                      Show(
                        () => !tight(),
                        () =>
                          Text(label("Alive", "存活"), {
                            fontSize: 13,
                            color: "#c8d8ec",
                            marginRight: 8,
                          }),
                      ),
                      Image({ src: "target.png", width: 20, height: 20, color: lime }),
                      Text(() => String(hero.kills), {
                        ref: reactTo(() => hero.kills, prompts, 1.32),
                        fontSize: 20,
                        fontWeight: "bold",
                        tabularNumbers: true,
                        textWrap: "none",
                        width: 30,
                      }),
                      Show(
                        () => !tight(),
                        () =>
                          Text(() => label(hero.kills === 1 ? "Kill" : "Kills", "淘汰"), {
                            fontSize: 13,
                            color: "#c8d8ec",
                          }),
                      ),
                    ]),
                    Row(
                      {
                        height: 25,
                        paddingX: 4,
                        gap: 6,
                        ref: reactTo(() => (outside() ? "outside" : match.ring), prompts),
                      },
                      [
                        Image({ src: "bolt.png", width: 16, height: 16, color: warning }),
                        Text(
                          () =>
                            outside()
                              ? label("In storm", "圈外受伤")
                              : closing()
                                ? label("Closing", "正在缩圈")
                                : label("Storm in", "距缩圈"),
                          {
                            fontSize: 13,
                            fontWeight: "bold",
                            color: warning,
                          },
                        ),
                        Text(time, {
                          fontSize: 15,
                          fontWeight: "bold",
                          tabularNumbers: true,
                          textWrap: "none",
                          width: 44,
                        }),
                      ],
                    ),
                  ]),
                ],
              ),
            ],
          ),
          Row(
            {
              justify: "between",
              opacity: () => (menu.mode().kind === "wheel" ? 0 : 1),
              opacityMode: "cascade",
              align: "end",
              enter: prompts.reduced() ? false : { y: 13, opacity: 0, transition: "normal" },
            },
            [
              vitals(hero, tight, prompts),
              Show(
                touch,
                () => weaponBar(hero, prompts, menu, guns),
                () => weaponBar(hero, prompts, menu, slots),
              ),
              Show(
                touch,
                () =>
                  Column({ width: 124, gap: 3, align: "end", hit: "ignoreAll" }, [
                    Text(
                      () =>
                        hero.busy
                          ? progressName(hero.weapon, prompts)
                          : itemName(hero.weapon, prompts),
                      {
                        fontSize: 13,
                        fontWeight: "bold",
                        textWrap: "none",
                        color: () => (hero.busy ? lime : "#e0edf9"),
                      },
                    ),
                    magazine(hero, prompts),
                  ]),
                () => armory(hero, tight, prompts),
              ),
            ],
          ),
        ],
      ),
      Box(
        {
          position: "absolute",
          top: () => topRight().top,
          right: () => topRight().right,
          direction: "row",
          gap: 8,
          align: "end",
          enter: prompts.reduced() ? false : { y: -10, opacity: 0, transition: "normal" },
        },
        [
          Box(
            {
              width: 46,
              height: 46,
              justify: "center",
              align: "center",
              role: "button",
              focusable: false,
              label: label("Backpack", "背包"),
              onPress: () => menu.toggle("bag"),
              hoverStyle: { color: lime },
              pressStyle: { scale: prompts.reduced() ? 1 : 0.94 },
            },
            [
              Icon({
                name: "pack",
                size: 23,
              }),
            ],
          ),
          Box(
            {
              width: 46,
              height: 46,
              align: "center",
              justify: "center",
              focusable: false,
              onPress: menu.pause,
              role: "button",
              label: label("Pause", "暂停"),
              hoverStyle: { color: lime },
              pressStyle: { scale: prompts.reduced() ? 1 : 0.94 },
            },
            Icon({ name: pauseIcon, size: 22 }),
          ),
        ],
      ),
      Box(
        {
          position: "absolute",
          left: 0,
          right: 0,
          align: "center",
          bottom: () => ui.viewport().height * 0.24,
          hit: "ignoreAll",
        },
        Show(
          () => menu.mode().kind === "play" && hero.weapon === "grenade" && !hero.busy,
          () =>
            Text(
              () =>
                touch()
                  ? label("Release to throw · Center to cancel", "松开投掷 · 回中取消")
                  : prompts.pad()
                    ? label("RT  Throw", "RT  投掷")
                    : label("Click or Space to throw", "单击或按空格投掷"),
              { ...lettering, color: "#ffffff", fontWeight: "bold", fontSize: 14 },
            ),
          () => notice(match, prompts),
        ),
      ),
      Show(touch, () => {
        const input = app.get(LiveInput);
        const aiming = poll(() => input.joystick(aimStick).active);
        const units = (px: number) => px / Math.min(1, ui.viewport().scale);
        function rest(side: "left" | "right") {
          const moving = side === "left";
          const stick = moving ? moveStick : aimStick;
          const active = moving ? poll(() => input.joystick(moveStick).active) : aiming;
          const radius = stick.radius;
          return Box(
            {
              position: "absolute",
              [side]: () => ui.viewport().safeArea[side] + units(68 - radius),
              bottom: () => ui.viewport().safeArea.bottom + units(82 - radius),
              width: () => units(radius * 2),
              height: () => units(radius * 2),
              radius: "full",
              align: "center",
              justify: "center",
              hit: "ignoreAll",
              opacity: () => (active() ? 0 : 1),
              opacityMode: "cascade",
              background: "#0715284d",
              borderWidth: () => (moving || !isGun(hero.weapon) ? 0 : units(fireBand)),
              borderColor: "#e1f3ff25",
              outlineWidth: 1.5,
              outlineColor: "#d4ecff80",
            },
            Icon({
              name: moving
                ? {
                    width: 1.7,
                    strokes: [
                      [9, 5, 12, 2, 15, 5],
                      [9, 19, 12, 22, 15, 19],
                      [5, 9, 2, 12, 5, 15],
                      [19, 9, 22, 12, 19, 15],
                    ],
                  }
                : "aim",
              size: moving ? 46 : 36,
              color: "#effaffbf",
            }),
          );
        }
        const firing = () => hero.trigger === "touchFire";
        return [
          rest("left"),
          rest("right"),
          Joystick({ input, stick: moveStick }),
          Joystick({
            input,
            stick: aimStick,
            baseStyle: {
              background: "#07142721",
              borderWidth: () => (isGun(hero.weapon) ? fireBand / ui.viewport().scale : 1.5),
              borderColor: () => (firing() ? "#c1ff4270" : "#e7f5ff38"),
              outlineWidth: 2,
              outlineColor: () => (firing() ? lime : "#e7f5ffcc"),
            },
            knobStyle: {
              background: () => (hero.weapon === "grenade" ? "#ffffff30" : "#f6faff98"),
              borderWidth: 1.5,
              borderColor: () => (firing() ? lime : "#f8fcffa9"),
            },
          }),
          Row(
            {
              position: "absolute",
              left: inset("left"),
              top: () => ui.viewport().safeArea.top + edge() + size() + 6,
              gap: 4,
            },
            (["turnLeft", "turnRight"] as const).map((action, i) =>
              Button(
                {
                  action,
                  width: () => units(44),
                  height: () => units(44),
                  paddingX: 0,
                  radius: 22,
                  label: i ? label("Turn right", "视角右转") : label("Turn left", "视角左转"),
                  background: "#091f386e",
                },
                Icon({
                  name: {
                    strokes: i ? [[8, 4, 16, 12, 8, 20]] : [[16, 4, 8, 12, 16, 20]],
                    width: 2.5,
                  },
                  size: 20,
                }),
              ),
            ),
          ),
          Box(
            {
              position: "absolute",
              inset: 0,
              opacity: () => (menu.mode().kind === "wheel" ? 0 : aiming() ? 0.22 : 1),
              opacityMode: "cascade",
            },
            touchButtons(hero, prompts, menu, units),
          ),
        ];
      }),
    ],
  );
}
