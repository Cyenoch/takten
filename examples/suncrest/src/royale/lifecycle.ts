import { Tables } from "@takten/tables";
import { advanceEvo } from "./evo";
import { ordnance, weapons } from "@project/tables";
import type { App } from "@takten/core";
import { NULL_ENTITY, type ComponentSnapshot, type EntityId, type World } from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
import { Transform3D } from "@takten/transform";
import { Action, buttons, Intent, Motion } from "./control";
import { Damage, Outcome } from "./events";
import { Inventory, Shield } from "./items";
import { Life, Match, Member, Ring, Squad, rescue } from "./match";
import { createRecap, type Loss, type Participant } from "./recap";
import { createRecovery, resetControl, type RecoveryTerrain } from "./recovery";
import { createStorm, exposed } from "./storm";

/** Authority-adjudicated contacts, with the incoming projectile's velocity direction. */
export type Impact = Pick<
  Loss,
  | "actor"
  | "life"
  | "generation"
  | "sequence"
  | "pellet"
  | "victim"
  | "victimLife"
  | "cause"
  | "zone"
> & {
  /** Gun rays belong to the historical pose segment, even within a single volley. */
  disclosed?: boolean;
  victimSegment: number;
  amount: number;
  dirX: number;
  dirY?: number;
  dirZ: number;
};

type Control = Pick<Loss, "match" | "actor" | "life" | "generation">;
type Terrain = RecoveryTerrain & { reachable(point: { x: number; z: number }): boolean };
const guns = new Set<string>(weapons.ids);
const hazards = new Set<string>(ordnance.ids);

function compareImpacts(a: Impact, b: Impact) {
  return (
    Number(guns.has(b.cause)) - Number(guns.has(a.cause)) ||
    a.actor - b.actor ||
    a.life - b.life ||
    a.generation - b.generation ||
    a.sequence - b.sequence ||
    a.pellet - b.pellet ||
    a.victim - b.victim ||
    a.victimLife - b.victimLife
  );
}

