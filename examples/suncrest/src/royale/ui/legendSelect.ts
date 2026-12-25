import {
  Box,
  Column,
  FocusScope,
  Icon,
  Image,
  Row,
  Show,
  Text,
  Vector,
  signal,
  useUi,
  type Color,
  type UiChild,
} from "@takten/ui";
import {
  LEGENDS,
  legendById,
  selectLegend,
  selectedLegend,
  type LegendId,
  type LegendSpec,
} from "../legends";
import { chamferFramePath, diamondBadgePath, slantedPlatePath, weaponIconForRole } from "./icons";
import {
  championGold,
  edgeBevel,
  ice,
  lime,
  scrimBottom,
  scrimLeft,
  textMuted,
  textPrimary,
  vermilion,
  type Prompts,
} from "./shared";

export interface RoyaleLegendSelectOptions {
  readonly prompts: Prompts;
  readonly mode: "lobby" | "deploy";
  readonly selectedModeLabel?: () => string;
  readonly countdownSec?: () => number;
  readonly onLockIn?: (legend: LegendSpec) => void;
  readonly onBack?: () => void;
}

interface TruthfulKitProfile {
  readonly weaponRole: "assault" | "smg" | "shotgun" | "marksman" | "sniper";
  readonly roleSummaryEn: string;
  readonly roleSummaryCn: string;
  readonly mobilityEn: string;
  readonly mobilityCn: string;
}

const TRUTHFUL_KIT: Readonly<Record<LegendId, TruthfulKitProfile>> = {
  ranger: {
    weaponRole: "assault",
    roleSummaryEn: "Frontline Entry · Compound Breach & Mid-Range Suppress",
    roleSummaryCn: "前沿突破 · 建筑强攻与中距火力压制",
    mobilityEn: "Slide-Jump, Tap-Strafe (WheelUp/W) & Vault Chains",
    mobilityCn: "滑铲跳、TS空中变向（滚轮/W）与敏捷翻越",
  },
  warden: {
    weaponRole: "assault",
    roleSummaryEn: "Squad Sustain · 300-Step Revive & 360-Step Beacon Recovery",
    roleSummaryCn: "小队续航 · 战地急救拉人与信标重召支援",
    mobilityEn: "Fast Radial Heal Wheel (V) & Quick-Heal (4/H) Prioritization",
    mobilityCn: "医疗轮盘 (V) 与快速治疗 (4/H) 战术续航",
  },
  kestrel: {
    weaponRole: "marksman",
    roleSummaryEn: "Ridge Overwatch · Next-Ring Forecast & Tactical Ping (F)",
    roleSummaryCn: "山脊架枪 · 安全区走势判读与远程标点 (F)",
    mobilityEn: "High-Ground Mantle & Dual-Reticle OTS Optic Zoom (Shift)",
    mobilityCn: "制高点攀爬与越肩双倍镜远距点射 (Shift)",
  },
  bastion: {
    weaponRole: "smg",
    roleSummaryEn: "Close-Quarters Push · Rapid Weapon Swap & Armor-Swap Looting",
    roleSummaryCn: "近距突击 · 快速切枪、舔包瞬时换甲收割",
    mobilityEn: "Wall-Climb & Mantle Chains + Sharp Air Lurch Control",
    mobilityCn: "墙体连续攀爬翻越与高速空中急转身法",
  },
};

function truthfulCalloutLine(
  tag: string,
  title: () => string,
  accent: () => Color,
  width: () => number,
  iconSrc?: () => ReturnType<typeof weaponIconForRole>,
): UiChild {
  return Row(
    {
      width,
      height: 36,
      paddingX: 10,
      gap: 10,
      align: "center",
      background: "#090d14b8",
      enter: { x: -16, opacity: 0, transition: { duration: 0.16, ease: "cubicOut" } },
    },
    [
      Vector({
        width: 10,
        height: 10,
        color: () => {
          const hex = accent();
          return typeof hex === "number" ? hex : 0xfff6c644;
        },
        shape: { kind: "path", d: diamondBadgePath(10) },
        source: "legend-kit-tick",
      }),
      Text(tag, {
        fontSize: 9,
        fontWeight: "bold",
        color: accent,
        letterSpacing: 1.2,
        textWrap: "none",
      }),
      Show(
        () => iconSrc !== undefined,
        () =>
          Image({
            src: () => iconSrc!(),
            width: 30,
            height: 14,
            fit: "contain",
            color: textPrimary,
          }),
      ),
      Text(title, {
        grow: 1,
        fontSize: 11,
        fontWeight: "bold",
        color: textPrimary,
        textWrap: "none",
        textOverflow: "ellipsis",
      }),
    ],
  );
}

