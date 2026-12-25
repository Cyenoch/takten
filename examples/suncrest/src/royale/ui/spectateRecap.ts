import { evo } from "@project/tables";
import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import type { TablesApi } from "@takten/tables";
import {
  Box,
  Column,
  FocusScope,
  For,
  Image,
  Row,
  Scroll,
  Show,
  Text,
  Vector,
  computed,
  onCleanup,
  pollStore,
  signal,
  untrack,
  useUi,
  watch,
  type Color,
  type FocusShortcuts,
  type UiChild,
} from "@takten/ui";
import { reserves } from "../arsenal";
import { weaponStats } from "../attachments";
import { DamageRecap } from "../events";
import { Inventory, Shield, Weapon } from "../items";
import { actorCallsign, legendForSlot } from "../legends";
import { Life, Match, Member, Ring, Squad } from "../match";
import { slantedPlatePath } from "./icons";
import { royaleRecoveryRing } from "./recoveryRing";
import {
  amber,
  ammoColor,
  clock,
  crimson,
  gold,
  ice,
  itemLabel,
  lime,
  safeBounds,
  textMuted,
  textPrimary,
  tierColor,
  type PanelController,
  type Prompts,
  type RoyaleCueHooks,
  type RoyaleUiCommands,
} from "./shared";

export { royaleRecoveryRing, type RoyaleRecoveryRingOptions } from "./recoveryRing";

export interface RecapEntryView {
  readonly other: number | null;
  readonly direction: "incoming" | "outgoing";
  readonly cause: string;
  readonly zone: string;
  readonly damage: number;
  readonly hits: number;
  readonly head: number;
  readonly body: number;
}

export interface RecapPageView {
  readonly life: number;
  readonly total: number;
  readonly incoming: number;
  readonly outgoing: number;
  readonly entries: readonly RecapEntryView[];
}

export interface SpectatedWeaponView {
  readonly slot: "primary" | "secondary";
  readonly gunId: string;
  readonly name: string;
  readonly loaded: number;
  readonly magazine: number;
  readonly ammoFamily: "light" | "heavy" | "shells" | "sniper";
  readonly reserves: number;
  readonly active: boolean;
}

export interface SpectateSnapshot {
  readonly spectating: boolean;
  readonly localLife: number;
  readonly localPhase: "alive" | "downed" | "eliminated" | "respawning";
  readonly partnerEntity: EntityId | undefined;
  readonly partnerActor: number;
  readonly partnerPhase: "alive" | "downed" | "eliminated" | "respawning";
  readonly health: number;
  readonly downedHealth: number;
  readonly bleedOutSec: number;
  readonly evoLevel: number;
  readonly evoCharge: number;
  readonly evoMax: number;
  readonly weapons: readonly (SpectatedWeaponView | undefined)[];
  readonly aliveCombatants: number;
  readonly aliveSquads: number;
  readonly ringPhase: "pending" | "waiting" | "closing" | "final";
  readonly ringRound: number;
  readonly ringSec: number;
}

export interface RoyaleSpectateRecapOptions {
  readonly app?: App;
  readonly world: World;
  readonly tables: TablesApi;
  readonly match: () => EntityId;
  readonly actor: () => EntityId;
  readonly step: () => number;
  readonly prompts: Prompts;
  readonly panels: PanelController;
  readonly commands?: RoyaleUiCommands;
  readonly cues?: RoyaleCueHooks;
  /** Optional custom paged recap reader (e.g. `lifecycle.recap(...)` or server page). */
  readonly readRecap?: (life: number, offset: number) => RecapPageView | undefined;
  /** Visibility predicate for local ECS recap reads when `readRecap` is omitted. */
  readonly disclose?: (otherActor: number) => boolean;
}

export const RECAP_PAGE_SIZE = 32;

