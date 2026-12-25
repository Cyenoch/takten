import type { EntityId, World } from "@takten/ecs";
import {
  Box,
  Column,
  FocusScope,
  For,
  Image,
  Row,
  Show,
  Text,
  Vector,
  onCleanup,
  pollStore,
  signal,
  useUi,
  type Color,
  type LinearGradient,
  type UiChild,
} from "@takten/ui";
import { legendById, legendForSlot, selectedLegend } from "../legends";
import { Match, Member, Squad } from "../match";
import {
  CHAMPION_CREST_TEXTURE,
  WORDMARK_TEXTURE,
  chamferFramePath,
  diamondBadgePath,
  roleBannerFor,
  slantedPlatePath,
} from "./icons";
import {
  amber,
  championGold,
  clock,
  crimson,
  edgeBevel,
  ice,
  safeBounds,
  textMuted,
  textPrimary,
  vermilion,
  type PanelController,
  type Prompts,
  type RoyaleUiCommands,
} from "./shared";

export interface SummaryMemberStats {
  readonly actor: number;
  readonly kills: number;
  readonly knocks: number;
  readonly assists: number;
  readonly damage: number;
  readonly survivalSteps: number;
  readonly revives?: number;
}

export type SettlementState = "confirmed" | "pending" | "failed";

export interface RoyaleSummaryView {
  readonly match: number;
  readonly status: "eliminated" | "champion" | "draw";
  readonly placement: number;
  readonly totalSquads: number;
  readonly settledAt: number;
  readonly settlement: SettlementState;
  readonly settlementMessage?: string;
  readonly members: readonly SummaryMemberStats[];
}

export interface RoyaleSummaryOptions {
  readonly world: World;
  readonly match: () => EntityId;
  readonly actor: () => EntityId;
  readonly prompts: Prompts;
  readonly panels?: PanelController;
  readonly commands: RoyaleUiCommands;
  /** Optional external summary source (e.g. `lifecycle.summary(owner)` + server settlement status). */
  readonly summary?: () => RoyaleSummaryView | undefined;
  /** Optional per-actor revive counts tracked outside `Member`. */
  readonly revivesOf?: (actorId: number) => number;
  /** Optional callback to open Death Recap from the Squad Eliminated overlay. */
  readonly onOpenRecap?: () => void;
}

/**
 * Reads frozen squad placement and per-member cumulative statistics directly from the Arena when
 * the local squad has settled (`eliminated`, `champion`, or `draw`).
 */
export function sampleSummaryFromWorld(
  world: World,
  matchEntity: EntityId,
  localActor: EntityId,
  revivesOf?: (actorId: number) => number,
): RoyaleSummaryView | undefined {
  if (
    !matchEntity ||
    !world.isAlive(matchEntity) ||
    !world.has(matchEntity, Match) ||
    !localActor ||
    !world.isAlive(localActor) ||
    !world.has(localActor, Member)
  ) {
    return undefined;
  }
  const matchComp = world.get(matchEntity, Match);
  const localMember = world.get(localActor, Member);
  const squadEntity = localMember.squad;
  if (!squadEntity || !world.isAlive(squadEntity) || !world.has(squadEntity, Squad)) {
    return undefined;
  }
  const squad = world.get(squadEntity, Squad);
  if (squad.status === "competing") return undefined;

  const distinctSquads = new Set<EntityId>();
  const members: SummaryMemberStats[] = [];
  for (const entity of matchComp.roster) {
    if (!entity || !world.isAlive(entity) || !world.has(entity, Member)) continue;
    const m = world.get(entity, Member);
    if (m.squad) distinctSquads.add(m.squad);
    if (m.squad === squadEntity) {
      members.push({
        actor: m.actor,
        kills: m.kills,
        knocks: m.knocks,
        assists: m.assists,
        damage: m.damage,
        survivalSteps: m.survivalSteps,
        revives: revivesOf ? revivesOf(m.actor) : m.revives,
      });
    }
  }
  members.sort((a, b) => a.actor - b.actor);

  return {
    match: matchComp.id,
    status: squad.status,
    placement: squad.placement,
    totalSquads: matchComp.totalSquads || Math.max(1, distinctSquads.size),
    settledAt: squad.settledAt,
    settlement: "confirmed",
    members,
  };
}

