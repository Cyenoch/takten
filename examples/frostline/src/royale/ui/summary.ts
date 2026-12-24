import type { EntityId, World } from "@takten/ecs";
import {
  Box,
  Column,
  FocusScope,
  For,
  Row,
  Show,
  Text,
  onCleanup,
  pollStore,
  signal,
  useUi,
  type Color,
  type UiChild,
} from "@takten/ui";
import { Match, Member, Squad } from "../match";
import {
  amber,
  cardBg,
  clock,
  crimson,
  gold,
  ice,
  lime,
  safeBounds,
  strongBorder,
  subtleBorder,
  sunkenBg,
  surfaceBg,
  textMuted,
  textPrimary,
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

  return Show(visible, () => {
    const bounds = () => safeBounds(ui.viewport(), 16);
    const fade = { opacity: 0, transition: "fast" as const };
    const accent = () => {
      const st = data.view?.status;
      if (st === "champion") return lime;
      if (st === "draw") return ice;
      return crimson;
    };
    const heading = () => {
      const st = data.view?.status;
      if (st === "champion") return label("CHAMPION", "最终胜利");
      if (st === "draw") return label("MATCH DRAW", "平局结算");
      return label("SQUAD ELIMINATED", "小队已被淘汰");
    };

    function statCell(name: string, value: () => string, color: Color = textPrimary) {
      return Column({ align: "start", gap: 2, minWidth: 68 }, [
        Text(value, {
          fontSize: 18,
          fontWeight: "bold",
          tabularNumbers: true,
          color,
        }),
        Text(name, { fontSize: 11, color: textMuted }),
      ]);
    }

    return FocusScope(
      {
        role: "dialog",
        label: heading,
        position: "absolute",
        inset: 0,
        hit: "block",
        wrapFocus: true,
        align: "center",
        justify: "center",
        background: "#020b18e6",
        enter: fade,
        exit: fade,
      },
      () =>
        Column(
          {
            width: () => Math.min(720, bounds().width),
            maxHeight: () => bounds().height,
            padding: 20,
            gap: 16,
            radius: 10,
            background: surfaceBg,
            borderWidth: 1.5,
            borderColor: accent,
          },
          [
            Row({ width: "100%", justify: "between", align: "center", gap: 12 }, [
              Column({ align: "start", gap: 4 }, [
                Text(heading, {
                  fontSize: 30,
                  fontWeight: "bold",
                  italic: true,
                  color: accent,
                  letterSpacing: 1.4,
                }),
                Row({ gap: 8, align: "baseline" }, [
                  Text(() => `#${data.view?.placement ?? 1}`, {
                    fontSize: 36,
                    fontWeight: "bold",
                    italic: true,
                    tabularNumbers: true,
                    color: textPrimary,
                  }),
                  Text(() => `/ ${data.view?.totalSquads ?? 1} ${label("Squads", "支小队")}`, {
                    fontSize: 14,
                    fontWeight: "bold",
                    color: textMuted,
                  }),
                ]),
              ]),
              Show(
                () => data.view?.settlement !== "confirmed",
                () =>
                  Box(
                    {
                      paddingX: 10,
                      paddingY: 6,
                      radius: 5,
                      background: () =>
                        data.view?.settlement === "failed" ? "#4a171ee6" : "#1b2f47e6",
                      borderWidth: 1,
                      borderColor: () => (data.view?.settlement === "failed" ? crimson : amber),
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
              ),
            ]),

            Row(
              { width: "100%", gap: 12, wrap: true },
              For(
                () => data.view?.members ?? [],
                (memberSignal) => {
                  const isSelf = () => memberSignal().actor === data.localActorId;
                  return Column(
                    {
                      grow: 1,
                      minWidth: 260,
                      padding: 12,
                      gap: 10,
                      radius: 6,
                      background: cardBg,
                      borderWidth: 1,
                      borderColor: () => (isSelf() ? lime : subtleBorder),
                    },
                    [
                      Row({ justify: "between", align: "center", width: "100%" }, [
                        Text(
                          () =>
                            label(
                              `Operator #${memberSignal().actor}`,
                              `干员 #${memberSignal().actor}`,
                            ),
                          {
                            fontSize: 15,
                            fontWeight: "bold",
                            color: () => (isSelf() ? lime : ice),
                          },
                        ),
                        Text(() => (isSelf() ? label("YOU", "本人") : label("PARTNER", "队友")), {
                          fontSize: 11,
                          fontWeight: "bold",
                          color: textMuted,
                        }),
                      ]),
                      Row({ width: "100%", gap: 12, wrap: true }, [
                        statCell(
                          label("Damage", "伤害"),
                          () => String(memberSignal().damage),
                          gold,
                        ),
                        statCell(label("Kills", "淘汰"), () => String(memberSignal().kills), lime),
                        statCell(label("Knocks", "击倒"), () => String(memberSignal().knocks)),
                        statCell(label("Assists", "助攻"), () => String(memberSignal().assists)),
                        statCell(
                          label("Revives", "救援"),
                          () => String(memberSignal().revives ?? 0),
                          ice,
                        ),
                        statCell(label("Survival", "存活时间"), () =>
                          clock(Math.floor(memberSignal().survivalSteps / 60)),
                        ),
                      ]),
                    ],
                  );
                },
                { by: (m) => m.actor, animate: false },
              ),
            ),

            Row({ width: "100%", justify: "between", align: "center", gap: 10, wrap: true }, [
              Row({ gap: 10 }, [
                Row(
                  {
                    role: "button",
                    focusable: true,
                    autoFocus: true,
                    disabled: () => currentDispatched() !== undefined,
                    label: () => label("Play Again", "再来一局"),
                    height: 46,
                    paddingX: 20,
                    align: "center",
                    justify: "center",
                    radius: 6,
                    background: lime,
                    opacity: () => (currentDispatched() !== undefined ? 0.55 : 1),
                    opacityMode: "cascade",
                    hoverStyle: { background: "#e5ff75" },
                    focusStyle: { outlineWidth: 2, outlineColor: "#ffffff", outlineOffset: 2 },
                    onPress: triggerPlayAgain,
                  },
                  Text(
                    () =>
                      currentDispatched() === "play_again"
                        ? label("STARTING...", "正在进入...")
                        : label("PLAY AGAIN", "再来一局"),
                    { fontSize: 15, fontWeight: "bold", italic: true, color: "#081726" },
                  ),
                ),
                Row(
                  {
                    role: "button",
                    focusable: true,
                    disabled: () => currentDispatched() !== undefined,
                    label: () => label("Return to Lobby", "返回大厅"),
                    height: 46,
                    paddingX: 18,
                    align: "center",
                    justify: "center",
                    radius: 6,
                    background: sunkenBg,
                    borderWidth: 1,
                    borderColor: strongBorder,
                    opacity: () => (currentDispatched() !== undefined ? 0.55 : 1),
                    opacityMode: "cascade",
                    hoverStyle: { borderColor: lime, color: lime },
                    focusStyle: { borderColor: lime, outlineWidth: 2, outlineColor: "#ffffff" },
                    onPress: triggerLobby,
                  },
                  Text(label("RETURN TO LOBBY", "返回大厅"), {
                    fontSize: 14,
                    fontWeight: "bold",
                    color: textPrimary,
                  }),
                ),
              ]),
              Show(
                () =>
                  data.view?.status === "eliminated" &&
                  (onOpenRecap !== undefined || panels !== undefined),
                () =>
                  Row(
                    {
                      role: "button",
                      focusable: true,
                      label: () => label("Death Recap", "查看淘汰回顾"),
                      height: 42,
                      paddingX: 14,
                      align: "center",
                      justify: "center",
                      radius: 6,
                      background: cardBg,
                      borderWidth: 1,
                      borderColor: gold,
                      hoverStyle: { borderColor: lime },
                      onPress: () => {
                        if (onOpenRecap) onOpenRecap();
                        else panels?.open("recap");
                      },
                    },
                    Text(label("DEATH RECAP", "淘汰回顾"), {
                      fontSize: 13,
                      fontWeight: "bold",
                      color: gold,
                    }),
                  ),
              ),
            ]),
          ],
        ),
    );
  });
}