/** Local ECS reader matching `recap.ts`'s paged damage recap shape. */
export function readLocalRecap(
  world: World,
  actorId: number,
  life: number,
  disclose: (other: number) => boolean = () => true,
  offset = 0,
): RecapPageView {
  const entries: RecapEntryView[] = [];
  let incoming = 0;
  let outgoing = 0;
  let total = 0;
  const rows = world.query(DamageRecap);
  rows.each((_entity, row) => {
    if (row.actor !== actorId || row.life !== life) return;
    if (row.direction === "incoming") incoming += row.damage;
    else outgoing += row.damage;
    if (total++ < offset || entries.length >= RECAP_PAGE_SIZE) return;
    entries.push({
      other: row.other === 0 || disclose(row.other) ? row.other : null,
      direction: row.direction,
      cause: row.cause,
      zone: row.zone,
      damage: row.damage,
      hits: row.hits,
      head: row.zone === "head" ? row.hits : 0,
      body: row.zone === "head" || row.zone === "none" ? 0 : row.hits,
    });
  });
  return { life, total, incoming, outgoing, entries };
}

/**
 * Samples live Duos partner state, squad/combatant alive counts, and ring timer directly from the
 * committed ECS World so spectating stays accurate across recap toggles and reconnect restores.
 */
export function sampleSpectateState(
  world: World,
  tables: TablesApi,
  matchEntity: EntityId,
  localActor: EntityId,
  step: number,
): SpectateSnapshot {
  const empty: SpectateSnapshot = {
    spectating: false,
    localLife: 1,
    localPhase: "alive",
    partnerEntity: undefined,
    partnerActor: 0,
    partnerPhase: "eliminated",
    health: 0,
    downedHealth: 0,
    bleedOutSec: 0,
    evoLevel: 0,
    evoCharge: 0,
    evoMax: 0,
    weapons: [undefined, undefined],
    aliveCombatants: 0,
    aliveSquads: 0,
    ringPhase: "pending",
    ringRound: 0,
    ringSec: 0,
  };
  if (
    !matchEntity ||
    !world.isAlive(matchEntity) ||
    !world.has(matchEntity, Match) ||
    !localActor ||
    !world.isAlive(localActor) ||
    !world.has(localActor, Member) ||
    !world.has(localActor, Life)
  ) {
    return empty;
  }

  const localMember = world.get(localActor, Member);
  const localLifeComp = world.get(localActor, Life);
  const squadStatus =
    localMember.squad && world.isAlive(localMember.squad) && world.has(localMember.squad, Squad)
      ? world.getField(localMember.squad, Squad, "status")
      : "eliminated";
  const spectating =
    squadStatus === "competing" &&
    (localMember.controller === "observer" || localLifeComp.phase === "eliminated");

  const match = world.get(matchEntity, Match);
  const roster = match.roster;
  let aliveCombatants = 0;
  const standingSquads = new Set<EntityId>();
  let partnerEntity: EntityId | undefined;
  let partnerFallback: EntityId | undefined;

  for (const entity of roster) {
    if (
      !entity ||
      !world.isAlive(entity) ||
      !world.has(entity, Life) ||
      !world.has(entity, Member)
    ) {
      continue;
    }
    const phase = world.getField(entity, Life, "phase");
    const squad = world.getField(entity, Member, "squad");
    if (phase === "alive" || phase === "downed") aliveCombatants++;
    if (phase === "alive") standingSquads.add(squad);
    if (entity !== localActor && squad === localMember.squad) {
      if (phase === "alive") partnerEntity = entity;
      else if (phase === "downed" && !partnerFallback) partnerFallback = entity;
    }
  }
  if (match.totalSquads) aliveCombatants = match.alive;
  const target = partnerEntity ?? partnerFallback;

  let ringPhase: SpectateSnapshot["ringPhase"] = "pending";
  let ringRound = 0;
  let ringSec = 0;
  if (world.has(matchEntity, Ring)) {
    const ring = world.get(matchEntity, Ring);
    ringPhase = ring.phase;
    ringRound = ring.round;
    ringSec =
      ring.phase === "waiting" || ring.phase === "closing"
        ? Math.max(0, Math.ceil((ring.until - step) / 60))
        : 0;
  }

  if (!target) {
    return {
      ...empty,
      spectating,
      localLife: localLifeComp.life,
      localPhase: localLifeComp.phase,
      aliveCombatants,
      aliveSquads: match.totalSquads ? match.standing : standingSquads.size,
      ringPhase,
      ringRound,
      ringSec,
    };
  }

  const pLife = world.get(target, Life);
  const pMember = world.get(target, Member);
  let evoLevel = 0;
  let evoCharge = 0;
  let evoMax = 0;
  const gunViews: (SpectatedWeaponView | undefined)[] = [undefined, undefined];

  if (world.has(target, Inventory)) {
    const kit = world.get(target, Inventory);
    if (kit.evo && world.has(kit.evo, Shield)) {
      const shield = world.get(kit.evo, Shield);
      const row = tables.tryGet(evo, shield.item);
      if (row) {
        evoLevel = row.level;
        evoCharge = shield.charge;
        evoMax = row.hp;
      }
    }
    for (let i = 0; i < 2; i++) {
      const gunId = kit.guns[i]!;
      if (!gunId || !world.has(gunId, Weapon)) continue;
      const gun = world.get(gunId, Weapon);
      if (gun.gun === "none") continue;
      const stats = weaponStats(tables, gun);
      const slot = i === 0 ? "primary" : "secondary";
      gunViews[i] = {
        slot,
        gunId: gun.gun,
        name: stats.name,
        loaded: gun.loaded,
        magazine: stats.magazine,
        ammoFamily: stats.ammo as "light" | "heavy" | "shells" | "sniper",
        reserves: reserves(kit, stats.ammo),
        active: kit.active === slot,
      };
    }
  }

  return {
    spectating,
    localLife: localLifeComp.life,
    localPhase: localLifeComp.phase,
    partnerEntity: target,
    partnerActor: pMember.actor,
    partnerPhase: pLife.phase,
    health: pLife.health,
    downedHealth: pLife.downedHealth,
    bleedOutSec:
      pLife.phase === "downed" ? Math.max(0, Math.ceil((pLife.bleedOutAt - step) / 60)) : 0,
    evoLevel,
    evoCharge,
    evoMax,
    weapons: gunViews,
    aliveCombatants,
    aliveSquads: match.totalSquads ? match.standing : standingSquads.size,
    ringPhase,
    ringRound,
    ringSec,
  };
}

