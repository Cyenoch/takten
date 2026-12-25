import { audio, sites } from "@project/tables";
import { Assets } from "@takten/assets";
import { AudioMixer } from "@takten/audio";
import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { readInput, LiveInput } from "@takten/input";
import { detCos, detSin } from "@takten/math";
import type { PlatformApi } from "@takten/platform";
import { Render } from "@takten/render";
import type { SceneContext } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import {
  Box,
  Column,
  Icon,
  Image,
  Row,
  Show,
  Text,
  UiApi,
  Vector,
  poll,
  signal,
  type UiChild,
} from "@takten/ui";
import { Button } from "@takten/ui-kit";
import { controls } from "../input";
import { mix } from "../mix";
import type { RoyaleCameraRig } from "./cameraBlends";
import { Aim, Intent, Motion, OperatorView, buttons } from "./control";
import { Inventory } from "./items";
import { Deployment, Source } from "./layout";
import { legendById, selectLegend, selectedLegend, setSelectionStage } from "./legends";
import { lootContext } from "./loot";
import { Life, Match, Member, RecoveryRight, Squad, modes } from "./match";
import { encodeOperation, orderLayout, orders, type Order } from "./orders";
import { nearby } from "./play";
import { getMouseSensitivity, setMouseSensitivity } from "./player";
import {
  MAP_BASIN_TEXTURE,
  WORDMARK_TEXTURE,
  chamferFramePath,
  championGold,
  chooseQuickHeal,
  createPanelController,
  createRoyaleHud,
  diamondBadgePath,
  edgeBevel,
  edgeBevelStrong,
  headerStrip,
  ice,
  resolveChampionIntro,
  retainRoyaleUiTextures,
  royaleChampionIntro,
  royaleLegendSelect,
  safeBounds,
  scrimBottom,
  slantedPlatePath,
  textMuted,
  textPrimary,
  type LocalTacticalPing,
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

type LobbyTab = "play" | "legends" | "controls";
type WeaponSlot = "primary" | "secondary" | "holstered";
type MatchMode = (typeof modes)[number];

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

  context.onCleanup(retainRoyaleUiTextures(app.get(Assets)));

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

  const pendingQueue: Partial<Order>[] = [];
  let pendingMeta: Partial<Order> = {};
  const toggle = signal(false);
  const lobbyTab = signal<LobbyTab>("play");
  const activeMode = signal<MatchMode>("solo");
  const deploySelectOpen = signal(false);
  const deployCountdownSteps = signal(0);
  const localPing = signal<LocalTacticalPing | undefined>(undefined);
  const mouseSens = signal(Math.round(getMouseSensitivity() * 10) / 10);
  const stepSensitivity = (delta: number) => {
    const next = Math.max(
      0.3,
      Math.min(2.5, Math.round((getMouseSensitivity() + delta) * 10) / 10),
    );
    setMouseSensitivity(next);
    mouseSens.set(Math.round(getMouseSensitivity() * 10) / 10);
  };
  const optimisticSlot = signal<
    { readonly slot: WeaponSlot; readonly untilStep: number } | undefined
  >(undefined);
  let lastIntroMatch = -1;

  const paused = () => panels.panel() === "pause";

  const playUiCue = (id: "ui-lock" | "champion-intro") => {
    const mixer = app.tryGet(AudioMixer);
    if (!mixer) return;
    const file = tables.tryGet(audio, id)?.files[0];
    if (!file) return;
    mixer.play(app.get(Assets).byPath("sound", file), {
      bus: mix.feedback,
      volume: id === "champion-intro" ? 0.55 : 0.45,
      priority: 3,
    });
  };

  const markOptimisticSlot = (slot: WeaponSlot) => {
    optimisticSlot.set({ slot, untilStep: clock() + 14 });
  };

  const submit = (order: Partial<Order>) => {
    if (order.menu === "again") acknowledge("replay");
    if (order.request === "draw" || order.request === "swap") acknowledge("swap");
    if (order.request === "fit" || order.request === "remove") acknowledge("attachment");
    if (order.request && order.request !== "none") {
      pendingQueue.push(order);
    } else {
      pendingMeta = { ...pendingMeta, ...order };
    }
  };

  context.onCleanup(() => setSelectionStage("lobby"));
  let lockHoldSteps = 0;
  let lockTarget: "play" | "deploy" | undefined;

  const syncSelectionStage = () => {
    if (!lobby()) {
      setSelectionStage("lobby");
      return;
    }
    if (lockHoldSteps > 0) {
      setSelectionStage("locked");
      return;
    }
    setSelectionStage(
      deploySelectOpen.peek() || lobbyTab.peek() === "legends" ? "selecting" : "lobby",
    );
  };

  const launchMode = (mode: MatchMode) => {
    lockHoldSteps = 0;
    lockTarget = undefined;
    activeMode.set(mode);
    deploySelectOpen.set(false);
    setSelectionStage("lobby");
    submit({ menu: mode });
  };

  const menu = () => world.getField(match, Match, "phase") === "selecting";
  const lobby = () => menu() || world.getField(match, Match, "phase") === "loading";

  function modeTitle(mode: MatchMode): string {
    switch (mode) {
      case "solo":
        return label("Solo", "单排");
      case "duos":
        return label("Duos", "双排");
      case "duos_no_fill":
        return label("No-Fill", "单人双排");
    }
  }

  function sensitivityStepperRow(compactWidth: boolean): UiChild {
    return Row(
      {
        width: "100%",
        paddingX: 12,
        paddingY: 6,
        justify: "between",
        align: "center",
        gap: 10,
        background: "#ffffff10",
      },
      [
        Text(() => label("MOUSE SENSITIVITY", "鼠标灵敏度"), {
          fontSize: compactWidth ? 10 : 11,
          fontWeight: "bold",
          letterSpacing: 1.0,
          color: textPrimary,
          textWrap: "none",
        }),
        Row({ gap: 6, align: "center" }, [
          Box(
            {
              role: "button",
              focusable: true,
              label: () => label("Decrease Sensitivity", "降低灵敏度"),
              width: 28,
              height: 24,
              align: "center",
              justify: "center",
              hoverStyle: { scale: 1.06 },
              pressStyle: { scale: 0.94 },
              onPress: () => stepSensitivity(-0.1),
            },
            [
              Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: 0xd9121a24,
                shape: { kind: "path", d: chamferFramePath(28, 24, 4) },
                source: "sens-minus-fill",
              }),
              Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: edgeBevel,
                strokeWidth: 1,
                shape: { kind: "path", d: chamferFramePath(28, 24, 4) },
                source: "sens-minus-bevel",
              }),
              Text("-", { fontSize: 13, fontWeight: "bold", color: textPrimary }),
            ],
          ),
          Text(() => `${mouseSens().toFixed(1)}×`, {
            width: 44,
            fontSize: 12,
            fontWeight: "bold",
            tabularNumbers: true,
            textAlign: "center",
            color: championGold,
            textWrap: "none",
          }),
          Box(
            {
              role: "button",
              focusable: true,
              label: () => label("Increase Sensitivity", "提高灵敏度"),
              width: 28,
              height: 24,
              align: "center",
              justify: "center",
              hoverStyle: { scale: 1.06 },
              pressStyle: { scale: 0.94 },
              onPress: () => stepSensitivity(0.1),
            },
            [
              Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: 0xd9121a24,
                shape: { kind: "path", d: chamferFramePath(28, 24, 4) },
                source: "sens-plus-fill",
              }),
              Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: edgeBevel,
                strokeWidth: 1,
                shape: { kind: "path", d: chamferFramePath(28, 24, 4) },
                source: "sens-plus-bevel",
              }),
              Text("+", { fontSize: 13, fontWeight: "bold", color: textPrimary }),
            ],
          ),
        ]),
      ],
    );
  }

  function controlStripeRow(key: string, desc: string, index: number): UiChild {
    return Row(
      {
        width: "100%",
        height: 30,
        paddingX: 10,
        justify: "between",
        align: "center",
        gap: 8,
        background: index % 2 === 0 ? "#ffffff12" : "#ffffff06",
      },
      [
        Text(key, {
          fontSize: 10,
          fontWeight: "bold",
          color: championGold,
          letterSpacing: 0.7,
          textWrap: "none",
        }),
        Text(desc, {
          fontSize: 11,
          color: textPrimary,
          textAlign: "end",
          textWrap: "none",
        }),
      ],
    );
  }

  const unmount = app.get(UiApi).mount(
    () => {
      const selecting = poll(lobby);
      const ui = app.get(UiApi);
      const bounds = () => safeBounds(ui.viewport(), 16);
      const compact = () => ui.viewport().width < 980 || ui.viewport().height < 640;

      return [
        Show(selecting, () =>
          Box(
            {
              position: "absolute",
              inset: 0,
            },
            [
              // Subtle top header gradient wash (center 70%+ sunlit 3D Hero Stage stays 100% open!)
              Box({
                position: "absolute",
                left: 0,
                right: 0,
                top: 0,
                height: 64,
                background: headerStrip,
                hit: "ignoreAll",
              }),

              // PLAY tab (Ref: apex-legends-main-menu.jpg)
              Show(
                () => !deploySelectOpen() && lobbyTab() === "play",
                () => {
                  const legend = () => legendById(selectedLegend());
                  return [
                    // Subtle bottom vignette for crisp edge contrast
                    Box({
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: 0,
                      height: 150,
                      background: scrimBottom,
                      hit: "ignoreAll",
                    }),

                    // Sleek Floating Hero Nameplate above center-stage 3D Legend (ZERO Bootstrap profile box!)
                    Column(
                      {
                        position: "absolute",
                        left: 0,
                        right: 0,
                        top: () => bounds().top + (compact() ? 58 : 74),
                        align: "center",
                        gap: 2,
                        hit: "ignoreAll",
                      },
                      [
                        Row({ gap: 8, align: "center" }, [
                          Box(
                            {
                              width: 22,
                              height: 22,
                              align: "center",
                              justify: "center",
                            },
                            [
                              Vector({
                                position: "absolute",
                                left: 0,
                                top: 0,
                                width: 0,
                                height: 0,
                                color: 0xe60c1118,
                                shape: { kind: "path", d: diamondBadgePath(22) },
                                source: "lobby-hero-diamond",
                              }),
                              Vector({
                                position: "absolute",
                                left: 0,
                                top: 0,
                                width: 0,
                                height: 0,
                                color: () => legend().accentNumber,
                                strokeWidth: 1.4,
                                shape: { kind: "path", d: diamondBadgePath(22) },
                                source: "lobby-hero-diamond-stroke",
                              }),
                              Text(
                                () =>
                                  label(legend().roleEn.slice(0, 1), legend().roleCn.slice(0, 1)),
                                {
                                  fontSize: 10,
                                  fontWeight: "bold",
                                  color: textPrimary,
                                },
                              ),
                            ],
                          ),
                          Text(
                            () => label(legend().name, `${legend().cnName} · ${legend().name}`),
                            {
                              fontSize: compact() ? 18 : 22,
                              fontWeight: "bold",
                              italic: true,
                              letterSpacing: 1.8,
                              color: textPrimary,
                              textShadow: { color: "#000000c8", y: 2 },
                              textWrap: "none",
                            },
                          ),
                        ]),
                        Text(
                          () =>
                            `${label(legend().roleEn, legend().roleCn)} · ${label(legend().callsign, legend().cnCallsign)}`,
                          {
                            fontSize: 10,
                            fontWeight: "bold",
                            letterSpacing: 1.2,
                            color: () => legend().accent,
                            textShadow: { color: "#000000bb", y: 1 },
                            textWrap: "none",
                          },
                        ),
                      ],
                    ),

                    // Bottom-Left Apex Deploy Stack: Mode Stack + Hydro Basin Map Card + READY CTA
                    Column(
                      {
                        position: "absolute",
                        left: () => bounds().left + (compact() ? 4 : 16),
                        bottom: () => bounds().bottom + (compact() ? 4 : 12),
                        gap: 6,
                        align: "start",
                        enter: {
                          x: -24,
                          opacity: 0,
                          transition: { duration: 0.18, ease: "cubicOut" },
                        },
                      },
                      [
                        // Chamfered Mode Stack Plates (SOLO / DUOS / NO-FILL)
                        Column(
                          { gap: 3, align: "start" },
                          modes.map((mode) => {
                            const name = modeTitle(mode);
                            const chosen = () => activeMode() === mode;
                            const plateW = 256;
                            const plateH = 34;
                            return Box(
                              {
                                role: "button",
                                focusable: true,
                                label: name,
                                width: plateW,
                                height: plateH,
                                paddingX: 14,
                                justify: "center",
                                hoverStyle: { scale: 1.02 },
                                pressStyle: { scale: 0.98 },
                                transition: { duration: 0.12, ease: "cubicOut" },
                                focusStyle: { outlineWidth: 2, outlineColor: "#ffffff" },
                                onPress: () => launchMode(mode),
                              },
                              [
                                Vector({
                                  position: "absolute",
                                  left: 0,
                                  top: 0,
                                  width: 0,
                                  height: 0,
                                  color: () => (chosen() ? 0xd9251210 : 0xcc0a0e15),
                                  shape: { kind: "path", d: chamferFramePath(plateW, plateH, 6) },
                                  source: `lobby-mode-fill-${mode}`,
                                }),
                                Vector({
                                  position: "absolute",
                                  left: 0,
                                  top: 0,
                                  width: 0,
                                  height: 0,
                                  color: () => (chosen() ? 0xffe8442a : edgeBevel),
                                  strokeWidth: () => (chosen() ? 1.4 : 1),
                                  shape: { kind: "path", d: chamferFramePath(plateW, plateH, 6) },
                                  source: `lobby-mode-bevel-${mode}`,
                                }),
                                Row({ width: "100%", justify: "between", align: "center" }, [
                                  Text(name.toUpperCase(), {
                                    fontSize: 12,
                                    fontWeight: "bold",
                                    italic: true,
                                    letterSpacing: 1.2,
                                    color: () => (chosen() ? "#ffffff" : textPrimary),
                                    textWrap: "none",
                                  }),
                                  Text(
                                    mode === "solo"
                                      ? label("1P", "单人")
                                      : mode === "duos"
                                        ? label("2P SQUAD", "双人")
                                        : label("1V2", "孤狼"),
                                    {
                                      fontSize: 10,
                                      fontWeight: "bold",
                                      color: () => (chosen() ? championGold : textMuted),
                                      textWrap: "none",
                                    },
                                  ),
                                ]),
                              ],
                            );
                          }),
                        ),

                        // Hydro Basin Map Card (featuring ui-map-basin.png thumbnail inside chamfered plate)
                        Box(
                          {
                            width: 256,
                            height: 76,
                            overflow: "hidden",
                          },
                          [
                            Image({
                              src: MAP_BASIN_TEXTURE,
                              position: "absolute",
                              inset: 1,
                              width: 254,
                              height: 74,
                              fit: "cover",
                            }),
                            Box({
                              position: "absolute",
                              inset: 0,
                              background: "#070b1099",
                              hit: "ignoreAll",
                            }),
                            Vector({
                              position: "absolute",
                              left: 0,
                              top: 0,
                              width: 0,
                              height: 0,
                              color: edgeBevelStrong,
                              strokeWidth: 1.2,
                              shape: { kind: "path", d: chamferFramePath(256, 76, 8) },
                              source: "lobby-map-card-bevel",
                            }),
                            Column(
                              {
                                position: "absolute",
                                left: 12,
                                right: 12,
                                bottom: 9,
                                gap: 1,
                                hit: "ignoreAll",
                              },
                              [
                                Text(
                                  () => label("HYDRO BASIN · HIGHLANDS", "蓄水谷 · 高地空降区"),
                                  {
                                    fontSize: 10,
                                    fontWeight: "bold",
                                    letterSpacing: 1.0,
                                    color: championGold,
                                    textShadow: { color: "#000000cc", y: 1 },
                                    textWrap: "none",
                                  },
                                ),
                                Text(() => label("PLAY SUNCREST", "战术大逃杀"), {
                                  fontSize: 16,
                                  fontWeight: "bold",
                                  italic: true,
                                  letterSpacing: 1.1,
                                  color: textPrimary,
                                  textShadow: { color: "#000000cc", y: 2 },
                                  textWrap: "none",
                                }),
                              ],
                            ),
                          ],
                        ),

                        // Bold Chamfered READY / DEPLOY Primary CTA (Signal Vermilion)
                        Box(
                          {
                            role: "button",
                            focusable: true,
                            label: () => label("DEPLOY", "准备出战"),
                            width: 256,
                            height: 56,
                            align: "center",
                            justify: "center",
                            hoverStyle: { scale: 1.03 },
                            pressStyle: { scale: 0.97 },
                            transition: { duration: 0.12, ease: "cubicOut" },
                            focusStyle: { outlineWidth: 2, outlineColor: "#ffffff" },
                            onPress: () => {
                              deployCountdownSteps.set(600);
                              deploySelectOpen.set(true);
                              setSelectionStage("selecting");
                            },
                          },
                          [
                            Vector({
                              position: "absolute",
                              left: 0,
                              top: 0,
                              width: 0,
                              height: 0,
                              color: 0xffe8442a,
                              shape: { kind: "path", d: chamferFramePath(256, 56, 10) },
                              source: "lobby-ready-fill",
                            }),
                            Vector({
                              position: "absolute",
                              left: 0,
                              top: 0,
                              width: 0,
                              height: 0,
                              color: 0x58ffffff,
                              strokeWidth: 1.2,
                              shape: { kind: "path", d: chamferFramePath(256, 56, 10) },
                              source: "lobby-ready-bevel",
                            }),
                            Row({ gap: 10, align: "center" }, [
                              Text(() => label("READY", "准备出战"), {
                                fontSize: 22,
                                fontWeight: "bold",
                                italic: true,
                                letterSpacing: 2.0,
                                color: "#ffffff",
                                textShadow: { color: "#00000066", y: 1 },
                                textWrap: "none",
                              }),
                              Text(() => modeTitle(activeMode()).toUpperCase(), {
                                fontSize: 10,
                                fontWeight: "bold",
                                letterSpacing: 1.0,
                                color: "#ffece5",
                                textWrap: "none",
                              }),
                            ]),
                          ],
                        ),
                      ],
                    ),

                    // Bottom-Right Compact Utility Icon Squares (matching apex-legends-main-menu.jpg)
                    Row(
                      {
                        position: "absolute",
                        right: () => bounds().left + (compact() ? 4 : 16),
                        bottom: () => bounds().bottom + (compact() ? 4 : 12),
                        gap: 6,
                        align: "center",
                      },
                      [
                        Box(
                          {
                            role: "button",
                            focusable: true,
                            label: () => label("SWAP LEGEND", "切换传奇"),
                            width: 42,
                            height: 42,
                            align: "center",
                            justify: "center",
                            hoverStyle: { scale: 1.05 },
                            pressStyle: { scale: 0.95 },
                            transition: { duration: 0.12, ease: "cubicOut" },
                            onPress: () => lobbyTab.set("legends"),
                          },
                          [
                            Vector({
                              position: "absolute",
                              left: 0,
                              top: 0,
                              width: 0,
                              height: 0,
                              color: 0xd90b1017,
                              shape: { kind: "path", d: chamferFramePath(42, 42, 5) },
                              source: "lobby-util-legends-fill",
                            }),
                            Vector({
                              position: "absolute",
                              left: 0,
                              top: 0,
                              width: 0,
                              height: 0,
                              color: edgeBevel,
                              strokeWidth: 1,
                              shape: { kind: "path", d: chamferFramePath(42, 42, 5) },
                              source: "lobby-util-legends-bevel",
                            }),
                            Icon({ name: "aim", size: 18, color: textPrimary }),
                          ],
                        ),
                        Box(
                          {
                            role: "button",
                            focusable: true,
                            label: () => label("CONTROLS", "键位"),
                            width: 42,
                            height: 42,
                            align: "center",
                            justify: "center",
                            hoverStyle: { scale: 1.05 },
                            pressStyle: { scale: 0.95 },
                            transition: { duration: 0.12, ease: "cubicOut" },
                            onPress: () => lobbyTab.set("controls"),
                          },
                          [
                            Vector({
                              position: "absolute",
                              left: 0,
                              top: 0,
                              width: 0,
                              height: 0,
                              color: 0xd90b1017,
                              shape: { kind: "path", d: chamferFramePath(42, 42, 5) },
                              source: "lobby-util-settings-fill",
                            }),
                            Vector({
                              position: "absolute",
                              left: 0,
                              top: 0,
                              width: 0,
                              height: 0,
                              color: edgeBevel,
                              strokeWidth: 1,
                              shape: { kind: "path", d: chamferFramePath(42, 42, 5) },
                              source: "lobby-util-settings-bevel",
                            }),
                            Icon({ name: "direction", size: 18, color: textPrimary }),
                          ],
                        ),
                      ],
                    ),
                  ];
                },
              ),

              // LEGENDS tab (Full-screen live 3D Legend Select stage)
              Show(
                () => !deploySelectOpen() && lobbyTab() === "legends",
                () =>
                  royaleLegendSelect({
                    prompts,
                    mode: "lobby",
                    selectedModeLabel: () => modeTitle(activeMode()),
                    onLockIn: (legend) => {
                      selectLegend(legend.id);
                      playUiCue("ui-lock");
                      lockHoldSteps = 16;
                      lockTarget = "play";
                      setSelectionStage("locked");
                    },
                    onBack: () => {
                      lobbyTab.set("play");
                      setSelectionStage("lobby");
                    },
                  }),
              ),

              // CONTROLS tab (Sleek blurred translucent chamfered tactical sheet — NO SaaS boxes!)
              Show(
                () => !deploySelectOpen() && lobbyTab() === "controls",
                () =>
                  Box(
                    {
                      position: "absolute",
                      inset: 0,
                      align: "center",
                      justify: "center",
                      background: "#05080cd6",
                      backdropBlur: 10,
                      paddingTop: 58,
                      enter: { opacity: 0, transition: { duration: 0.16, ease: "cubicOut" } },
                    },
                    Box(
                      {
                        width: () => Math.min(880, bounds().width),
                        padding: 24,
                      },
                      [
                        Vector({
                          position: "absolute",
                          left: 0,
                          top: 0,
                          width: 0,
                          height: 0,
                          color: 0xe6090e15,
                          shape: () => ({
                            kind: "path",
                            d: chamferFramePath(Math.min(880, bounds().width), 438, 12),
                          }),
                          source: "controls-sheet-bg",
                        }),
                        Vector({
                          position: "absolute",
                          left: 0,
                          top: 0,
                          width: 0,
                          height: 0,
                          color: edgeBevelStrong,
                          strokeWidth: 1.2,
                          shape: () => ({
                            kind: "path",
                            d: chamferFramePath(Math.min(880, bounds().width), 438, 12),
                          }),
                          source: "controls-sheet-bevel",
                        }),
                        Column({ width: "100%", gap: 16 }, [
                          Row({ width: "100%", justify: "between", align: "center" }, [
                            Column({ gap: 2 }, [
                              Text(
                                () => label("APEX FIELD MANUAL · KEYBINDS", "战术键位与身法指南"),
                                {
                                  fontSize: 22,
                                  fontWeight: "bold",
                                  italic: true,
                                  color: championGold,
                                  letterSpacing: 1.6,
                                },
                              ),
                              Text(
                                () =>
                                  label(
                                    "OTS Dual-Reticle Ballistics, Tap-Strafing & Climb / Mantle",
                                    "双准星越肩弹道 · TS空中急转身法 · 攀爬翻越",
                                  ),
                                { fontSize: 11, color: textMuted },
                              ),
                            ]),
                            Box(
                              {
                                role: "button",
                                focusable: true,
                                label: () => label("BACK", "返回"),
                                width: 116,
                                height: 34,
                                align: "center",
                                justify: "center",
                                hoverStyle: { scale: 1.04 },
                                pressStyle: { scale: 0.96 },
                                onPress: () => lobbyTab.set("play"),
                              },
                              [
                                Vector({
                                  position: "absolute",
                                  left: 0,
                                  top: 0,
                                  width: 0,
                                  height: 0,
                                  color: 0xd90e1520,
                                  shape: { kind: "path", d: chamferFramePath(116, 34, 6) },
                                  source: "controls-back-fill",
                                }),
                                Vector({
                                  position: "absolute",
                                  left: 0,
                                  top: 0,
                                  width: 0,
                                  height: 0,
                                  color: edgeBevel,
                                  strokeWidth: 1,
                                  shape: { kind: "path", d: chamferFramePath(116, 34, 6) },
                                  source: "controls-back-bevel",
                                }),
                                Text(() => label("ESC · BACK", "返回出战"), {
                                  fontSize: 11,
                                  fontWeight: "bold",
                                  letterSpacing: 1.0,
                                  color: textPrimary,
                                }),
                              ],
                            ),
                          ]),
                          Row({ width: "100%", gap: 16, wrap: true }, [
                            Column({ grow: 1, minWidth: 240, gap: 4 }, [
                              Text(() => label("COMBAT & OTS", "战斗与武器"), {
                                fontSize: 11,
                                fontWeight: "bold",
                                letterSpacing: 1.2,
                                color: "#ff6238",
                              }),
                              controlStripeRow(
                                "LMB / RMB",
                                label("Fire / ADS Sight", "射击 / 开镜"),
                                0,
                              ),
                              controlStripeRow(
                                "SHIFT (ADS)",
                                label("Optic 4×/8× Zoom", "开镜切换 4×/8× 倍率"),
                                1,
                              ),
                              controlStripeRow(
                                "Q",
                                label("Shoulder Swap (L/R)", "越肩左右切肩"),
                                2,
                              ),
                              controlStripeRow(
                                "1 / 2 / 3",
                                label("Primary / Sec / Holster", "切枪 / 收枪"),
                                3,
                              ),
                              controlStripeRow(
                                "R / B",
                                label("Reload / Fire Mode", "换弹 / 射击模式"),
                                4,
                              ),
                              controlStripeRow("G", label("Throw Ordnance", "投掷手雷 / 铝热"), 5),
                              controlStripeRow(
                                "4 / H / V",
                                label("Quick Heal / Wheel", "快疗 / 医疗轮盘"),
                                6,
                              ),
                            ]),
                            Column({ grow: 1, minWidth: 240, gap: 4 }, [
                              Text(() => label("MOVEMENT & TECH", "身法与攀爬"), {
                                fontSize: 11,
                                fontWeight: "bold",
                                letterSpacing: 1.2,
                                color: championGold,
                              }),
                              controlStripeRow(
                                "WASD / Shift",
                                label("Move / Sprint", "移动 / 疾跑"),
                                0,
                              ),
                              controlStripeRow(
                                "C / Ctrl",
                                label("Crouch / Slide-Jump", "下蹲 / 滑铲跳"),
                                1,
                              ),
                              controlStripeRow(
                                "Space",
                                label("Jump / Climb & Mantle", "跳跃 / 攀爬翻越"),
                                2,
                              ),
                              controlStripeRow(
                                "WheelUp / W",
                                label("Tap-Strafe (Air Lurch)", "TS身法（空中急转）"),
                                3,
                              ),
                              controlStripeRow(
                                "T",
                                label("Toggle ADS Hold/Tap", "切换开镜模式"),
                                4,
                              ),
                            ]),
                            Column({ grow: 1, minWidth: 240, gap: 4 }, [
                              Text(() => label("TACTICAL & DROP", "战术与空降"), {
                                fontSize: 11,
                                fontWeight: "bold",
                                letterSpacing: 1.2,
                                color: ice,
                              }),
                              controlStripeRow(
                                "E",
                                label("Loot / Box / Revive", "拾取 / 舔包 / 救援"),
                                0,
                              ),
                              controlStripeRow(
                                "F / MMB",
                                label("Tactical Ping", "战术标点 / 取消"),
                                1,
                              ),
                              controlStripeRow(
                                "Tab / M",
                                label("Backpack / Map", "背包 / 战术地图"),
                                2,
                              ),
                              controlStripeRow(
                                "Space / Z",
                                label("Launch / Break Away", "跳伞 / 脱离编队"),
                                3,
                              ),
                              controlStripeRow(
                                "Aim + W / A·D",
                                label("Skydive Glide / Bank", "俯冲滑翔 / 倾转"),
                                4,
                              ),
                            ]),
                          ]),
                          sensitivityStepperRow(false),
                        ]),
                      ],
                    ),
                  ),
              ),

              // Top Apex Header Bar (Rendered AFTER tabs so nav stays clickable over LEGENDS/CONTROLS)
              Show(
                () => !deploySelectOpen(),
                () =>
                  Row(
                    {
                      position: "absolute",
                      left: () => bounds().left,
                      right: () => bounds().left,
                      top: () => bounds().top,
                      height: 48,
                      justify: "between",
                      align: "center",
                      gap: 12,
                    },
                    [
                      // Top-left SUNCREST Wordmark (512x192 transparent RGBA with left ember V-crest)
                      Image({
                        src: WORDMARK_TEXTURE,
                        width: 148,
                        height: 56,
                        fit: "contain",
                      }),

                      // Centered Slanted Parallelogram Tabs (ZERO outer container box!)
                      Row(
                        { gap: 4, align: "center" },
                        (
                          [
                            { id: "play", en: "PLAY", zh: "出战" },
                            { id: "legends", en: "LEGENDS", zh: "传奇" },
                            { id: "controls", en: "CONTROLS", zh: "键位" },
                          ] as const
                        ).map((tab) => {
                          const isActive = () => lobbyTab() === tab.id;
                          const tabW = compact() ? 104 : 124;
                          const tabH = 38;
                          return Box(
                            {
                              role: "button",
                              focusable: true,
                              label: () => label(tab.en, tab.zh),
                              width: tabW,
                              height: tabH,
                              align: "center",
                              justify: "center",
                              hoverStyle: { scale: 1.03 },
                              pressStyle: { scale: 0.97 },
                              transition: { duration: 0.12, ease: "cubicOut" },
                              onPress: () => {
                                lobbyTab.set(tab.id);
                                setSelectionStage(tab.id === "legends" ? "selecting" : "lobby");
                              },
                            },
                            [
                              Show(isActive, () =>
                                Vector({
                                  sharedId: "lobby-nav-active-tab",
                                  position: "absolute",
                                  left: 0,
                                  top: 0,
                                  width: 0,
                                  height: 0,
                                  color: 0xffe03c28,
                                  shape: { kind: "path", d: slantedPlatePath(tabW, tabH, 12) },
                                  transition: { duration: 0.16, ease: "cubicOut" },
                                  source: "lobby-tab-active-plate",
                                }),
                              ),
                              Text(() => label(tab.en, tab.zh), {
                                fontSize: 13,
                                fontWeight: "bold",
                                italic: true,
                                letterSpacing: 1.5,
                                color: () => (isActive() ? "#ffffff" : textMuted),
                                textShadow: { color: "#000000aa", y: 1 },
                                textWrap: "none",
                              }),
                            ],
                          );
                        }),
                      ),

                      // Top-right Compact Online Trigger (ZERO bright cyan rounded pill!)
                      Show(
                        () => platform.name === "web" && typeof location !== "undefined",
                        () =>
                          Box(
                            {
                              role: "button",
                              focusable: true,
                              label: () => label("Online", "联机"),
                              width: 96,
                              height: 30,
                              align: "center",
                              justify: "center",
                              hoverStyle: { scale: 1.04 },
                              onPress: () => {
                                const url = new URL(location.href);
                                url.searchParams.set("online", "");
                                location.assign(url.href);
                              },
                            },
                            [
                              Vector({
                                position: "absolute",
                                left: 0,
                                top: 0,
                                width: 0,
                                height: 0,
                                color: 0xcc0b1017,
                                shape: { kind: "path", d: chamferFramePath(96, 30, 6) },
                                source: "lobby-online-fill",
                              }),
                              Vector({
                                position: "absolute",
                                left: 0,
                                top: 0,
                                width: 0,
                                height: 0,
                                color: edgeBevel,
                                strokeWidth: 1,
                                shape: { kind: "path", d: chamferFramePath(96, 30, 6) },
                                source: "lobby-online-bevel",
                              }),
                              Text(() => label("ONLINE", "联机大厅"), {
                                fontSize: 11,
                                fontWeight: "bold",
                                letterSpacing: 1.1,
                                color: textPrimary,
                                textWrap: "none",
                              }),
                            ],
                          ),
                        () => Box({ width: 96, height: 30 }),
                      ),
                    ],
                  ),
              ),

              // Pre-drop Interactive Legend Select stage triggered by READY / DEPLOY
              Show(deploySelectOpen, () =>
                royaleLegendSelect({
                  prompts,
                  mode: "deploy",
                  selectedModeLabel: () => modeTitle(activeMode()),
                  countdownSec: () => Math.max(0, Math.ceil(deployCountdownSteps() / 60)),
                  onLockIn: (legend) => {
                    selectLegend(legend.id);
                    playUiCue("ui-lock");
                    lockHoldSteps = 18;
                    lockTarget = "deploy";
                    setSelectionStage("locked");
                  },
                  onBack: () => {
                    deploySelectOpen.set(false);
                    setSelectionStage(lobbyTab.peek() === "legends" ? "selecting" : "lobby");
                  },
                }),
              ),
            ],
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
              adsToggle: toggle,
              activeSlotOverride: () => {
                const o = optimisticSlot();
                if (!o) return undefined;
                if (clock() > o.untilStep) return undefined;
                return o.slot;
              },
              localPing,
              view: () => render.displayedViews.find((v) => v.kind === "3d"),
              aimSample: () => {
                const aim = world.get(actor, Aim);
                if (!aim.endX && !aim.endY && !aim.endZ) return;
                const aimMode = world.getField(actor, Intent, "aim");
                const vp = ui.viewport();
                const raw =
                  aimMode === "ray"
                    ? { x: aim.pointerX, y: aim.pointerY }
                    : aimMode === "direction"
                      ? { x: (vp.width * vp.scale) / 2, y: (vp.height * vp.scale) / 2 }
                      : undefined;
                return {
                  raw,
                  muzzleEnd: { x: aim.endX, y: aim.endY, z: aim.endZ },
                  spread: world.getField(actor, OperatorView, "spread"),
                };
              },
              commands: {
                transfer: (op, revision) =>
                  leave ? { ok: false, reason: "online" } : submit(encodeOperation(op, revision)),
                drawWeapon: (slot) => {
                  markOptimisticSlot(slot);
                  submit({
                    request: slot === "holstered" ? "holster" : "draw",
                    to: Number(slot === "secondary"),
                  });
                },
                useHeal: (_, slot) => submit({ request: "use", from: slot }),
                cancelHeal: () => submit({ request: "inspect" }),
                setAdsMode: (mode) => toggle.set(mode === "toggle"),
                setAdsZoom: (zoom) => submit({ zoom }),
                placePing: (at, text) => {
                  localPing.set({
                    id: nextPingId++,
                    x: at.x,
                    y: at.y,
                    z: at.z,
                    label: text ?? label("PING", "标点"),
                    createdAt: clock(),
                  });
                },
                clearPing: () => {
                  localPing.set(undefined);
                },
                playAgain: () => {
                  if (!leave) return submit({ menu: "again" });
                  acknowledge("replay");
                  leave(true);
                },
                returnToLobby: () => (leave ? leave(false) : submit({ menu: "lobby" })),
              },
            });

            const championIntroVisible = poll(() => {
              if (world.getField(match, Match, "phase") !== "carrier") return false;
              return world.getField(match, Deployment, "departure") - clock() > 24;
            });

            const championIntroData = () => {
              const hotZoneId = world.getField(match, Deployment, "hotZone");
              const hotZoneRow = hotZoneId ? tables.tryGet(sites, hotZoneId) : undefined;
              return resolveChampionIntro(
                world.getField(match, Match, "id"),
                selectedLegend(),
                hotZoneRow ? label(hotZoneRow.en, hotZoneRow.cn) : hotZoneId,
                championIntroVisible(),
              );
            };

            const flightOrLootPrompt = poll(() => {
              const phase = world.getField(actor, Motion, "phase");
              if (phase === "aboard") {
                if (championIntroVisible()) return "";
                const wait = world.getField(match, Deployment, "departure") - clock();
                return wait > 0
                  ? label("LAUNCH IN ", "准备跳伞 ") + Math.ceil(wait / 60) + "s"
                  : label("SPACE · LAUNCH    Z · BREAK AWAY", "空格 · 跳伞    Z · 脱离");
              }
              if (phase === "descending" || phase === "braking") return "";
              if (world.getField(actor, Life, "phase") === "alive" && world.has(actor, Inventory)) {
                const anchor = nearby(ctx, actor);
                if (anchor) {
                  if (world.has(anchor, RecoveryRight))
                    return label("E · OPEN DEATH BOX", "E · 打开战利品箱");
                  if (
                    world.has(anchor, Source) &&
                    world.getField(anchor, Source, "state") === "sealed"
                  )
                    return label("E · OPEN SUPPLY BIN", "E · 开启补给箱");
                  return label("E · PICK UP", "E · 拾取");
                }
              }
              return "";
            });

            return [
              hud.children,
              royaleChampionIntro({
                prompts,
                data: championIntroData,
              }),
              Show(
                () => prompts.touch() && panels.panel() === "play" && !paused(),
                () => {
                  const touchLabels: Record<string, string> = {
                    sprint: label("Run", "疾跑"),
                    jump: label("Jump", "跳跃"),
                    crouch: label("Slide", "滑铲"),
                    ads: label("ADS", "开镜"),
                    fire: label("Fire", "射击"),
                    detach: label("Split", "脱离"),
                  };
                  return [
                    ...live.virtualControls.flatMap((control) => {
                      if (control.kind !== "button" || !touchLabels[control.action]) return [];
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
                            background: () => (state().pressed ? "#e8442ab0" : "#0b101778"),
                          },
                          Text(touchLabels[control.action]!, { fontSize: 13 }),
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
                    background: "#05080cc8",
                    backdropBlur: 10,
                    hit: "block",
                  },
                  Box({ width: 316, height: 256, align: "center", justify: "center" }, [
                    Vector({
                      position: "absolute",
                      left: 0,
                      top: 0,
                      width: 0,
                      height: 0,
                      color: 0xed0b1017,
                      shape: { kind: "path", d: chamferFramePath(316, 256, 12) },
                      source: "pause-modal-bg",
                    }),
                    Vector({
                      position: "absolute",
                      left: 0,
                      top: 0,
                      width: 0,
                      height: 0,
                      color: edgeBevelStrong,
                      strokeWidth: 1.2,
                      shape: { kind: "path", d: chamferFramePath(316, 256, 12) },
                      source: "pause-modal-bevel",
                    }),
                    Column({ width: "100%", padding: 22, gap: 12, align: "center" }, [
                      Text(() => label("PAUSED", "暂停中"), {
                        fontSize: 22,
                        fontWeight: "bold",
                        italic: true,
                        color: textPrimary,
                        letterSpacing: 2.0,
                      }),
                      sensitivityStepperRow(true),
                      Box(
                        {
                          role: "button",
                          focusable: true,
                          label: label("Resume", "继续"),
                          width: 268,
                          height: 44,
                          align: "center",
                          justify: "center",
                          hoverStyle: { scale: 1.03 },
                          pressStyle: { scale: 0.97 },
                          onPress: () => panels.close(),
                        },
                        [
                          Vector({
                            position: "absolute",
                            left: 0,
                            top: 0,
                            width: 0,
                            height: 0,
                            color: 0xffe8442a,
                            shape: { kind: "path", d: chamferFramePath(268, 44, 8) },
                            source: "pause-resume-fill",
                          }),
                          Text(label("RESUME", "继续游戏"), {
                            fontSize: 14,
                            fontWeight: "bold",
                            italic: true,
                            letterSpacing: 1.2,
                            color: "#ffffff",
                          }),
                        ],
                      ),
                      Box(
                        {
                          role: "button",
                          focusable: true,
                          label: label("Return to Lobby", "返回大厅"),
                          width: 268,
                          height: 38,
                          align: "center",
                          justify: "center",
                          hoverStyle: { scale: 1.03 },
                          pressStyle: { scale: 0.97 },
                          onPress: () => {
                            panels.close();
                            if (leave) leave(false);
                            else submit({ menu: "lobby" });
                          },
                        },
                        [
                          Vector({
                            position: "absolute",
                            left: 0,
                            top: 0,
                            width: 0,
                            height: 0,
                            color: 0xd9121821,
                            shape: { kind: "path", d: chamferFramePath(268, 38, 7) },
                            source: "pause-lobby-fill",
                          }),
                          Vector({
                            position: "absolute",
                            left: 0,
                            top: 0,
                            width: 0,
                            height: 0,
                            color: edgeBevel,
                            strokeWidth: 1,
                            shape: { kind: "path", d: chamferFramePath(268, 38, 7) },
                            source: "pause-lobby-bevel",
                          }),
                          Text(label("RETURN TO LOBBY", "返回大厅"), {
                            fontSize: 12,
                            fontWeight: "bold",
                            letterSpacing: 1.0,
                            color: textPrimary,
                          }),
                        ],
                      ),
                    ]),
                  ]),
                ),
              ),
              Show(
                () => panels.panel() === "play" && !!flightOrLootPrompt(),
                () =>
                  Row(
                    {
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: 108,
                      justify: "center",
                      align: "center",
                      hit: "ignoreAll",
                    },
                    Box(
                      {
                        width: 254,
                        height: 34,
                        align: "center",
                        justify: "center",
                        hit: "ignoreAll",
                      },
                      [
                        Vector({
                          position: "absolute",
                          left: 0,
                          top: 0,
                          width: 0,
                          height: 0,
                          color: 0xe6090e15,
                          shape: { kind: "path", d: chamferFramePath(254, 34, 8) },
                          source: "context-prompt-bg",
                        }),
                        Vector({
                          position: "absolute",
                          left: 0,
                          top: 0,
                          width: 0,
                          height: 0,
                          color: edgeBevelStrong,
                          strokeWidth: 1,
                          shape: { kind: "path", d: chamferFramePath(254, 34, 8) },
                          source: "context-prompt-bevel",
                        }),
                        Text(flightOrLootPrompt, {
                          fontSize: 11,
                          fontWeight: "bold",
                          letterSpacing: 0.9,
                          color: textPrimary,
                          textWrap: "none",
                        }),
                      ],
                    ),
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

  let nextPingId = 1;

  return () => {
    if (app.stepHookEnabled("input.sample") === false) return;

    // Tick pre-drop Legend Select lock-in beat & countdown while in lobby
    if (lockHoldSteps > 0 && lobby()) {
      lockHoldSteps--;
      if (lockHoldSteps <= 0) {
        const target = lockTarget;
        lockTarget = undefined;
        if (target === "deploy") {
          launchMode(activeMode.peek());
        } else {
          lobbyTab.set("play");
          setSelectionStage("lobby");
        }
      }
    } else if (deploySelectOpen.peek() && lobby()) {
      const next = deployCountdownSteps.peek() - 1;
      if (next <= 0) {
        launchMode(activeMode.peek());
      } else {
        deployCountdownSteps.set(next);
      }
    }
    syncSelectionStage();

    // Trigger "CHAMPION SQUAD" audio sting once per match carrier opening
    const matchPhase = world.getField(match, Match, "phase");
    const matchId = world.getField(match, Match, "id");
    if (
      matchPhase === "carrier" &&
      world.getField(match, Deployment, "departure") - clock() > 24 &&
      lastIntroMatch !== matchId
    ) {
      lastIntroMatch = matchId;
      playUiCue("champion-intro");
    }

    // Expire or confirm optimistic weapon-slot highlight cleanly against world state
    const opt = optimisticSlot.peek();
    if (opt) {
      const actualSlot = world.has(actor, Inventory)
        ? world.getField(actor, Inventory, "active")
        : undefined;
      if (actualSlot === opt.slot || clock() > opt.untilStep) {
        optimisticSlot.set(undefined);
      }
    }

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
      if (input.justPressed("primary")) markOptimisticSlot("primary");
      else if (input.justPressed("secondary")) markOptimisticSlot("secondary");
      else if (input.justPressed("holster")) markOptimisticSlot("holstered");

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
      if (input.justPressed("ping")) {
        const existing = localPing.peek();
        if (existing && clock() - existing.createdAt < 18) {
          localPing.set(undefined);
        } else {
          const aim = world.get(actor, Aim);
          if (aim.endX || aim.endY || aim.endZ) {
            localPing.set({
              id: nextPingId++,
              x: aim.endX,
              y: aim.endY,
              z: aim.endZ,
              label: aim.target > 0 ? label("ENEMY", "敌情") : label("PING", "标点"),
              createdAt: clock(),
            });
          } else if (world.has(actor, Transform3D)) {
            const pos = world.get(actor, Transform3D);
            const yaw = world.getField(actor, Motion, "yaw");
            localPing.set({
              id: nextPingId++,
              x: pos.x - detSin(yaw) * 32,
              y: pos.y + 1.4,
              z: pos.z - detCos(yaw) * 32,
              label: label("PING", "标点"),
              createdAt: clock(),
            });
          }
        }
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
    const nextOrder = pendingQueue.shift();
    const captured = inactive || panels.advanceOwnership(held) !== "play";
    orderLayout.encode(
      {
        ...orderLayout.substitute(),
        ...pendingMeta,
        ...nextOrder,
        captured,
        paused: inactive,
        toggle: toggle.peek(),
      },
      orders.bytes(world),
    );
    pendingMeta = {};
  };
}