/**
 * Task 8.5 post-match Squad Eliminated, Champion, and Draw summary overlay showing placement,
 * both Duos members' stats (damage, kills, knocks, assists, revives, survival), pending-settlement
 * feedback, optional Death Recap toggle, and one-click Play Again & Return to Lobby actions.
 */
export function royaleSummaryOverlay(options: RoyaleSummaryOptions): UiChild {
  const { world, match, actor, prompts, panels, commands, summary, revivesOf, onOpenRecap } =
    options;
  const { label } = prompts;
  const ui = useUi();

  // Per-match one-shot dispatch latch: prevents double-clicks within one match while automatically
  // resetting on match ID change or returning to active play across 50+ consecutive rematches.
  const dispatched = signal<
    { readonly match: number; readonly action: "play_again" | "lobby" } | undefined
  >(undefined);

  const data = pollStore(() => {
    const ext = summary ? summary() : undefined;
    const resolved = ext ?? sampleSummaryFromWorld(world, match(), actor(), revivesOf);
    const localActorId =
      actor() && world.isAlive(actor()) && world.has(actor(), Member)
        ? world.getField(actor(), Member, "actor")
        : 0;
    return { view: resolved, localActorId };
  });

  // Synchronize panel ownership when the match summary opens/closes and clear stale dispatch state.
  onCleanup(
    ui.onFrame(() => {
      const view = data.view;
      if (!view) {
        if (dispatched.peek() !== undefined) dispatched.set(undefined);
        if (panels && panels.panel.peek() === "summary") {
          panels.close();
        }
        return;
      }
      const prev = dispatched.peek();
      if (prev && prev.match !== view.match) {
        dispatched.set(undefined);
      }
      if (panels) {
        const curPanel = panels.panel.peek();
        if (curPanel !== "summary" && curPanel !== "recap") {
          panels.open("summary");
        }
      }
    }),
  );

  const currentDispatched = () => {
    const entry = dispatched();
    const view = data.view;
    return entry && view && entry.match === view.match ? entry.action : undefined;
  };

  function triggerPlayAgain(): void {
    const view = data.view;
    if (!view || currentDispatched() !== undefined) return;
    dispatched.set({ match: view.match, action: "play_again" });
    panels?.close();
    commands.playAgain?.();
  }

  function triggerLobby(): void {
    const view = data.view;
    if (!view || currentDispatched() !== undefined) return;
    dispatched.set({ match: view.match, action: "lobby" });
    panels?.close();
    commands.returnToLobby?.();
  }

  // Hide summary backdrop while Death Recap is open so Recap stays unobstructed; closing Recap returns here.
  const visible = () => data.view !== undefined && panels?.panel() !== "recap";

  const backdropGrad: LinearGradient = {
    kind: "linear",
    angle: 180,
    stops: [
      { at: 0, color: "#0b1018ff" },
      { at: 0.5, color: "#070b11ff" },
      { at: 1, color: "#04070cff" },
    ],
  };

  return Show(visible, () => {
    const bounds = () => safeBounds(ui.viewport(), 16);
    const compact = () => ui.viewport().width < 940 || ui.viewport().height < 620;
    const fade = { opacity: 0, transition: "fast" as const };
    const isChampion = () => data.view?.status === "champion";
    const accent = () => {
      const st = data.view?.status;
      if (st === "champion") return championGold;
      if (st === "draw") return ice;
      return vermilion;
    };
    const accentNum = () => {
      const st = data.view?.status;
      if (st === "champion") return 0xfff6c644;
      if (st === "draw") return 0xff57e2ff;
      return 0xffe8442a;
    };
    const heading = () => {
      const st = data.view?.status;
      if (st === "champion") return label("CHAMPION", "最终胜利");
      if (st === "draw") return label("MATCH DRAW", "平局结算");
      return label("SQUAD ELIMINATED", "小队已被淘汰");
    };

    function statStripeRow(
      name: string,
      value: () => string,
      stripeIndex: number,
      valueColor: Color = textPrimary,
    ): UiChild {
      return Row(
        {
          width: "100%",
          height: 30,
          paddingX: 12,
          justify: "between",
          align: "center",
          background: stripeIndex % 2 === 0 ? "#ffffff16" : "#ffffff08",
          enter: { x: -16, opacity: 0, transition: { duration: 0.16, ease: "cubicOut" } },
        },
        [
          Text(name, {
            fontSize: 12,
            color: textPrimary,
            textWrap: "none",
          }),
          Text(value, {
            fontSize: 14,
            fontWeight: "bold",
            tabularNumbers: true,
            color: valueColor,
            textWrap: "none",
          }),
        ],
      );
    }

    return FocusScope(
      {
        role: "dialog",
        label: heading,
        position: "absolute",
        inset: 0,
        hit: "block",
        wrapFocus: true,
        background: backdropGrad,
        enter: fade,
        exit: fade,
      },
      () => [
        // Subtle background role/crest watermark matching apex-legends-match-summary.jpg
        Image({
          src: CHAMPION_CREST_TEXTURE,
          position: "absolute",
          left: () => Math.round(ui.viewport().width * 0.5 - 210),
          top: () => Math.round(ui.viewport().height * 0.5 - 210),
          width: 420,
          height: 420,
          fit: "contain",
          opacity: 0.08,
          hit: "ignoreAll",
        }),

        Column(
          {
            position: "absolute",
            left: () => bounds().left,
            right: () => bounds().left,
            top: () => bounds().top,
            bottom: () => bounds().bottom,
            justify: "between",
            paddingX: () => (compact() ? 8 : 24),
            paddingY: () => (compact() ? 8 : 16),
          },
          [
            // Top bar: Wordmark left · Centered MATCH SUMMARY / CHAMPION · Top-right SQUAD PLACED #X / N
            Row({ width: "100%", justify: "between", align: "start", gap: 12 }, [
              Image({
                src: WORDMARK_TEXTURE,
                width: 168,
                height: 63,
                fit: "contain",
              }),

              Column({ align: "center", gap: 2 }, [
                Row({ gap: 10, align: "center" }, [
                  Show(isChampion, () =>
                    Image({
                      src: CHAMPION_CREST_TEXTURE,
                      width: 40,
                      height: 40,
                      fit: "contain",
                    }),
                  ),
                  Text(heading, {
                    fontSize: compact() ? 24 : 34,
                    fontWeight: "bold",
                    italic: true,
                    letterSpacing: 2.2,
                    color: accent,
                    textShadow: { color: "#000000c8", y: 2 },
                  }),
                ]),
                Text(() => label("MATCH SUMMARY", "对局战绩总结"), {
                  fontSize: 11,
                  fontWeight: "bold",
                  letterSpacing: 1.8,
                  color: textMuted,
                }),
              ]),

              // Top-right slanted SQUAD PLACED plaque
              Box(
                {
                  width: 176,
                  height: 78,
                  align: "center",
                  justify: "center",
                  enter: { x: 20, opacity: 0, transition: { duration: 0.2, ease: "cubicOut" } },
                },
                [
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0xe6101620,
                    shape: { kind: "path", d: chamferFramePath(176, 78, 10) },
                    source: "summary-placed-fill",
                  }),
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: accentNum,
                    strokeWidth: 1.5,
                    shape: { kind: "path", d: chamferFramePath(176, 78, 10) },
                    source: "summary-placed-bevel",
                  }),
                  Column({ align: "center", gap: 1 }, [
                    Text(() => label("SQUAD PLACED", "小队排名"), {
                      fontSize: 10,
                      fontWeight: "bold",
                      letterSpacing: 1.2,
                      color: textMuted,
                    }),
                    Row({ gap: 4, align: "baseline" }, [
                      Text(() => `#${data.view?.placement ?? 1}`, {
                        fontSize: 32,
                        fontWeight: "bold",
                        italic: true,
                        tabularNumbers: true,
                        color: accent,
                      }),
                      Text(() => `/ ${data.view?.totalSquads ?? 1}`, {
                        fontSize: 14,
                        fontWeight: "bold",
                        tabularNumbers: true,
                        color: textMuted,
                      }),
                    ]),
                  ]),
                ],
              ),
            ]),

            // Optional pending / failed settlement banner
            Show(
              () => data.view?.settlement !== "confirmed",
              () =>
                Row({ width: "100%", justify: "center" }, [
                  Box(
                    {
                      paddingX: 16,
                      paddingY: 6,
                      background: data.view?.settlement === "failed" ? "#3b1216e0" : "#182433d8",
                    },
                    Text(
                      () =>
                        data.view?.settlementMessage ??
                        (data.view?.settlement === "failed"
                          ? label(
                              "Result sync failed — local stats shown",
                              "战绩同步失败，显示本地数据",
                            )
                          : label("Syncing match result...", "正在同步战绩结算...")),
                      {
                        fontSize: 12,
                        fontWeight: "bold",
                        color: () => (data.view?.settlement === "failed" ? crimson : amber),
                      },
                    ),
                  ),
                ]),
            ),

            // Center-stage Squad Breakdown (horizontal translucent Apex stripe rows, NO SaaS rounded cards!)
            Row(
              {
                width: "100%",
                justify: "center",
                align: "start",
                gap: compact() ? 14 : 28,
                wrap: true,
                stagger: 0.045,
              },
              For(
                () => data.view?.members ?? [],
                (memberSignal) => {
                  const isSelf = () => memberSignal().actor === data.localActorId;
                  const memberLegend = () =>
                    isSelf()
                      ? legendById(selectedLegend())
                      : legendForSlot(memberSignal().actor, false);
                  return Column(
                    {
                      width: () => (compact() ? 340 : 410),
                      gap: 8,
                    },
                    [
                      // Member Hero Header + Diamond Rank Crest + Portrait
                      Row({ width: "100%", justify: "between", align: "center", gap: 12 }, [
                        Row({ gap: 10, align: "center" }, [
                          Box(
                            {
                              width: 48,
                              height: 48,
                              overflow: "hidden",
                            },
                            [
                              Image({
                                src: () => roleBannerFor(memberLegend().role),
                                position: "absolute",
                                inset: 0,
                                width: 48,
                                height: 48,
                                fit: "cover",
                                opacity: 0.6,
                              }),
                              Image({
                                src: () => memberLegend().portrait,
                                position: "absolute",
                                inset: 0,
                                width: 48,
                                height: 48,
                                fit: "cover",
                              }),
                              Vector({
                                position: "absolute",
                                left: 0,
                                top: 0,
                                width: 0,
                                height: 0,
                                color: () => (isSelf() ? 0xfff6c644 : edgeBevel),
                                strokeWidth: 1.5,
                                shape: { kind: "path", d: chamferFramePath(48, 48, 6) },
                                source: "summary-portrait-frame",
                              }),
                            ],
                          ),
                          Column({ gap: 2 }, [
                            Row({ gap: 8, align: "center" }, [
                              Text(
                                () =>
                                  label(
                                    `Operator #${memberSignal().actor}`,
                                    `干员 #${memberSignal().actor}`,
                                  ),
                                {
                                  fontSize: 16,
                                  fontWeight: "bold",
                                  italic: true,
                                  color: () => (isSelf() ? championGold : ice),
                                },
                              ),
                              Text(
                                () => (isSelf() ? label("YOU", "本人") : label("PARTNER", "队友")),
                                {
                                  fontSize: 10,
                                  fontWeight: "bold",
                                  letterSpacing: 1.0,
                                  color: textMuted,
                                },
                              ),
                            ]),
                            Text(
                              () =>
                                `${label(memberLegend().name, memberLegend().cnName)} · ${label(memberLegend().roleEn, memberLegend().roleCn)}`,
                              {
                                fontSize: 10,
                                fontWeight: "bold",
                                letterSpacing: 1.0,
                                color: textMuted,
                              },
                            ),
                          ]),
                        ]),
                        // Diamond Kills Plaque (echoing Apex XP Diamond)
                        Box(
                          {
                            width: 48,
                            height: 48,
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
                              color: () => (isSelf() ? 0xe028130f : 0xe0121923),
                              shape: { kind: "path", d: diamondBadgePath(48) },
                              source: "summary-diamond-fill",
                            }),
                            Vector({
                              position: "absolute",
                              left: 0,
                              top: 0,
                              width: 0,
                              height: 0,
                              color: () => (isSelf() ? 0xffe8442a : edgeBevel),
                              strokeWidth: 1.5,
                              shape: { kind: "path", d: diamondBadgePath(48) },
                              source: "summary-diamond-bevel",
                            }),
                            Text(() => String(memberSignal().kills), {
                              fontSize: 16,
                              fontWeight: "bold",
                              tabularNumbers: true,
                              color: textPrimary,
                            }),
                          ],
                        ),
                      ]),

                      // Alternating Translucent Horizontal Stat Rows
                      Column({ width: "100%", stagger: 0.045 }, [
                        statStripeRow(
                          label("Damage", "伤害"),
                          () => String(memberSignal().damage),
                          0,
                          championGold,
                        ),
                        statStripeRow(
                          label("Kills", "淘汰"),
                          () => String(memberSignal().kills),
                          1,
                          vermilion,
                        ),
                        statStripeRow(
                          label("Knocks", "击倒"),
                          () => String(memberSignal().knocks),
                          2,
                        ),
                        statStripeRow(
                          label("Assists", "助攻"),
                          () => String(memberSignal().assists),
                          3,
                        ),
                        statStripeRow(
                          label("Revives", "救援"),
                          () => String(memberSignal().revives ?? 0),
                          4,
                          ice,
                        ),
                        statStripeRow(
                          label("Survival", "存活时间"),
                          () => clock(Math.floor(memberSignal().survivalSteps / 60)),
                          5,
                        ),
                      ]),
                    ],
                  );
                },
                { by: (m) => m.actor, animate: false },
              ),
            ),

            // Bottom Actions: Left RETURN TO LOBBY + DEATH RECAP · Right PLAY AGAIN Vermilion CTA
            Row({ width: "100%", justify: "between", align: "center", gap: 12, wrap: true }, [
              Row({ gap: 10, align: "center" }, [
                Box(
                  {
                    role: "button",
                    focusable: true,
                    disabled: () => currentDispatched() !== undefined,
                    label: () => label("Return to Lobby", "返回大厅"),
                    width: 186,
                    height: 44,
                    align: "center",
                    justify: "center",
                    opacity: () => (currentDispatched() !== undefined ? 0.5 : 1),
                    opacityMode: "cascade",
                    hoverStyle: { scale: 1.03 },
                    pressStyle: { scale: 0.97 },
                    transition: { duration: 0.12, ease: "cubicOut" },
                    focusStyle: { outlineWidth: 2, outlineColor: "#ffffff" },
                    onPress: triggerLobby,
                  },
                  [
                    Vector({
                      position: "absolute",
                      left: 0,
                      top: 0,
                      width: 0,
                      height: 0,
                      color: 0xd90b1017,
                      shape: { kind: "path", d: chamferFramePath(186, 44, 8) },
                      source: "summary-lobby-fill",
                    }),
                    Vector({
                      position: "absolute",
                      left: 0,
                      top: 0,
                      width: 0,
                      height: 0,
                      color: edgeBevel,
                      strokeWidth: 1,
                      shape: { kind: "path", d: chamferFramePath(186, 44, 8) },
                      source: "summary-lobby-bevel",
                    }),
                    Text(() => label("ESC · RETURN TO LOBBY", "ESC · 返回大厅"), {
                      fontSize: 12,
                      fontWeight: "bold",
                      letterSpacing: 1.0,
                      color: textPrimary,
                      textWrap: "none",
                    }),
                  ],
                ),
                Show(
                  () =>
                    data.view?.status === "eliminated" &&
                    (onOpenRecap !== undefined || panels !== undefined),
                  () =>
                    Box(
                      {
                        role: "button",
                        focusable: true,
                        label: () => label("Death Recap", "查看淘汰回顾"),
                        width: 156,
                        height: 44,
                        align: "center",
                        justify: "center",
                        hoverStyle: { scale: 1.03 },
                        pressStyle: { scale: 0.97 },
                        transition: { duration: 0.12, ease: "cubicOut" },
                        onPress: () => {
                          if (onOpenRecap) onOpenRecap();
                          else panels?.open("recap");
                        },
                      },
                      [
                        Vector({
                          position: "absolute",
                          left: 0,
                          top: 0,
                          width: 0,
                          height: 0,
                          color: 0xd917130a,
                          shape: { kind: "path", d: chamferFramePath(156, 44, 8) },
                          source: "summary-recap-fill",
                        }),
                        Vector({
                          position: "absolute",
                          left: 0,
                          top: 0,
                          width: 0,
                          height: 0,
                          color: 0x99f6c644,
                          strokeWidth: 1.2,
                          shape: { kind: "path", d: chamferFramePath(156, 44, 8) },
                          source: "summary-recap-bevel",
                        }),
                        Text(() => label("DEATH RECAP", "淘汰回顾"), {
                          fontSize: 12,
                          fontWeight: "bold",
                          letterSpacing: 1.0,
                          color: championGold,
                          textWrap: "none",
                        }),
                      ],
                    ),
                ),
              ]),

              Box(
                {
                  role: "button",
                  focusable: true,
                  autoFocus: true,
                  disabled: () => currentDispatched() !== undefined,
                  label: () => label("Play Again", "再来一局"),
                  width: 224,
                  height: 50,
                  align: "center",
                  justify: "center",
                  opacity: () => (currentDispatched() !== undefined ? 0.55 : 1),
                  opacityMode: "cascade",
                  hoverStyle: { scale: 1.03 },
                  pressStyle: { scale: 0.97 },
                  transition: { duration: 0.12, ease: "cubicOut" },
                  focusStyle: { outlineWidth: 2, outlineColor: "#ffffff", outlineOffset: 2 },
                  onPress: triggerPlayAgain,
                },
                [
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0xffe8442a,
                    shape: { kind: "path", d: slantedPlatePath(224, 50, 14) },
                    source: "summary-play-again-fill",
                  }),
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0x55ffffff,
                    strokeWidth: 1,
                    shape: { kind: "path", d: slantedPlatePath(224, 50, 14) },
                    source: "summary-play-again-bevel",
                  }),
                  Text(
                    () =>
                      currentDispatched() === "play_again"
                        ? label("DEPLOYING...", "正在部署...")
                        : label("PLAY AGAIN", "再来一局"),
                    {
                      fontSize: 16,
                      fontWeight: "bold",
                      italic: true,
                      letterSpacing: 1.4,
                      color: "#ffffff",
                      textWrap: "none",
                    },
                  ),
                ],
              ),
            ]),
          ],
        ),
      ],
    );
  });
}