/** Bind to a frozen roster. Run once per active step after accepting shots, before motor advance. */
export function createLifecycle(app: App, world: World, match: EntityId, terrain: Terrain) {
  const tables = app.get(Tables);
  const { id, roster: slots } = world.get(match, Match);
  const roster = slots
    .filter(Boolean)
    .map((entity) => {
      const { actor, squad } = world.get(entity, Member);
      return { entity, actor, squad };
    })
    .sort((a, b) => a.actor - b.actor);
  const actors = new Map(roster.map((p) => [p.actor, p]));
  const teams = [...new Set(roster.map((p) => p.squad))].map((squad) => ({
    squad,
    members: roster.filter((p) => p.squad === squad),
  }));
  const partners = new Map(
    roster.map((p) => [p.entity, roster.find((other) => other !== p && other.squad === p.squad)]),
  );
  const storm = createStorm(app, world, match, (point) => terrain.reachable(point));
  const recovery = createRecovery(app, world, match);
  const stats = createRecap(world, match, roster);
  const standing = new Set<EntityId>();
  const deaths = new Map<Participant, number>();

  function controlled(control: Control) {
    const player = actors.get(control.actor);
    if (!player || control.match !== id || world.getField(match, Match, "phase") !== "active")
      return;
    const { entity } = player;
    const generation = world.getField(entity, Member, "generation");
    const controller = world.getField(entity, Member, "controller");
    const life = world.getField(entity, Life, "life");
    const phase = world.getField(entity, Life, "phase");
    if (
      generation !== control.generation ||
      life !== control.life ||
      (controller !== "human" && controller !== "bot") ||
      (phase !== "alive" && phase !== "downed")
    )
      return;
    return player;
  }

  function input(control: Control, intent: ComponentSnapshot<typeof Intent.schema>) {
    const player = controlled(control);
    if (!player) return false;
    if (world.getField(player.entity, Life, "phase") === "downed") {
      world.set(player.entity, Intent, {
        ...intent,
        levels: intent.levels & buttons.fire,
        request: "none",
      });
    } else world.set(player.entity, Intent, intent);
    return true;
  }

  /** Called for every committed shot or throw, including misses. */
  function hostile(control: Control) {
    const player = controlled(control);
    if (!player || world.getField(player.entity, Life, "phase") !== "alive") return false;
    world.setField(player.entity, Life, "protectedUntil", 0);
    recovery.cancel(player.entity);
    return true;
  }

  function outcome(kind: "knock" | "elimination" | "settle", actor: number, target: Participant) {
    const source = actors.get(actor);
    world.events.emit(Outcome, (event) =>
      Object.assign(event, {
        kind,
        match: id,
        actor,
        step: world.tick,
        sequence: world.tick * slots.length + world.getField(target.entity, Member, "slot"),
        revision: 0,
        life: source ? world.getField(source.entity, Life, "life") : 0,
        generation: source ? world.getField(source.entity, Member, "generation") : 0,
        target: target.actor,
        targetLife: world.getField(target.entity, Life, "life"),
      }),
    );
  }

  function loseHealth(victim: Participant, hit: Impact, source?: Participant) {
    const { entity } = victim;
    const life = world.get(entity, Life);
    const down = life.phase === "downed";
    if (deaths.has(victim) || (!down && life.phase !== "alive") || life.life !== hit.victimLife)
      return;
    if (guns.has(hit.cause) && life.segment !== hit.victimSegment) return;
    if (hit.amount <= 0 || (source && world.tick < life.protectedUntil)) return;
    let absorbed = 0;
    let shieldBroken = false;
    if (source) {
      const armor = world.getField(entity, Inventory, down ? "knockdown" : "evo");
      if (armor && (!down || (life.shieldRaised === "raised" && blocks(entity, hit)))) {
        const charge = world.getField(armor, Shield, "charge");
        absorbed = Math.min(charge, hit.amount);
        world.setField(armor, Shield, "charge", charge - absorbed);
        if (down && charge === absorbed) world.setField(entity, Life, "shieldRaised", "lowered");
        else if (!down && charge > 0 && charge === absorbed) shieldBroken = true;
      }
    }
    const pool = down ? "downedHealth" : "health";
    const health = Math.min(life[pool], hit.amount - absorbed);
    if (health + absorbed <= 0) return;
    recovery.cancel(entity);
    world.setField(entity, Life, pool, life[pool] - health);
    const levels =
      source &&
      source !== victim &&
      !down &&
      world.has(source.entity, Inventory) &&
      world.getField(source.entity, Life, "life") === hit.life
        ? advanceEvo({ world, tables }, source.entity, health + absorbed)
        : [];
    const willEliminateOrKnock = health >= life[pool];
    const partner = partners.get(entity);
    const knocked = !down && willEliminateOrKnock;
    stats.record(
      {
        match: id,
        step: world.tick,
        actor: hit.actor,
        life: hit.life,
        generation: hit.generation,
        sequence: hit.sequence,
        pellet: hit.pellet,
        cause: hit.cause,
        zone: hit.zone,
        victim: victim.actor,
        victimLife: life.life,
        health,
        shield: down ? 0 : absorbed,
        disclosed: hit.disclosed ?? true,
        shieldBroken,
        knocked,
        dirX: hit.dirX,
        dirY: hit.dirY ?? 0,
        dirZ: hit.dirZ,
        levels,
        knockdown: down ? absorbed : 0,
      },
      source,
    );
    if (!willEliminateOrKnock) return health + absorbed;
    const killer = source && source !== victim ? source.actor : life.downedBy;
    if (down || !partner || !standing.has(partner.entity)) {
      deaths.set(victim, killer);
      return health + absorbed;
    }
    world.set(entity, Life, {
      phase: "downed",
      segment: life.segment + 1,
      downedHealth: 100,
      downedBy: killer,
      bleedOutAt: world.tick + rescue.bleedOut,
      shieldRaised: "lowered",
    });
    world.set(entity, Motion, {
      phase: "crawling",
      since: world.tick,
      vault: NULL_ENTITY,
      tangentSpeed: 0,
    });
    resetControl(world, entity);
    stats.credit(victim, killer, "knocks");
    outcome("knock", killer, victim);
    return health + absorbed;
  }

  function blocks(entity: EntityId, hit: Impact) {
    // Transform3D faces -Z. Only projectiles arriving from the front meet a raised shield.
    const yaw = world.getField(entity, Motion, "yaw");
    return guns.has(hit.cause) && hit.dirX * detSin(yaw) + hit.dirZ * detCos(yaw) > 0;
  }

  function environmental(victim: Participant, cause: "storm" | "bleed_out", amount: number) {
    loseHealth(victim, {
      ...Damage.factory(),
      cause,
      sequence: world.tick,
      victim: victim.actor,
      victimLife: world.getField(victim.entity, Life, "life"),
      victimSegment: world.getField(victim.entity, Life, "segment"),
      amount,
      dirX: 0,
      dirZ: 0,
    });
  }

  function eliminate(victim: Participant, killer: number) {
    const { entity } = victim;
    recovery.drop(victim, terrain);
    world.set(entity, Life, {
      phase: "eliminated",
      health: 0,
      downedHealth: 0,
      bleedOutAt: 0,
      shieldRaised: "lowered",
    });
    world.mutate(entity, Life, (life) => life.segment++);
    if (world.getField(entity, Member, "controller") === "human")
      world.setField(entity, Member, "controller", "observer");
    resetControl(world, entity);
    stats.credit(victim, killer, "kills");
    outcome("elimination", killer, victim);
  }

  function settle() {
    let remaining = 0;
    let winner = NULL_ENTITY;
    for (const { squad, members } of teams) {
      if (
        members.some((p) => world.getField(p.entity, Life, "phase") === "alive" && !deaths.has(p))
      ) {
        remaining++;
        winner = squad;
      } else {
        for (const p of members) {
          if (!deaths.has(p) && world.getField(p.entity, Life, "phase") === "downed") {
            deaths.set(p, world.getField(p.entity, Life, "downedBy"));
          }
        }
      }
    }
    for (const p of roster) {
      const killer = deaths.get(p);
      if (killer !== undefined) eliminate(p, killer);
    }
    for (const { squad, members } of teams) {
      if (world.getField(squad, Squad, "status") !== "competing") continue;
      const alive = members.some((p) => world.getField(p.entity, Life, "phase") === "alive");
      if (remaining > 1 && alive) continue;
      const status = remaining === 0 ? "draw" : alive ? "champion" : "eliminated";
      world.set(squad, Squad, {
        status,
        placement: alive ? 1 : remaining + 1,
        settledAt: world.tick,
      });
      recovery.revoke(squad);
      for (const p of members) {
        recovery.cancel(p.entity);
        world.setField(p.entity, Member, "controller", "retired");
        outcome("settle", p.actor, p);
      }
    }
    if (remaining <= 1)
      world.set(match, Match, {
        phase: "results",
        phaseStart: world.tick,
        winner,
        result: remaining ? "champion" : "draw",
      });
  }

  function applyImpacts(hits: readonly Impact[]) {
    // Accept every shot before damage so an earlier lethal hit cannot suppress a trade.
    const ordered = hits
      .filter((hit) => {
        const source = actors.get(hit.actor);
        const victim = actors.get(hit.victim);
        if (!source || !victim || (source.squad === victim.squad && source !== victim))
          return false;
        if (guns.has(hit.cause)) return source !== victim && hostile({ ...hit, match: id });
        // The authority already released these hazards. They survive control and life changes.
        return hazards.has(hit.cause);
      })
      .sort(compareImpacts);
    let previous: Impact | undefined;
    for (const hit of ordered) {
      if (previous && compareImpacts(previous, hit) === 0) continue;
      loseHealth(actors.get(hit.victim)!, hit, actors.get(hit.actor));
      previous = hit;
    }
  }

  function step(hits: readonly Impact[] = [], attacks?: (apply: (hit: Impact) => number) => void) {
    const pulse = storm.advance(world.tick);
    if (!["active", "carrier"].includes(world.getField(match, Match, "phase"))) return;
    standing.clear();
    deaths.clear();
    for (const p of roster) {
      const { entity } = p;
      const phase = world.getField(entity, Life, "phase");
      if (phase !== "alive" && phase !== "downed") continue;
      if (world.getField(entity, Member, "controller") === "retired") {
        deaths.set(p, world.getField(entity, Life, "downedBy"));
        continue;
      }
      world.mutate(entity, Member, (member) => member.survivalSteps++);
      if (phase === "alive") {
        standing.add(entity);
        const partner = partners.get(entity);
        if (partner) recovery.hold(entity, partner, terrain);
      } else {
        const guard = world.getField(entity, Inventory, "knockdown");
        const raised =
          world.getField(entity, Intent, "levels") & buttons.fire &&
          guard &&
          world.getField(guard, Shield, "charge");
        world.setField(entity, Life, "shieldRaised", raised ? "raised" : "lowered");
      }
    }
    attacks?.((hit) => {
      const source = actors.get(hit.actor);
      const victim = actors.get(hit.victim);
      if (!source || !victim || (source.squad === victim.squad && source !== victim)) return 0;
      return loseHealth(victim, hit, source) ?? 0;
    });
    if (hits.length) applyImpacts(hits);
    if (pulse) {
      const ring = world.get(match, Ring);
      for (const p of roster) {
        if (!exposed(ring, world.get(p.entity, Transform3D))) continue;
        environmental(p, "storm", pulse);
      }
    }
    for (const p of roster) {
      if (
        !deaths.has(p) &&
        world.getField(p.entity, Life, "phase") === "downed" &&
        world.tick >= world.getField(p.entity, Life, "bleedOutAt")
      ) {
        environmental(p, "bleed_out", world.getField(p.entity, Life, "downedHealth"));
      }
    }
    if (deaths.size || hits.length || pulse) settle();
    if (!["active", "carrier"].includes(world.getField(match, Match, "phase"))) return;
    for (const p of roster) {
      const kind = world.getField(p.entity, Action, "kind");
      if (kind !== "reviving" && kind !== "recovering") continue;
      const partner = partners.get(p.entity);
      if (partner && standing.has(p.entity)) recovery.finish(p, partner, terrain);
      else recovery.cancel(p.entity);
    }
  }

  function depart(actor: number) {
    const p = actors.get(actor);
    if (!p || world.getField(match, Match, "phase") !== "active") return;
    world.setField(p.entity, Member, "controller", "retired");
    recovery.revoke(p.squad, actor);
  }
  return {
    step,
    input,
    hostile,
    depart,
    recap: stats.recap,
    summary: stats.summary,
    preview: storm.preview,
  };
}
