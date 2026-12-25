import {
  Box,
  Column,
  Image,
  Row,
  Show,
  Text,
  Vector,
  useUi,
  type LinearGradient,
  type RadialGradient,
  type UiChild,
} from "@takten/ui";
import { LEGENDS, legendById, type LegendSpec } from "../legends";
import { CHAMPION_CREST_TEXTURE, chamferFramePath, diamondBadgePath, roleBannerFor } from "./icons";
import {
  championGold,
  edgeBevelStrong,
  gold,
  textDim,
  textMuted,
  textPrimary,
  type Prompts,
} from "./shared";

export interface ChampionIntroData {
  readonly visible: boolean;
  readonly legend: LegendSpec;
  readonly squadTitle: string;
  readonly championName: string;
  readonly kills: number;
  readonly damage: number;
  readonly hotZoneName?: string;
}

export interface RoyaleChampionIntroOptions {
  readonly prompts: Prompts;
  readonly data: () => ChampionIntroData;
  readonly onSkip?: () => void;
}

const backdropGradient: LinearGradient = {
  kind: "linear",
  angle: 180,
  stops: [
    { at: 0, color: "#0e1520ff" },
    { at: 0.52, color: "#191214ff" },
    { at: 1, color: "#070a10ff" },
  ],
};

const arenaGlowGradient: RadialGradient = {
  kind: "radial",
  center: [0.5, 0.54],
  radius: 0.48,
  stops: [
    { at: 0, color: "#f6c64428" },
    { at: 0.52, color: "#e8442a12" },
    { at: 1, color: "#00000000" },
  ],
};

function bannerStatRow(labelText: string, valueText: () => string, isGold: boolean): UiChild {
  return Column(
    {
      width: "100%",
      paddingX: 10,
      paddingY: 7,
      gap: 2,
      borderTopWidth: 1,
      borderColor: isGold ? "#f6c64444" : "#ffffff1c",
    },
    [
      Text(labelText, {
        fontSize: 9,
        fontWeight: "bold",
        color: isGold ? championGold : textMuted,
        letterSpacing: 0.8,
        textWrap: "none",
      }),
      Text(valueText, {
        fontSize: 18,
        fontWeight: "bold",
        tabularNumbers: true,
        color: isGold ? championGold : textPrimary,
        textWrap: "none",
      }),
    ],
  );
}

/**
 * Full-screen Apex `"CHAMPION SQUAD"` showcase (Ref: `apex-legends-champion-squad.jpg`):
 * Top crest slam-in + 3 tall vertical 2-column split banners (left brushed-slate stat/diamond
 * plaque + right full-height Legend portrait over authored vertical role banner), center `#1`
 * Champion framed in luminous Champion Gold.
 */