/**
 * Full-screen Apex Legend Select stage (Ref: `apex-legends-select-legend.jpg` &
 * `apex-legends-legends-2.jpg`):
 * - `"deploy"`: Top header + bold kinetic horizontal timer bar, bottom-center angled Legend roster
 *   strip, bottom-left angled Squad Pick Strip (`01 · YOU // PICKING`), top-left floating Hero
 *   nameplate + truthful kit callouts over directional scrim, and bottom-right Lock-In burst CTA.
 * - `"lobby"`: Left floating Hero nameplate + compact slanted roster strip + truthful loadout lines
 *   leaving center-right 3D Hero completely unobstructed.
 */
export function royaleLegendSelect(options: RoyaleLegendSelectOptions): UiChild {
  const { prompts, mode, selectedModeLabel, countdownSec, onLockIn, onBack } = options;
  const { label } = prompts;
  const ui = useUi();

  const flashBurst = signal(0);
  const pickSweep = signal(0);
  const lockedConfirmed = signal(false);
  const currentLegend = () => legendById(selectedLegend());
  const currentKit = () => TRUTHFUL_KIT[currentLegend().id];
  const compact = () => ui.viewport().width < 980 || ui.viewport().height < 640;

  const isDuosMode = () => {
    const raw = (selectedModeLabel?.() ?? "").toLowerCase();
    if (!raw) return false;
    return (
      (raw.includes("duo") || raw.includes("双排")) &&
      !raw.includes("no-fill") &&
      !raw.includes("单人")
    );
  };

  const selectTile = (id: LegendId) => {
    selectLegend(id);
    lockedConfirmed.set(false);
    pickSweep.set(0.65);
  };

  const triggerLockIn = () => {
    lockedConfirmed.set(true);
    flashBurst.set(0.8);
    onLockIn?.(currentLegend());
  };

  const rosterTile = (legend: LegendSpec, index: number): UiChild => {
    const isSelected = () => selectedLegend() === legend.id;
    const tileW = () => (compact() ? 94 : mode === "deploy" ? 112 : 106);
    const tileH = () => (compact() ? 100 : mode === "deploy" ? 118 : 112);
    return Box(
      {
        role: "button",
        focusable: true,
        autoFocus: index === 0,
        focusId: `legend-card-${legend.id}`,
        label: () => label(legend.name, legend.cnName),
        width: tileW,
        height: tileH,
        overflow: "hidden",
        scale: () => (isSelected() ? 1.05 : 1),
        transition: { duration: 0.14, ease: "cubicOut" },
        hoverStyle: { scale: 1.07 },
        pressStyle: { scale: 0.96 },
        focusStyle: { outlineWidth: 2, outlineColor: "#ffffff" },
        enter: { y: 12, opacity: 0, transition: { duration: 0.18, ease: "cubicOut" } },
        onPress: () => selectTile(legend.id),
      },
      [
        // Crisp faceted tile backdrop
        Vector({
          position: "absolute",
          left: 0,
          top: 0,
          width: 0,
          height: 0,
          color: () => (isSelected() ? 0xeb17202c : 0xd90a0f16),
          shape: () => ({ kind: "path", d: chamferFramePath(tileW(), tileH(), 9) }),
          source: `legend-tile-fill-${legend.id}`,
        }),
        Image({
          src: legend.portrait,
          position: "absolute",
          left: 2,
          top: 2,
          width: () => tileW() - 4,
          height: () => tileH() - 24,
          fit: "cover",
        }),
        // Subtle diagonal selection highlight wash on active tile
        Show(isSelected, () =>
          Box({
            position: "absolute",
            inset: 0,
            background: legend.accent,
            opacity: () => 0.14 + pickSweep() * 0.25,
            transition: { duration: 0.18, ease: "quadOut" },
            hit: "ignoreAll",
          }),
        ),
        // Role crest diamond or locked checkmark badge on top-right of portrait
        Box(
          {
            position: "absolute",
            right: 5,
            top: 5,
            width: 16,
            height: 16,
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
              color: () => (isSelected() ? legend.accentNumber : 0x99d8e2eb),
              shape: { kind: "path", d: diamondBadgePath(14) },
              source: `legend-tile-role-${legend.id}`,
            }),
            Show(
              () => isSelected() && lockedConfirmed(),
              () => Icon({ name: "check", size: 10, color: "#090d14" }),
            ),
          ],
        ),
        // Bottom nameplate bar inside tile
        Box(
          {
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            height: 22,
            paddingX: 6,
            justify: "center",
            align: "center",
            background: () => (isSelected() ? legend.accent : "#070b10eb"),
            hit: "ignoreAll",
          },
          Text(() => label(legend.name, legend.cnName), {
            fontSize: compact() ? 9 : 10,
            fontWeight: "bold",
            italic: true,
            letterSpacing: 0.9,
            color: () => (isSelected() ? "#090d14" : textPrimary),
            textWrap: "none",
          }),
        ),
        Vector({
          position: "absolute",
          left: 0,
          top: 0,
          width: 0,
          height: 0,
          color: () => (isSelected() ? 0xfff6c644 : 0x38ffffff),
          strokeWidth: () => (isSelected() ? 2.0 : 1),
          shape: () => ({ kind: "path", d: chamferFramePath(tileW(), tileH(), 9) }),
          source: `legend-tile-bevel-${legend.id}`,
        }),
      ],
    );
  };

  const heroHeaderBlock = Column({ gap: 3 }, [
    Text(() => label(currentLegend().name, `${currentLegend().cnName} · ${currentLegend().name}`), {
      fontSize: compact() ? 36 : 48,
      fontWeight: "bold",
      italic: true,
      letterSpacing: 2.0,
      color: textPrimary,
      textShadow: { color: "#000000cc", y: 3 },
      textWrap: "none",
    }),
    Row({ gap: 10, align: "center" }, [
      Text(() => label(currentLegend().roleEn, currentLegend().roleCn), {
        fontSize: 12,
        fontWeight: "bold",
        letterSpacing: 1.4,
        color: () => currentLegend().accent,
        textShadow: { color: "#000000aa", y: 1 },
        textWrap: "none",
      }),
      Text("·", { fontSize: 12, color: textMuted }),
      Text(() => label(currentLegend().callsign, currentLegend().cnCallsign), {
        fontSize: 12,
        color: textMuted,
        textShadow: { color: "#000000aa", y: 1 },
        textWrap: "none",
      }),
    ]),
  ]);

  const truthfulKitBlock = Column({ gap: 5 }, [
    truthfulCalloutLine(
      label("SIGNATURE", "惯用武器"),
      () => label(currentLegend().signatureWeapon, currentLegend().signatureWeaponCn),
      () => ice,
      () => (compact() ? 360 : 440),
      () => weaponIconForRole(currentKit().weaponRole),
    ),
    truthfulCalloutLine(
      label("TRAIT", "战术定位"),
      () => label(currentKit().roleSummaryEn, currentKit().roleSummaryCn),
      () => currentLegend().accent,
      () => (compact() ? 360 : 440),
    ),
    truthfulCalloutLine(
      label("MOVEMENT", "核心机动"),
      () => label(currentKit().mobilityEn, currentKit().mobilityCn),
      () => championGold,
      () => (compact() ? 360 : 440),
    ),
  ]);

  const stageContent: UiChild[] = [
    // Directional scrims keep center-right 3D Hero completely unobstructed
    Box({
      position: "absolute",
      left: 0,
      top: 0,
      bottom: 0,
      width: () => Math.round(ui.viewport().width * 0.54),
      background: scrimLeft,
      hit: "ignoreAll",
    }),
    Box({
      position: "absolute",
      left: 0,
      right: 0,
      bottom: 0,
      height: 196,
      background: scrimBottom,
      hit: "ignoreAll",
    }),

    // DEPLOY MODE: Top Header + Bold Kinetic Horizontal Countdown Progress Bar (NO tiny circle spinner!)
    Show(
      () => mode === "deploy",
      () => {
        const total = 10;
        const sec = () => Math.max(0, countdownSec?.() ?? 0);
        const frac = () =>
          countdownSec !== undefined ? Math.max(0, Math.min(1, sec() / total)) : 1;
        const urgent = () => countdownSec !== undefined && sec() <= 3;
        const barW = () => (compact() ? 290 : 380);
        return Column(
          {
            position: "absolute",
            left: 0,
            right: 0,
            top: () => ui.viewport().safeArea.top + 16,
            align: "center",
            gap: 8,
            hit: "ignoreAll",
          },
          [
            Row({ gap: 14, align: "center" }, [
              Box(
                {
                  width: 248,
                  height: 36,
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
                    color: 0xd90b1017,
                    shape: { kind: "path", d: slantedPlatePath(248, 36, 12) },
                    source: "select-header-plate",
                  }),
                  Text(() => label("SELECT LEGEND", "选择传奇干员"), {
                    fontSize: compact() ? 18 : 22,
                    fontWeight: "bold",
                    italic: true,
                    letterSpacing: 2.2,
                    color: textPrimary,
                    textShadow: { color: "#000000c8", y: 2 },
                    textWrap: "none",
                  }),
                ],
              ),
              Show(
                () => selectedModeLabel !== undefined,
                () =>
                  Box(
                    {
                      paddingX: 10,
                      paddingY: 4,
                      background: "#0d141ee0",
                      borderWidth: 1,
                      borderColor: "#ffffff2c",
                    },
                    Text(() => selectedModeLabel!().toUpperCase(), {
                      fontSize: 11,
                      fontWeight: "bold",
                      letterSpacing: 1.3,
                      color: championGold,
                      textWrap: "none",
                    }),
                  ),
              ),
              Show(
                () => countdownSec !== undefined,
                () =>
                  Text(() => `${String(sec()).padStart(2, "0")}s`, {
                    fontSize: compact() ? 22 : 28,
                    fontWeight: "bold",
                    italic: true,
                    tabularNumbers: true,
                    color: () => (urgent() ? vermilion : championGold),
                    textShadow: { color: "#000000cc", y: 2 },
                    textWrap: "none",
                  }),
              ),
            ]),

            // Bold animated horizontal kinetic countdown bar
            Show(
              () => countdownSec !== undefined,
              () =>
                Box(
                  {
                    width: barW,
                    height: 10,
                    overflow: "hidden",
                    background: "#080c12e6",
                    borderWidth: 1,
                    borderColor: "#ffffff30",
                    hit: "ignoreAll",
                  },
                  [
                    Box({
                      width: "100%",
                      height: "100%",
                      reveal: frac,
                      revealFrom: "left",
                      background: () => (urgent() ? vermilion : championGold),
                      transition: { duration: 0.16, ease: "quadOut" },
                    }),
                  ],
                ),
            ),
          ],
        );
      },
    ),

    // DEPLOY MODE: Top-Left Dramatic Hero Nameplate + Truthful Kit Callouts
    Show(
      () => mode === "deploy",
      () =>
        Column(
          {
            position: "absolute",
            left: () => ui.viewport().safeArea.left + (compact() ? 22 : 40),
            top: () => ui.viewport().safeArea.top + (compact() ? 90 : 104),
            gap: compact() ? 8 : 12,
            align: "start",
            hit: "ignoreAll",
          },
          [heroHeaderBlock, truthfulKitBlock],
        ),
    ),

    // DEPLOY MODE: Bottom-Center Angled Legend Roster Grid
    Show(
      () => mode === "deploy",
      () =>
        Row(
          {
            position: "absolute",
            left: 0,
            right: 0,
            bottom: () => ui.viewport().safeArea.bottom + (compact() ? 84 : 96),
            justify: "center",
            align: "center",
            gap: compact() ? 8 : 12,
            stagger: 0.045,
          },
          LEGENDS.map((legend, i) => rosterTile(legend, i)),
        ),
    ),

    // DEPLOY MODE: Bottom-Left Apex Squad Pick Strip (`01 · YOU // PICKING` + `02 · SQUADMATE`)
    Show(
      () => mode === "deploy",
      () => {
        const slotW = compact() ? 156 : 186;
        const slotH = 44;
        return Column(
          {
            position: "absolute",
            left: () => ui.viewport().safeArea.left + (compact() ? 22 : 36),
            bottom: () => ui.viewport().safeArea.bottom + 20,
            gap: 4,
            align: "start",
            hit: "ignoreAll",
          },
          [
            Text(
              () =>
                lockedConfirmed()
                  ? label("01 · LOCKED IN", "01 · 已锁定干员")
                  : label("YOU ARE PICKING · 1ST", "轮到你选择 · 第1顺位"),
              {
                fontSize: 10,
                fontWeight: "bold",
                letterSpacing: 1.3,
                color: () => (lockedConfirmed() ? championGold : lime),
                textShadow: { color: "#000000cc", y: 1 },
                textWrap: "none",
              },
            ),
            Row({ gap: 6, align: "center" }, [
              Box(
                {
                  width: slotW,
                  height: slotH,
                  paddingX: 14,
                  justify: "center",
                },
                [
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0xe6111822,
                    shape: { kind: "path", d: slantedPlatePath(slotW, slotH, 12) },
                    source: "squad-pick-01-fill",
                  }),
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: () => (lockedConfirmed() ? 0xfff6c644 : 0xffa4e638),
                    strokeWidth: 1.6,
                    shape: { kind: "path", d: slantedPlatePath(slotW, slotH, 12) },
                    source: "squad-pick-01-bevel",
                  }),
                  Row({ width: "100%", justify: "between", align: "center" }, [
                    Column({ gap: 1 }, [
                      Text(() => label("01 · YOU", "01 · 本人"), {
                        fontSize: 9,
                        fontWeight: "bold",
                        color: textMuted,
                        letterSpacing: 0.9,
                        textWrap: "none",
                      }),
                      Text(
                        () =>
                          `${label(currentLegend().name, currentLegend().cnName)} · ${
                            lockedConfirmed()
                              ? label("LOCKED", "已锁定")
                              : label("PICKING", "选择中")
                          }`,
                        {
                          fontSize: 11,
                          fontWeight: "bold",
                          italic: true,
                          color: textPrimary,
                          textWrap: "none",
                        },
                      ),
                    ]),
                    Vector({
                      width: 12,
                      height: 12,
                      color: () => currentLegend().accentNumber,
                      shape: { kind: "path", d: diamondBadgePath(12) },
                      source: "squad-pick-01-diamond",
                    }),
                  ]),
                ],
              ),
              Show(isDuosMode, () =>
                Box(
                  {
                    width: slotW,
                    height: slotH,
                    paddingX: 14,
                    justify: "center",
                  },
                  [
                    Vector({
                      position: "absolute",
                      left: 0,
                      top: 0,
                      width: 0,
                      height: 0,
                      color: 0xcc0a0f16,
                      shape: { kind: "path", d: slantedPlatePath(slotW, slotH, 12) },
                      source: "squad-pick-02-fill",
                    }),
                    Vector({
                      position: "absolute",
                      left: 0,
                      top: 0,
                      width: 0,
                      height: 0,
                      color: 0x993ea4ff,
                      strokeWidth: 1.2,
                      shape: { kind: "path", d: slantedPlatePath(slotW, slotH, 12) },
                      source: "squad-pick-02-bevel",
                    }),
                    Column({ gap: 1 }, [
                      Text(() => label("02 · SQUADMATE", "02 · 队友"), {
                        fontSize: 9,
                        fontWeight: "bold",
                        color: ice,
                        letterSpacing: 0.9,
                        textWrap: "none",
                      }),
                      Text(() => label("AUTO-ASSIGN READY", "就绪待命"), {
                        fontSize: 10,
                        fontWeight: "bold",
                        color: textMuted,
                        textWrap: "none",
                      }),
                    ]),
                  ],
                ),
              ),
            ]),
          ],
        );
      },
    ),

    // LOBBY MODE (`LEGENDS` tab, Ref: apex-legends-legends-2.jpg): Left Nameplate + Roster + Truthful Kit
    Show(
      () => mode === "lobby",
      () =>
        Column(
          {
            position: "absolute",
            left: () => ui.viewport().safeArea.left + (compact() ? 24 : 48),
            top: () => ui.viewport().safeArea.top + (compact() ? 70 : 88),
            gap: compact() ? 10 : 14,
            align: "start",
          },
          [
            heroHeaderBlock,
            Row(
              {
                gap: compact() ? 8 : 10,
                wrap: true,
                stagger: 0.045,
              },
              LEGENDS.map((legend, i) => rosterTile(legend, i)),
            ),
            truthfulKitBlock,
          ],
        ),
    ),

    // Bottom-Right (or Lobby Bottom-Left Back + Bottom-Right Lock-In): Clean Action Controls
    Show(
      () => onBack !== undefined,
      () =>
        Box(
          {
            position: "absolute",
            left: () =>
              mode === "lobby" ? ui.viewport().safeArea.left + (compact() ? 24 : 48) : undefined,
            right: () =>
              mode === "deploy"
                ? ui.viewport().safeArea.right + (compact() ? 282 : 300)
                : undefined,
            bottom: () => ui.viewport().safeArea.bottom + 24,
            role: "button",
            focusable: true,
            label: () => label("Back", "返回"),
            width: 116,
            height: 40,
            align: "center",
            justify: "center",
            hoverStyle: { scale: 1.04 },
            pressStyle: { scale: 0.96 },
            transition: { duration: 0.12, ease: "cubicOut" },
            onPress: () => onBack?.(),
          },
          [
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: 0xd90b1017,
              shape: { kind: "path", d: chamferFramePath(116, 40, 8) },
              source: "legend-back-plate",
            }),
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: edgeBevel,
              strokeWidth: 1,
              shape: { kind: "path", d: chamferFramePath(116, 40, 8) },
              source: "legend-back-bevel",
            }),
            Text(() => label("ESC · BACK", "ESC · 返回"), {
              fontSize: 11,
              fontWeight: "bold",
              letterSpacing: 1.1,
              color: textPrimary,
              textWrap: "none",
            }),
          ],
        ),
    ),

    Show(
      () => onLockIn !== undefined,
      () =>
        Box(
          {
            position: "absolute",
            right: () => ui.viewport().safeArea.right + (compact() ? 22 : 36),
            bottom: () => ui.viewport().safeArea.bottom + 20,
            role: "button",
            focusable: true,
            label: () =>
              mode === "deploy"
                ? label("Lock In", "锁定出战")
                : label("Confirm Legend", "确认干员"),
            width: 244,
            height: 50,
            align: "center",
            justify: "center",
            hoverStyle: { scale: 1.03 },
            pressStyle: { scale: 0.97 },
            transition: { duration: 0.12, ease: "cubicOut" },
            focusStyle: { outlineWidth: 2, outlineColor: "#ffffff" },
            onPress: triggerLockIn,
          },
          [
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: mode === "deploy" ? 0xffe8442a : 0xfff6c644,
              shape: { kind: "path", d: slantedPlatePath(244, 50, 14) },
              source: "legend-lock-in-plate",
            }),
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: 0x55ffffff,
              strokeWidth: 1,
              shape: { kind: "path", d: slantedPlatePath(244, 50, 14) },
              source: "legend-lock-in-bevel",
            }),
            Text(
              () =>
                mode === "deploy"
                  ? label(
                      `LOCK IN · ${currentLegend().name}`,
                      `锁定出战 · ${currentLegend().cnName}`,
                    )
                  : label(
                      `SELECT · ${currentLegend().name}`,
                      `选定干员 · ${currentLegend().cnName}`,
                    ),
              {
                fontSize: 15,
                fontWeight: "bold",
                italic: true,
                color: mode === "deploy" ? "#ffffff" : "#090d14",
                letterSpacing: 1.2,
                textWrap: "none",
              },
            ),
          ],
        ),
    ),

    // Lock-in crisp kinetic flash accent
    Box({
      position: "absolute",
      inset: 0,
      background: vermilion,
      opacity: flashBurst,
      transition: { duration: 0.24, ease: "quadOut" },
      hit: "ignoreAll",
    }),
  ];

  if (mode === "lobby") {
    return Box(
      {
        position: "absolute",
        inset: 0,
        hit: "ignoreSelf",
        enter: { opacity: 0, transition: { duration: 0.16, ease: "cubicOut" } },
      },
      stageContent,
    );
  }

  return FocusScope(
    {
      role: "dialog",
      label: () => label("Legend Select", "选择传奇干员"),
      position: "absolute",
      inset: 0,
      hit: "ignoreSelf",
      wrapFocus: true,
      enter: { opacity: 0, transition: { duration: 0.18, ease: "cubicOut" } },
      exit: { opacity: 0, transition: "fast" },
      onBack: () => {
        onBack?.();
        return true;
      },
    },
    stageContent,
  );
}