function specKeycap(text: string, accent: Color = textPrimary): UiChild {
  return Box(
    {
      minWidth: 22,
      height: 16,
      paddingX: 5,
      align: "center",
      justify: "center",
      background: "#141d29e8",
      borderWidth: 1,
      borderColor: "#ffffff3a",
    },
    Text(text, {
      fontSize: 9,
      fontWeight: "bold",
      color: accent,
      textWrap: "none",
    }),
  );
}

/**
 * Live Duos teammate spectator HUD + toggleable paged Death Recap overlay. Keeps partner HP,
 * Evo shield, both weapons, ammo, alive squad/combatant counts, and storm timer live across
 * recap open/close and reconnect restores.
 */
export function royaleSpectateRecap(options: RoyaleSpectateRecapOptions): UiChild {
  const {
    app,
    world,
    tables,
    match,
    actor,
    step,
    prompts,
    panels,
    commands,
    cues,
    readRecap,
    disclose,
  } = options;
  const { label } = prompts;
  const ui = useUi();

  const recapLifeOffset = signal(0);
  const recapPageOffset = signal(0);

  const spec = pollStore(() => sampleSpectateState(world, tables, match(), actor(), step()));

  // Reset paging/life selection and request page 0 whenever Death Recap opens (including from Squad Eliminated).
  watch(() => {
    if (panels.panel() === "recap") {
      recapLifeOffset.set(0);
      recapPageOffset.set(0);
      commands?.requestRecapPage?.(
        untrack(() => spec.localLife),
        0,
      );
    }
  });

  // Auto-close Death Recap ONLY when the player returns to active play (`alive` or `downed`),
  // never when the squad is eliminated and viewing Death Recap from the post-match summary.
  onCleanup(
    ui.onFrame(() => {
      if (
        panels.panel.peek() === "recap" &&
        (spec.localPhase === "alive" || spec.localPhase === "downed")
      ) {
        panels.close();
      }
    }),
  );

  const activeRecapLife = () => Math.max(1, spec.localLife - recapLifeOffset());

  const recapData = pollStore((): RecapPageView => {
    const life = activeRecapLife();
    const offset = recapPageOffset();
    if (readRecap) {
      return (
        readRecap(life, offset) ?? {
          life,
          total: 0,
          incoming: 0,
          outgoing: 0,
          entries: [],
        }
      );
    }
    const entity = actor();
    const actorId =
      entity && world.isAlive(entity) && world.has(entity, Member)
        ? world.getField(entity, Member, "actor")
        : 0;
    return readLocalRecap(world, actorId, life, disclose, offset);
  });

  const indexedRecapRows = computed(() =>
    recapData.entries.map((entry, idx) => ({
      key: `${recapData.life}:${recapPageOffset()}:${idx}`,
      entry,
    })),
  );

  function toggleRecap(): void {
    if (panels.panel.peek() === "recap") {
      panels.close();
    } else {
      panels.open("recap");
    }
  }

  function counterpartText(other: number | null, cause: string): string {
    if (cause === "storm") return label("Storm", "风暴");
    if (cause === "bleed_out") return label("Bleed Out", "失血");
    if (other === null) return label("Unknown", "未知敌人");
    if (other === 0) return label("Environment", "环境");
    return `${actorCallsign(other)} · ${label(`Operator #${other}`, `干员 #${other}`)}`;
  }

  const recapShortcuts: FocusShortcuts = {
    toggleRecap: {
      keys: ["Tab", "KeyR"],
      gamepadButtons: [13],
      navigation: true,
      onPress: toggleRecap,
    },
  };

  const liveSpectatorBar = Show(
    () => spec.spectating,
    () =>
      Column(
        {
          position: "absolute",
          left: () => ui.viewport().safeArea.left + 16,
          right: () => ui.viewport().safeArea.right + 16,
          bottom: () => ui.viewport().safeArea.bottom + 14,
          gap: 6,
          hit: "ignoreSelf",
        },
        [
          Row(
            {
              width: "100%",
              justify: "between",
              align: "center",
              paddingX: 12,
              paddingY: 7,
              background: {
                kind: "linear",
                angle: 180,
                stops: [
                  { at: 0, color: "#121821e6" },
                  { at: 1, color: "#080c12f0" },
                ],
              },
              borderWidth: 1,
              borderColor: "#ffffff2c",
            },
            [
              Row({ gap: 10, align: "center" }, [
                Show(
                  () => spec.partnerActor > 0,
                  () =>
                    Box(
                      {
                        width: 28,
                        height: 28,
                        background: "#070b10",
                        borderWidth: 1,
                        borderColor: "#ffffff38",
                        overflow: "hidden",
                      },
                      Image({
                        src: () => legendForSlot(spec.partnerActor, false).portrait,
                        width: 28,
                        height: 28,
                        fit: "cover",
                      }),
                    ),
                ),
                Text(label("SPECTATING", "观战队友"), {
                  fontSize: 12,
                  fontWeight: "bold",
                  italic: true,
                  color: ice,
                  letterSpacing: 1.2,
                }),
                Text(
                  () =>
                    spec.partnerActor
                      ? actorCallsign(spec.partnerActor)
                      : label("Waiting for partner", "等待队友画面"),
                  { fontSize: 14, fontWeight: "bold", color: textPrimary },
                ),
                Show(
                  () => spec.partnerPhase === "downed",
                  () =>
                    Text(
                      () => label(`DOWNED · ${spec.bleedOutSec}s`, `倒地 · ${spec.bleedOutSec}秒`),
                      {
                        fontSize: 12,
                        fontWeight: "bold",
                        color: crimson,
                        tabularNumbers: true,
                      },
                    ),
                ),
              ]),
              Row({ gap: 14, align: "center" }, [
                Text(
                  () =>
                    `${label("Squads", "小队")} ${spec.aliveSquads} · ${label("Alive", "存活")} ${spec.aliveCombatants}`,
                  { fontSize: 12, fontWeight: "bold", color: textPrimary, tabularNumbers: true },
                ),
                Text(
                  () =>
                    spec.ringPhase === "final"
                      ? label("FINAL STORM", "终圈风暴")
                      : `${label(`R${spec.ringRound}`, `第${spec.ringRound}圈`)} ${clock(spec.ringSec)}`,
                  {
                    fontSize: 12,
                    fontWeight: "bold",
                    color: () =>
                      spec.ringPhase === "closing" || spec.ringPhase === "final" ? amber : ice,
                    tabularNumbers: true,
                  },
                ),
                Row(
                  {
                    role: "button",
                    focusable: true,
                    label: () =>
                      panels.panel() === "recap"
                        ? label("Hide Death Recap", "关闭淘汰回顾")
                        : label("Show Death Recap", "查看淘汰回顾"),
                    paddingX: 10,
                    paddingY: 5,
                    gap: 6,
                    align: "center",
                    background: "#121a24e8",
                    borderWidth: 1,
                    borderColor: () => (panels.panel() === "recap" ? lime : "#ffffff38"),
                    hoverStyle: { borderColor: lime },
                    onPress: toggleRecap,
                  },
                  [
                    specKeycap("TAB", ice),
                    Text(
                      () =>
                        panels.panel() === "recap"
                          ? label("HIDE RECAP", "关闭回顾")
                          : label("DEATH RECAP", "淘汰回顾"),
                      { fontSize: 11, fontWeight: "bold", color: textPrimary, textWrap: "none" },
                    ),
                  ],
                ),
              ]),
            ],
          ),

          Row(
            {
              width: "100%",
              justify: "between",
              align: "center",
              gap: 10,
              paddingX: 12,
              paddingY: 8,
              background: {
                kind: "linear",
                angle: 180,
                stops: [
                  { at: 0, color: "#101620e0" },
                  { at: 1, color: "#070b10ec" },
                ],
              },
              borderWidth: 1,
              borderColor: "#ffffff24",
              hit: "ignoreAll",
            },
            [
              Row({ gap: 14, align: "center" }, [
                Column({ gap: 2 }, [
                  Text(label("HP", "生命"), { fontSize: 10, color: textMuted }),
                  Text(
                    () =>
                      spec.partnerPhase === "downed"
                        ? `${spec.downedHealth}/100`
                        : `${spec.health}/100`,
                    {
                      fontSize: 15,
                      fontWeight: "bold",
                      tabularNumbers: true,
                      color: () => (spec.health < 35 ? crimson : "#f4f7fb"),
                    },
                  ),
                ]),
                Column({ gap: 2 }, [
                  Text(() => label(`EVO Lv${spec.evoLevel}`, `进化甲 Lv${spec.evoLevel}`), {
                    fontSize: 10,
                    color: () => tierColor(spec.evoLevel, true),
                  }),
                  Text(() => `${spec.evoCharge}/${spec.evoMax}`, {
                    fontSize: 15,
                    fontWeight: "bold",
                    tabularNumbers: true,
                    color: () => tierColor(spec.evoLevel, true),
                  }),
                ]),
              ]),
              Row(
                { gap: 10, align: "center" },
                ([0, 1] as const).map((idx) => {
                  const gun = () => spec.weapons[idx];
                  return Row(
                    {
                      paddingX: 10,
                      paddingY: 5,
                      gap: 8,
                      align: "center",
                      background: () => (gun()?.active ? "#152130e8" : "#0b1017cc"),
                      borderWidth: 1,
                      borderColor: () => (gun()?.active ? lime : "#ffffff24"),
                    },
                    [
                      Text(
                        () =>
                          gun()
                            ? gun()!.name
                            : label(`Slot ${idx + 1} Empty`, `槽位 ${idx + 1} 空`),
                        {
                          fontSize: 12,
                          fontWeight: "bold",
                          color: () => (gun()?.active ? lime : textPrimary),
                          textWrap: "none",
                        },
                      ),
                      Show(
                        () => gun() !== undefined,
                        () =>
                          Text(() => `${gun()!.loaded}/${gun()!.magazine} +${gun()!.reserves}`, {
                            fontSize: 12,
                            fontWeight: "bold",
                            tabularNumbers: true,
                            color: () => ammoColor(gun()!.ammoFamily),
                            textWrap: "none",
                          }),
                      ),
                    ],
                  );
                }),
              ),
            ],
          ),
        ],
      ),
  );

  const deathRecapDialog = Show(
    () => panels.panel() === "recap",
    () => {
      const bounds = () => safeBounds(ui.viewport(), 16);
      const fade = { opacity: 0, transition: { duration: 0.14, ease: "cubicOut" as const } };
      return FocusScope(
        {
          role: "dialog",
          label: () => label("Death Recap", "淘汰伤害回顾"),
          position: "absolute",
          left: () => bounds().left,
          top: () => bounds().top,
          width: () => Math.min(620, bounds().width),
          maxHeight: () => Math.max(220, bounds().height - 132),
          hit: "block",
          wrapFocus: true,
          shortcuts: recapShortcuts,
          padding: 16,
          gap: 10,
          backdropBlur: 10,
          backdropFallback: "#080c12ea",
          background: {
            kind: "linear",
            angle: 180,
            stops: [
              { at: 0, color: "#121821eb" },
              { at: 1, color: "#080c12f2" },
            ],
          },
          borderWidth: 1,
          borderColor: "#ffffff2c",
          enter: fade,
          exit: fade,
          onBack: () => {
            panels.close();
            return true;
          },
        },
        () => [
          Row({ justify: "between", align: "center", width: "100%" }, [
            Row({ gap: 10, align: "center" }, [
              Box(
                {
                  width: 158,
                  height: 28,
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
                    color: 0xffe03c28,
                    shape: { kind: "path", d: slantedPlatePath(158, 28, 10) },
                    source: "recap-header-ribbon",
                  }),
                  Text(label("DEATH RECAP", "伤害回顾"), {
                    fontSize: 13,
                    fontWeight: "bold",
                    italic: true,
                    color: "#ffffff",
                    letterSpacing: 1.2,
                  }),
                ],
              ),
              Text(() => label(`Life #${recapData.life}`, `第 ${recapData.life} 命`), {
                fontSize: 12,
                fontWeight: "bold",
                color: textMuted,
              }),
            ]),
            Row({ gap: 8, align: "center" }, [
              Show(
                () => spec.localLife > 1,
                () =>
                  Row({ gap: 4 }, [
                    Row(
                      {
                        role: "button",
                        focusable: true,
                        label: () => label("Previous Life", "上一条生命"),
                        paddingX: 8,
                        paddingY: 4,
                        background: "#121a24e8",
                        borderWidth: 1,
                        borderColor: "#ffffff28",
                        hoverStyle: { borderColor: lime },
                        onPress: () => {
                          if (activeRecapLife() > 1) {
                            recapLifeOffset.set(recapLifeOffset.peek() + 1);
                            recapPageOffset.set(0);
                            commands?.requestRecapPage?.(activeRecapLife(), 0);
                          }
                        },
                      },
                      Text("◀", { fontSize: 11, color: textPrimary }),
                    ),
                    Row(
                      {
                        role: "button",
                        focusable: true,
                        label: () => label("Next Life", "下一条生命"),
                        paddingX: 8,
                        paddingY: 4,
                        background: "#121a24e8",
                        borderWidth: 1,
                        borderColor: "#ffffff28",
                        hoverStyle: { borderColor: lime },
                        onPress: () => {
                          if (recapLifeOffset.peek() > 0) {
                            recapLifeOffset.set(recapLifeOffset.peek() - 1);
                            recapPageOffset.set(0);
                            commands?.requestRecapPage?.(activeRecapLife(), 0);
                          }
                        },
                      },
                      Text("▶", { fontSize: 11, color: textPrimary }),
                    ),
                  ]),
              ),
              Row(
                {
                  role: "button",
                  focusable: true,
                  autoFocus: true,
                  label: () => label("Close Death Recap", "关闭淘汰回顾"),
                  paddingX: 10,
                  paddingY: 5,
                  background: "#121a24e8",
                  borderWidth: 1,
                  borderColor: "#ffffff34",
                  hoverStyle: { borderColor: lime, color: lime },
                  onPress: () => panels.close(),
                },
                Text(label("CLOSE", "关闭"), { fontSize: 11, fontWeight: "bold" }),
              ),
            ]),
          ]),

          Row({ width: "100%", gap: 10 }, [
            Row(
              {
                grow: 1,
                justify: "between",
                paddingX: 12,
                paddingY: 7,
                background: "#281115d8",
                borderWidth: 1,
                borderColor: "#ff5c5c50",
              },
              [
                Text(label("INCOMING DAMAGE", "受到伤害"), {
                  fontSize: 10,
                  fontWeight: "bold",
                  color: "#ffb2b2",
                  letterSpacing: 0.8,
                }),
                Text(() => String(recapData.incoming), {
                  fontSize: 16,
                  fontWeight: "bold",
                  tabularNumbers: true,
                  color: crimson,
                }),
              ],
            ),
            Row(
              {
                grow: 1,
                justify: "between",
                paddingX: 12,
                paddingY: 7,
                background: "#11281ed8",
                borderWidth: 1,
                borderColor: "#9ef05548",
              },
              [
                Text(label("OUTGOING DAMAGE", "造成伤害"), {
                  fontSize: 10,
                  fontWeight: "bold",
                  color: "#c9f7a8",
                  letterSpacing: 0.8,
                }),
                Text(() => String(recapData.outgoing), {
                  fontSize: 16,
                  fontWeight: "bold",
                  tabularNumbers: true,
                  color: lime,
                }),
              ],
            ),
          ]),

          Scroll(
            { scroll: "vertical", scrollbar: true, grow: 1, width: "100%", maxHeight: 240 },
            Column(
              { gap: 4, width: "100%" },
              For(
                indexedRecapRows,
                (rowSignal) => {
                  const entry = () => rowSignal().entry;
                  return Row(
                    {
                      width: "100%",
                      justify: "between",
                      align: "center",
                      paddingX: 10,
                      paddingY: 6,
                      gap: 8,
                      background: "#0b1017d8",
                      borderWidth: 1,
                      borderColor: () =>
                        entry().direction === "incoming" ? "#ff5c5c40" : "#9be84840",
                    },
                    [
                      Row({ gap: 8, align: "center" }, [
                        Text(
                          () =>
                            entry().direction === "incoming"
                              ? label("IN", "受")
                              : label("OUT", "打"),
                          {
                            fontSize: 10,
                            fontWeight: "bold",
                            color: () => (entry().direction === "incoming" ? crimson : lime),
                            width: 26,
                          },
                        ),
                        Column({ align: "start", gap: 1 }, [
                          Text(() => counterpartText(entry().other, entry().cause), {
                            fontSize: 12,
                            fontWeight: "bold",
                            color: textPrimary,
                          }),
                          Text(() => itemLabel(tables, entry().cause, prompts), {
                            fontSize: 11,
                            color: textMuted,
                          }),
                        ]),
                      ]),
                      Row({ gap: 10, align: "center" }, [
                        Text(
                          () =>
                            `${label("H", "头")}:${entry().head}  ${label("B", "身")}:${entry().body}`,
                          {
                            fontSize: 11,
                            fontWeight: "bold",
                            tabularNumbers: true,
                            color: () => (entry().head > 0 ? gold : textMuted),
                          },
                        ),
                        Text(() => String(entry().damage), {
                          fontSize: 14,
                          fontWeight: "bold",
                          tabularNumbers: true,
                          color: () => (entry().direction === "incoming" ? crimson : lime),
                          width: 44,
                          textAlign: "end",
                        }),
                      ]),
                    ],
                  );
                },
                {
                  by: (r) => r.key,
                  animate: false,
                  fallback: () =>
                    Text(label("No damage recorded for this life", "本回合暂无伤害记录"), {
                      fontSize: 12,
                      color: textMuted,
                      padding: 8,
                    }),
                },
              ),
            ),
          ),

          Show(
            () => recapData.total > RECAP_PAGE_SIZE,
            () =>
              Row({ width: "100%", justify: "between", align: "center" }, [
                Text(
                  () =>
                    `${recapPageOffset() + 1}–${Math.min(recapData.total, recapPageOffset() + RECAP_PAGE_SIZE)} / ${recapData.total}`,
                  { fontSize: 11, color: textMuted, tabularNumbers: true },
                ),
                Row({ gap: 6 }, [
                  Row(
                    {
                      role: "button",
                      focusable: true,
                      label: () => label("Previous Page", "上一页"),
                      paddingX: 8,
                      paddingY: 4,
                      background: "#121a24e8",
                      borderWidth: 1,
                      borderColor: "#ffffff28",
                      hoverStyle: { borderColor: lime },
                      onPress: () => {
                        const next = Math.max(0, recapPageOffset.peek() - RECAP_PAGE_SIZE);
                        recapPageOffset.set(next);
                        commands?.requestRecapPage?.(activeRecapLife(), next);
                      },
                    },
                    Text(label("Prev", "上一页"), { fontSize: 11, fontWeight: "bold" }),
                  ),
                  Row(
                    {
                      role: "button",
                      focusable: true,
                      label: () => label("Next Page", "下一页"),
                      paddingX: 8,
                      paddingY: 4,
                      background: "#121a24e8",
                      borderWidth: 1,
                      borderColor: "#ffffff28",
                      hoverStyle: { borderColor: lime },
                      onPress: () => {
                        const next = recapPageOffset.peek() + RECAP_PAGE_SIZE;
                        if (next < recapData.total) {
                          recapPageOffset.set(next);
                          commands?.requestRecapPage?.(activeRecapLife(), next);
                        }
                      },
                    },
                    Text(label("Next", "下一页"), { fontSize: 11, fontWeight: "bold" }),
                  ),
                ]),
              ]),
          ),
        ],
      );
    },
  );

  // Standing operators own their own revive/recovery channel; downed/eliminated observers view partner's channel.
  const recoveryActor = (): EntityId => {
    const local = actor();
    if (
      local &&
      world.isAlive(local) &&
      world.has(local, Life) &&
      world.getField(local, Life, "phase") === "alive"
    ) {
      return local;
    }
    return (spec.partnerEntity as EntityId | undefined) ?? local;
  };

  return [
    royaleRecoveryRing({ app, world, actor: recoveryActor, step, prompts, cues }),
    liveSpectatorBar,
    deathRecapDialog,
  ];
}