export function royaleChampionIntro(options: RoyaleChampionIntroOptions): UiChild {
  const { prompts, data, onSkip } = options;
  const { label } = prompts;
  const ui = useUi();

  return Show(
    () => data().visible,
    () => {
      const compact = () => ui.viewport().width < 980 || ui.viewport().height < 640;
      const cardW = () => (compact() ? 228 : 284);
      const cardH = () => (compact() ? 290 : 356);

      const splitBanner = (
        slotIndex: 0 | 1 | 2,
        isCenter: boolean,
        bannerLegend: () => LegendSpec,
        tagText: () => string,
        rankValue: () => string,
        killsText: () => string,
        dmgText: () => string,
        zoneText: () => string,
      ): UiChild => {
        const w = cardW;
        const h = cardH;
        const enterX = slotIndex === 0 ? -36 : slotIndex === 2 ? 36 : 0;
        const enterScale = isCenter ? 1.16 : 1;
        return Box(
          {
            width: w,
            height: h,
            hit: "ignoreAll",
            enter: {
              x: enterX,
              scale: enterScale,
              opacity: 0,
              transition: { duration: isCenter ? 0.24 : 0.2, ease: "cubicOut" },
            },
          },
          [
            // Top Champion Trophy Tag on Center Banner
            Show(
              () => isCenter,
              () =>
                Row(
                  {
                    position: "absolute",
                    left: 8,
                    top: -34,
                    gap: 8,
                    align: "center",
                    hit: "ignoreAll",
                  },
                  [
                    Image({
                      src: CHAMPION_CREST_TEXTURE,
                      width: 34,
                      height: 34,
                      fit: "contain",
                    }),
                    Column({ gap: 0 }, [
                      Text(() => label("TOP RANKED", "上局冠军"), {
                        fontSize: 9,
                        fontWeight: "bold",
                        color: championGold,
                        letterSpacing: 1.0,
                      }),
                      Text(() => label("IN LAST MATCH", "高光小队"), {
                        fontSize: 9,
                        color: textPrimary,
                        letterSpacing: 0.8,
                      }),
                    ]),
                  ],
                ),
            ),

            // Outer chamfered frame
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: 0xf20a0e14,
              shape: () => ({ kind: "path", d: chamferFramePath(w(), h(), 8) }),
              source: `champ-banner-bg-${slotIndex}`,
            }),

            // 2-Column Split Interior (Left 44% brushed-slate stats, Right 56% role banner + portrait)
            Row({ position: "absolute", inset: 3, gap: 3, hit: "ignoreAll" }, [
              Column(
                {
                  width: "44%",
                  height: "100%",
                  justify: "between",
                  background: "#0d121ae8",
                  paddingTop: 10,
                },
                [
                  Column({ width: "100%", align: "center", gap: 10 }, [
                    Text(tagText, {
                      fontSize: 11,
                      fontWeight: "bold",
                      color: isCenter ? championGold : textPrimary,
                      letterSpacing: 0.8,
                      textWrap: "none",
                    }),
                    // Diamond Rank Crest
                    Box(
                      {
                        width: 52,
                        height: 52,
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
                          color: isCenter ? 0xeb1b1508 : 0xe0151c26,
                          shape: { kind: "path", d: diamondBadgePath(52) },
                          source: `champ-rank-fill-${slotIndex}`,
                        }),
                        Vector({
                          position: "absolute",
                          left: 0,
                          top: 0,
                          width: 0,
                          height: 0,
                          color: isCenter ? 0xfff6c644 : 0x99d8e2eb,
                          strokeWidth: 1.5,
                          shape: { kind: "path", d: diamondBadgePath(52) },
                          source: `champ-rank-stroke-${slotIndex}`,
                        }),
                        Text(rankValue, {
                          fontSize: 16,
                          fontWeight: "bold",
                          tabularNumbers: true,
                          color: textPrimary,
                        }),
                      ],
                    ),
                    // Secondary micro-emblem diamonds
                    Row({ gap: 6, align: "center" }, [
                      Vector({
                        width: 18,
                        height: 18,
                        color: isCenter ? 0x55f6c644 : 0x33ffffff,
                        shape: { kind: "path", d: diamondBadgePath(18) },
                        source: `champ-badge-a-${slotIndex}`,
                      }),
                      Vector({
                        width: 18,
                        height: 18,
                        color: isCenter ? 0x55f6c644 : 0x33ffffff,
                        shape: { kind: "path", d: diamondBadgePath(18) },
                        source: `champ-badge-b-${slotIndex}`,
                      }),
                    ]),
                  ]),
                  Column({ width: "100%" }, [
                    bannerStatRow(label("KILLS", "淘汰"), killsText, isCenter),
                    bannerStatRow(label("DAMAGE", "伤害"), dmgText, isCenter),
                    bannerStatRow(label("DROP ZONE", "空降热点"), zoneText, isCenter),
                  ]),
                ],
              ),
              Box(
                {
                  width: "56%",
                  height: "100%",
                  overflow: "hidden",
                  background: "#070a0f",
                },
                [
                  Image({
                    src: () => roleBannerFor(bannerLegend().role),
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    fit: "cover",
                    opacity: 0.72,
                  }),
                  Image({
                    src: () => bannerLegend().portrait,
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    fit: "cover",
                  }),
                  Box(
                    {
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: 0,
                      paddingX: 8,
                      paddingY: 5,
                      background: "#06090ed8",
                      align: "end",
                    },
                    Text(() => label(bannerLegend().name, bannerLegend().cnName), {
                      fontSize: 11,
                      fontWeight: "bold",
                      italic: true,
                      letterSpacing: 1.0,
                      color: isCenter ? championGold : textPrimary,
                      textWrap: "none",
                    }),
                  ),
                ],
              ),
            ]),

            // Luminous Champion Gold or Titanium outer chamfer border
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: isCenter ? 0xfff6c644 : edgeBevelStrong,
              strokeWidth: isCenter ? 2.4 : 1.2,
              shape: () => ({ kind: "path", d: chamferFramePath(w(), h(), 8) }),
              source: `champ-banner-border-${slotIndex}`,
            }),
          ],
        );
      };

      const wingLeft = () => {
        const idx = LEGENDS.findIndex((l) => l.id === data().legend.id);
        return LEGENDS[(idx + 1) % LEGENDS.length]!;
      };
      const wingRight = () => {
        const idx = LEGENDS.findIndex((l) => l.id === data().legend.id);
        return LEGENDS[(idx + 2) % LEGENDS.length]!;
      };

      return Box(
        {
          position: "absolute",
          inset: 0,
          align: "center",
          justify: "center",
          background: backdropGradient,
          hit: "ignoreAll",
          enter: { opacity: 0, transition: { duration: 0.2, ease: "cubicOut" } },
          exit: { opacity: 0, transition: "fast" },
        },
        [
          // Warm ember-gold center spotlight behind the #1 Champion banner
          Box({
            position: "absolute",
            inset: 0,
            background: arenaGlowGradient,
            hit: "ignoreAll",
          }),

          // Subtle oversized crest watermark (absolute-positioned so it never pushes flex flow)
          Image({
            src: CHAMPION_CREST_TEXTURE,
            position: "absolute",
            left: () => Math.round(ui.viewport().width * 0.5 - 180),
            top: () => Math.round(ui.viewport().height * 0.5 - 180),
            width: 360,
            height: 360,
            fit: "contain",
            opacity: 0.08,
            hit: "ignoreAll",
          }),

          Column(
            {
              width: "100%",
              height: "100%",
              align: "center",
              justify: "center",
              gap: compact() ? 6 : 8,
              paddingTop: () => ui.viewport().safeArea.top + (compact() ? 8 : 10),
              paddingBottom: () => ui.viewport().safeArea.bottom + (compact() ? 8 : 10),
              paddingX: 20,
              hit: "ignoreAll",
            },
            [
              // Top Title Header with glowing Champion Crest emblem
              Column({ align: "center", gap: 3 }, [
                Image({
                  src: CHAMPION_CREST_TEXTURE,
                  width: compact() ? 36 : 42,
                  height: compact() ? 36 : 42,
                  fit: "contain",
                  enter: {
                    scale: 1.24,
                    opacity: 0,
                    transition: { duration: 0.24, ease: "cubicOut" },
                  },
                }),
                Text(() => label("INTRODUCING YOUR CHAMPION", "隆重介绍本局冠军小队"), {
                  fontSize: 11,
                  fontWeight: "bold",
                  letterSpacing: 2.2,
                  color: textMuted,
                  textWrap: "none",
                }),
                Text(() => label("CHAMPION SQUAD", "冠军小队"), {
                  fontSize: compact() ? 26 : 34,
                  fontWeight: "bold",
                  italic: true,
                  letterSpacing: 2.6,
                  color: gold,
                  textShadow: { color: "#000000c8", y: 2 },
                  textWrap: "none",
                }),
              ]),

              // 3 Tall Vertical Split Banners (staggered)
              Row(
                {
                  marginTop: compact() ? 40 : 50,
                  marginBottom: compact() ? 4 : 8,
                  gap: compact() ? 14 : 26,
                  align: "center",
                  justify: "center",
                  stagger: 0.09,
                },
                [
                  splitBanner(
                    0,
                    false,
                    wingLeft,
                    () => `[${wingLeft().name}]`,
                    () => "08",
                    () => String(Math.max(1, data().kills - 2)),
                    () => String(Math.max(420, data().damage - 640)),
                    () => data().hotZoneName ?? label("BASIN", "水库"),
                  ),
                  splitBanner(
                    1,
                    true,
                    () => data().legend,
                    () => `[${data().championName}]`,
                    () => "12",
                    () => String(data().kills),
                    () => String(data().damage),
                    () => data().hotZoneName ?? label("HYDRO BASIN", "蓄水谷"),
                  ),
                  splitBanner(
                    2,
                    false,
                    wingRight,
                    () => `[${wingRight().name}]`,
                    () => "30",
                    () => String(Math.max(2, data().kills - 1)),
                    () => String(Math.max(680, data().damage - 390)),
                    () => data().hotZoneName ?? label("BASIN", "水库"),
                  ),
                ],
              ),

              // Bottom Champion Slayer Bonus footer
              Column({ align: "center", gap: 2 }, [
                Text(() => label("500 XP", "500 XP"), {
                  fontSize: 18,
                  fontWeight: "bold",
                  italic: true,
                  color: championGold,
                  textWrap: "none",
                }),
                Row({ gap: 10, align: "center" }, [
                  Text(() => label("CHAMPION SLAYER BONUS", "终结冠军额外悬赏"), {
                    fontSize: 12,
                    fontWeight: "bold",
                    letterSpacing: 1.4,
                    color: textPrimary,
                    textWrap: "none",
                  }),
                  Show(
                    () => onSkip !== undefined,
                    () =>
                      Text(() => label("CARRIER LAUNCH IMMINENT", "即将登机跳伞"), {
                        fontSize: 11,
                        fontWeight: "bold",
                        color: textDim,
                        textWrap: "none",
                      }),
                  ),
                ]),
              ]),
            ],
          ),
        ],
      );
    },
  );
}

/** Deterministic Champion presentation record derived from current match seed & Legend roster. */
export function resolveChampionIntro(
  seed: number,
  localLegendId: LegendSpec["id"],
  hotZoneName?: string,
  visible = true,
): ChampionIntroData {
  const idx = Math.abs(seed) % 4;
  const fallback = legendById(["kestrel", "warden", "bastion", "ranger"][idx]);
  const legend = legendById(localLegendId === fallback.id ? localLegendId : fallback.id);
  const squadTag = ((Math.abs(seed) % 14) + 2).toString().padStart(2, "0");
  return {
    visible,
    legend,
    squadTitle: `APEX CHAMPION SQUAD · #${squadTag}`,
    championName: legend.name,
    kills: 5 + (Math.abs(seed) % 9),
    damage: 1480 + (Math.abs(seed * 37) % 1450),
    hotZoneName,
  };
}
